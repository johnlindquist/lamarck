import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { z } from "zod";

import type { DiaryEntry, ImproveHookOptions, Playbook, PlaybookDelta } from "./types.js";
import { DiaryEntrySchema } from "./types.js";
import type { PlaybookBullet } from "./types.js";
import type { ImproveConfig } from "./config.js";
import {
  type ClaudeHistoryEntry,
  filterByDays,
  groupByProject,
  readHistoryEntries,
  readHistoryEntriesIncremental,
  scoreAndSelect,
} from "./history.js";
import { loadSessionJsonl, renderSessionToTranscript } from "./session.js";
import { resolveClaudeSessionPath } from "./paths.js";
import { sanitize as sanitizeContent } from "./sanitize.js";
import { makeReflectorOutputSchema } from "./reflect.js";
import {
  extractDiary,
  runBatchReflector,
  PROMPTS,
  type LLMIO,
  LLM_RETRY_CONFIG,
} from "./llm.js";
import { createClaudeCLIIO } from "./llm-cli.js";
import { postProcessSessionDeltas } from "./quality.js";
import { curatePlaybook } from "./curate.js";
import { loadPlaybook, savePlaybook } from "./playbook.js";
import { exportClaudeMemory } from "./export.js";
import { withLock } from "./lock.js";
import { ensureDir, expandPath, hashContent, log, now, warn } from "./utils.js";
import { createProgress } from "./progress.js";
import {
  createEmptyState,
  loadState,
  resolveStatePath,
  saveState,
  type ImproveState,
  type ProjectState,
  type QueuedSession,
} from "./state.js";
import { isInteractive, reviewLearnings, type ReviewOptions, type ReviewResult } from "./review.js";
import { writeReviewOutputs } from "./outputs.js";

const DEFAULT_DAYS = 7;
const DEFAULT_MAX_SESSIONS = 25;
const BOOTSTRAP_DAYS = 14;
const NORMAL_MODE_BUDGET = 25;
const CATCH_UP_MODE_BUDGET = 50;
const CATCH_UP_QUEUE_THRESHOLD = 50;
const HOOK_MODE_BUDGET = 3;
const DEFAULT_STORE_DIR = path.join(os.homedir(), ".claude-improve");
const CLAUDE_CLI_PER_OPERATION_TIMEOUT_MS = 180_000;
const CLAUDE_CLI_TOTAL_TIMEOUT_MS = 600_000;

// ============================================================================
// Types
// ============================================================================

export interface RejectedDelta {
  delta: PlaybookDelta;
  reason: string;
  detail?: string;
}

export interface DeltaQualityGateResult {
  accepted: PlaybookDelta[];
  rejected: RejectedDelta[];
}

export interface ProcessedSessionRecord {
  sessionId: string;
  processedAt: string;
  diaryId?: string;
  deltasGenerated: number;
}

export interface ImprovedSessionReport {
  projectId: string;
  sessionId: string;
  sessionPath: string;
  processed: boolean;
  skipped: boolean;
  skipReason?: string;
  diaryId?: string;
  deltasGenerated: number;
  deltasAccepted: number;
  rejections: RejectedDelta[];
  error?: string;
}

export interface ImproveResult {
  dryRun: boolean;
  storeDir: string;
  sessionsConsidered: number;
  sessionsSelected: number;
  sessionsProcessed: number;
  deltasGenerated: number;
  deltasAccepted: number;
  deltasRejected: number;
  playbookPaths: string[];
  processedLogPaths: string[];
  sessionReports: ImprovedSessionReport[];
  proposedDeltas: Array<{ projectId: string; deltas: PlaybookDelta[] }>;
  errors: string[];
}

// ============================================================================
// Helpers
// ============================================================================

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeProjectId(rawProjectId?: string): string {
  const trimmed = (rawProjectId || "").trim();
  return trimmed.length > 0 ? trimmed : "unknown-project";
}

function normalizeSessionId(rawSessionId: string): string {
  const trimmed = rawSessionId.trim();
  if (trimmed.endsWith(".jsonl")) {
    return trimmed.slice(0, -".jsonl".length);
  }
  return trimmed;
}

export function sessionKey(project: string, sessionId: string): string {
  return `${project}::${normalizeSessionId(sessionId)}`;
}

export function getOrCreateProjectState(state: ImproveState, projectId: string): ProjectState {
  const normalizedProjectId = normalizeProjectId(projectId);
  const existingProjectState = state.projects[normalizedProjectId];
  if (existingProjectState) return existingProjectState;

  const createdProjectState: ProjectState = {
    projectId: normalizedProjectId,
    queue: [],
    stats: {
      processed: 0,
      failed: 0,
      skipped: 0,
    },
  };
  state.projects[normalizedProjectId] = createdProjectState;
  return createdProjectState;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function resolveStoreDir(config: ImproveConfig): string {
  const configured = config.storeDir?.trim();
  if (configured) return path.resolve(expandPath(configured));
  return path.resolve(DEFAULT_STORE_DIR);
}

function formatExistingBulletsForReflector(playbook: Playbook): string {
  const lines = playbook.bullets
    .map((bullet) => bullet.content?.trim())
    .filter((content): content is string => Boolean(content))
    .map((content) => `- ${content}`);
  return lines.length > 0 ? lines.join("\n") : "(empty)";
}

function normalizeQualityReducerOutput(output: unknown): DeltaQualityGateResult {
  if (Array.isArray(output)) {
    return { accepted: output as PlaybookDelta[], rejected: [] };
  }
  if (!isRecord(output)) {
    return { accepted: [], rejected: [] };
  }
  return {
    accepted: Array.isArray(output.accepted) ? (output.accepted as PlaybookDelta[]) : [],
    rejected: Array.isArray(output.rejected) ? (output.rejected as RejectedDelta[]) : [],
  };
}

function resolveProjectPaths(storeDir: string, projectId: string): {
  projectDir: string;
  playbookPath: string;
  processedLogPath: string;
  projectLockPath: string;
} {
  const encodedProjectId = projectId.replace(/\//g, "-");
  const projectDir = path.join(storeDir, "projects", encodedProjectId);
  return {
    projectDir,
    playbookPath: path.join(projectDir, "playbook.yaml"),
    processedLogPath: path.join(projectDir, "processed.jsonl"),
    projectLockPath: path.join(projectDir, "orchestrator.lock"),
  };
}

function resolveSessionPath(projectId: string, sessionId: string, config: ImproveConfig): string {
  return resolveClaudeSessionPath(projectId, sessionId, {
    homeDir: config.claudeHomeDir,
    projectsDir: config.claudeProjectsDir,
  });
}

function toQueueTimestampValue(timestamp: string): number {
  const parsedTimestamp = Date.parse(timestamp);
  if (!Number.isFinite(parsedTimestamp)) return Number.POSITIVE_INFINITY;
  return parsedTimestamp;
}

function compareQueuedSessionsByOldest(left: QueuedSession, right: QueuedSession): number {
  const timestampDelta = toQueueTimestampValue(left.timestamp) - toQueueTimestampValue(right.timestamp);
  if (timestampDelta !== 0) return timestampDelta;

  const addedAtDelta = toQueueTimestampValue(left.addedAt) - toQueueTimestampValue(right.addedAt);
  if (addedAtDelta !== 0) return addedAtDelta;

  return left.key.localeCompare(right.key);
}

async function enqueueUnprocessedSessions(
  state: ImproveState,
  entriesByProject: Record<string, ClaudeHistoryEntry[]>,
  storeDir: string
): Promise<number> {
  let totalAdded = 0;

  for (const [rawProjectId, projectEntries] of Object.entries(entriesByProject)) {
    const projectId = normalizeProjectId(rawProjectId);
    const projectState = getOrCreateProjectState(state, projectId);
    const { processedLogPath } = resolveProjectPaths(storeDir, projectId);
    const processedSessions = await readProcessedSessionMap(processedLogPath);

    const seenKeys = new Set<string>();
    for (const queuedSession of projectState.queue) {
      const normalizedQueuedSessionId = normalizeSessionId(queuedSession.sessionId);
      const normalizedKey = sessionKey(projectId, normalizedQueuedSessionId);
      queuedSession.project = projectId;
      queuedSession.sessionId = normalizedQueuedSessionId;
      queuedSession.key = normalizedKey;
      if (queuedSession.status === "processing") queuedSession.status = "queued";
      seenKeys.add(normalizedKey);
    }

    const orderedEntries = [...projectEntries].sort(
      (left, right) => toQueueTimestampValue(left.timestamp) - toQueueTimestampValue(right.timestamp)
    );
    for (const entry of orderedEntries) {
      const normalizedSessionId = normalizeSessionId(entry.sessionId);
      if (!normalizedSessionId || processedSessions.has(normalizedSessionId)) continue;

      const key = sessionKey(projectId, normalizedSessionId);
      if (seenKeys.has(key)) continue;

      projectState.queue.push({
        key,
        project: projectId,
        sessionId: normalizedSessionId,
        timestamp: entry.timestamp,
        display: entry.display,
        messageCount: entry.messageCount,
        status: "queued",
        attempts: 0,
        addedAt: now(),
      });
      seenKeys.add(key);
      totalAdded += 1;
    }
  }

  return totalAdded;
}

async function readProcessedSessionMap(
  processedLogPath: string
): Promise<Map<string, ProcessedSessionRecord>> {
  const records = new Map<string, ProcessedSessionRecord>();
  if (!fs.existsSync(processedLogPath)) return records;

  const raw = await fs.promises.readFile(processedLogPath, "utf-8");
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isRecord(parsed) || typeof parsed.sessionId !== "string") continue;

      const sessionId = normalizeSessionId(parsed.sessionId);
      if (!sessionId) continue;

      records.set(sessionId, {
        sessionId,
        processedAt: typeof parsed.processedAt === "string" ? parsed.processedAt : now(),
        diaryId: typeof parsed.diaryId === "string" ? parsed.diaryId : undefined,
        deltasGenerated:
          typeof parsed.deltasGenerated === "number" && Number.isFinite(parsed.deltasGenerated)
            ? parsed.deltasGenerated
            : 0,
      });
    } catch {
      continue;
    }
  }

  return records;
}

async function appendProcessedSessions(
  processedLogPath: string,
  records: ProcessedSessionRecord[]
): Promise<void> {
  if (records.length === 0) return;

  await ensureDir(path.dirname(processedLogPath));
  const payload = `${records.map((record) => JSON.stringify(record)).join(os.EOL)}${os.EOL}`;
  await fs.promises.appendFile(processedLogPath, payload, "utf-8");
}

function extractSessionMetadata(sessionPath: string): {
  sessionPath: string;
  agent: string;
  workspace?: string;
} {
  const lower = sessionPath.toLowerCase();
  let agent = "unknown";
  if (lower.includes(".claude")) agent = "claude";
  else if (lower.includes(".cursor")) agent = "cursor";
  else if (lower.includes(".codex")) agent = "codex";
  else if (lower.includes(".aider")) agent = "aider";

  return { sessionPath, agent };
}

function generateDiaryId(sessionPath: string, content: string): string {
  return hashContent(`${sessionPath}::${content}`);
}

// ============================================================================
// Main Orchestrator
// ============================================================================

export interface ImproveOptions extends ImproveHookOptions {
  projectId?: string;
  days?: number;
  maxSessions?: number;
  dryRun?: boolean;
  includeProcessed?: boolean;
  config: ImproveConfig;
  review?: ReviewOptions;
}

export async function claudeImprove(opts: ImproveOptions): Promise<ImproveResult> {
  const days = Number.isFinite(opts.days) ? Math.max(0, Math.floor(opts.days as number)) : DEFAULT_DAYS;
  const maxSessions = Number.isFinite(opts.maxSessions)
    ? Math.max(1, Math.floor(opts.maxSessions as number))
    : DEFAULT_MAX_SESSIONS;
  const dryRun = Boolean(opts.dryRun);
  const includeProcessed = Boolean(opts.includeProcessed);
  const explicitProjectId = opts.projectId?.trim();
  const normalizedExplicitProjectId = explicitProjectId
    ? normalizeProjectId(explicitProjectId)
    : undefined;
  const normalizedHookSessionId = opts.sessionId ? normalizeSessionId(opts.sessionId) : undefined;
  const storeDir = resolveStoreDir(opts.config);
  const historyPath = opts.config.claudeHistoryPath;
  const statePath = resolveStatePath(storeDir);
  const resolvedHistoryPath = path.resolve(expandPath(historyPath));

  const claudeIO: LLMIO = createClaudeCLIIO();
  const previousPerOperationTimeoutMs = LLM_RETRY_CONFIG.perOperationTimeoutMs;
  const previousTotalTimeoutMs = LLM_RETRY_CONFIG.totalTimeoutMs;
  LLM_RETRY_CONFIG.perOperationTimeoutMs = CLAUDE_CLI_PER_OPERATION_TIMEOUT_MS;
  LLM_RETRY_CONFIG.totalTimeoutMs = CLAUDE_CLI_TOTAL_TIMEOUT_MS;

  try {
    log(
      `state=start projectId=${explicitProjectId || "all"} sessionId=${normalizedHookSessionId || "-"} days=${days} maxSessions=${maxSessions} dryRun=${dryRun}`,
      true
    );

    const result: ImproveResult = {
      dryRun,
      storeDir,
      sessionsConsidered: 0,
      sessionsSelected: 0,
      sessionsProcessed: 0,
      deltasGenerated: 0,
      deltasAccepted: 0,
      deltasRejected: 0,
      playbookPaths: [],
      processedLogPaths: [],
      sessionReports: [],
      proposedDeltas: [],
      errors: [],
    };

    let state = await loadState(statePath);
    if (!state) {
      const bootstrapHistoryEntries = readHistoryEntries(historyPath);
      const bootstrapRecentEntries = filterByDays(bootstrapHistoryEntries, BOOTSTRAP_DAYS);
      const bootstrapSelectedEntries = scoreAndSelect(bootstrapRecentEntries, { maxSessions });
      const bootstrapGroupedEntries = groupByProject(bootstrapSelectedEntries);

      const historyStat = fs.existsSync(resolvedHistoryPath) ? fs.statSync(resolvedHistoryPath) : null;
      const rawInode = historyStat ? (historyStat as { ino?: unknown }).ino : undefined;
      const inode = typeof rawInode === "number" ? rawInode : undefined;
      const offset = historyStat?.size ?? 0;

      state = createEmptyState(historyPath, offset);
      state.historyCursor = {
        path: resolvedHistoryPath,
        offset,
        inode,
        size: historyStat?.size,
        mtimeMs: historyStat?.mtimeMs,
        partial: false,
        lastScannedAt: now(),
      };

      const bootstrappedCount = await enqueueUnprocessedSessions(state, bootstrapGroupedEntries, storeDir);
      log(
        `state=bootstrap seeded=${bootstrappedCount} recentEntries=${bootstrapRecentEntries.length} selected=${bootstrapSelectedEntries.length} cursorOffset=${offset}`,
        true
      );
    }

    const incrementalScan = await readHistoryEntriesIncremental(historyPath, {
      path: state.historyCursor.path,
      offset: state.historyCursor.offset,
      inode: state.historyCursor.inode,
      size: state.historyCursor.size,
      mtimeMs: state.historyCursor.mtimeMs,
    });
    state.historyCursor = {
      path: incrementalScan.cursor.path,
      offset: incrementalScan.cursor.offset,
      inode: incrementalScan.cursor.inode,
      size: incrementalScan.cursor.size,
      mtimeMs: incrementalScan.cursor.mtimeMs,
      partial: Boolean(incrementalScan.cursor.partial),
      lastScannedAt: now(),
    };

    const incrementalGroupedEntries = groupByProject(incrementalScan.entries);
    const incrementalAdded = await enqueueUnprocessedSessions(
      state,
      incrementalGroupedEntries,
      storeDir
    );

    let hookProjectId: string | undefined = normalizedExplicitProjectId;
    let forcedHookKey: string | undefined;
    if (normalizedHookSessionId) {
      if (!hookProjectId) {
        for (const [projectId, projectState] of Object.entries(state.projects)) {
          const queueMatch = projectState.queue.find(
            (queuedSession) =>
              normalizeSessionId(queuedSession.sessionId) === normalizedHookSessionId
          );
          if (queueMatch) {
            hookProjectId = projectId;
            break;
          }
        }
      }

      let hookSeedEntry: ClaudeHistoryEntry | undefined;
      if (!hookProjectId) {
        const hookHistoryMatches = readHistoryEntries(historyPath)
          .filter(
            (entry) =>
              normalizeSessionId(entry.sessionId) === normalizedHookSessionId &&
              (!normalizedExplicitProjectId ||
                normalizeProjectId(entry.project) === normalizedExplicitProjectId)
          )
          .sort(
            (left, right) =>
              toQueueTimestampValue(right.timestamp) - toQueueTimestampValue(left.timestamp)
          );
        hookSeedEntry = hookHistoryMatches[0];
        if (hookSeedEntry) {
          hookProjectId = normalizeProjectId(hookSeedEntry.project);
        }
      }

      if (hookProjectId) {
        const hookProjectState = getOrCreateProjectState(state, hookProjectId);
        forcedHookKey = sessionKey(hookProjectId, normalizedHookSessionId);
        const existingHookSession = hookProjectState.queue.find(
          (queuedSession) => queuedSession.key === forcedHookKey
        );
        if (!existingHookSession) {
          const nowTimestamp = now();
          hookProjectState.queue.push({
            key: forcedHookKey,
            project: hookProjectId,
            sessionId: normalizedHookSessionId,
            timestamp: hookSeedEntry?.timestamp ?? nowTimestamp,
            display: hookSeedEntry?.display,
            messageCount: hookSeedEntry?.messageCount,
            status: "queued",
            attempts: 0,
            addedAt: nowTimestamp,
          });
        }
      } else {
        const message = `Unable to resolve hook session project for sessionId=${normalizedHookSessionId}`;
        warn(message);
        result.errors.push(message);
      }
    }

    const queueTotal = Object.values(state.projects).reduce(
      (sum, projectState) => sum + projectState.queue.length,
      0
    );
    const mode: "hook" | "catch_up" | "normal" = normalizedHookSessionId
      ? "hook"
      : queueTotal > CATCH_UP_QUEUE_THRESHOLD
      ? "catch_up"
      : "normal";
    const budget =
      mode === "hook"
        ? HOOK_MODE_BUDGET
        : mode === "catch_up"
        ? CATCH_UP_MODE_BUDGET
        : NORMAL_MODE_BUDGET;
    const selectionProjectId =
      mode === "hook" ? normalizedExplicitProjectId ?? hookProjectId : normalizedExplicitProjectId;

    const queueCandidates: QueuedSession[] = [];
    for (const [projectId, projectState] of Object.entries(state.projects)) {
      if (selectionProjectId && projectId !== selectionProjectId) continue;

      for (const queuedSession of projectState.queue) {
        queuedSession.project = projectId;
        queuedSession.sessionId = normalizeSessionId(queuedSession.sessionId);
        queuedSession.key = sessionKey(projectId, queuedSession.sessionId);
        if (queuedSession.status === "processing") queuedSession.status = "queued";
        queueCandidates.push(queuedSession);
      }
    }

    const orderedQueueCandidates = [...queueCandidates].sort(compareQueuedSessionsByOldest);
    const selected: QueuedSession[] = [];
    const selectedKeys = new Set<string>();

    if (forcedHookKey) {
      const forcedEntry = orderedQueueCandidates.find((queuedSession) => queuedSession.key === forcedHookKey);
      if (forcedEntry) {
        selected.push(forcedEntry);
        selectedKeys.add(forcedEntry.key);
      } else {
        const message = `Hook session not found in queue after enqueue key=${forcedHookKey}`;
        warn(message);
        result.errors.push(message);
      }
    }

    for (const queuedSession of orderedQueueCandidates) {
      if (selected.length >= budget) break;
      if (selectedKeys.has(queuedSession.key)) continue;
      selected.push(queuedSession);
      selectedKeys.add(queuedSession.key);
    }

    result.sessionsConsidered = queueCandidates.length;
    result.sessionsSelected = selected.length;

    const byProject = new Map<string, QueuedSession[]>();
    for (const queuedSession of selected) {
      const projectId = queuedSession.project;
      const existing = byProject.get(projectId);
      if (existing) {
        existing.push(queuedSession);
      } else {
        byProject.set(projectId, [queuedSession]);
      }
    }

    const runId = `run-${Date.now().toString(36)}`;
    const selectedAt = now();
    for (const queuedSession of selected) {
      queuedSession.status = "processing";
      queuedSession.lastAttemptAt = selectedAt;
      queuedSession.runId = runId;
      queuedSession.lastError = undefined;
    }

    log(
      `state=selection mode=${mode} queueTotal=${queueTotal} candidates=${queueCandidates.length} selected=${selected.length} budget=${budget} projectId=${selectionProjectId || "all"} incrementalAdded=${incrementalAdded} reset=${incrementalScan.reset}`,
      true
    );

    const progress = createProgress();

    if (selected.length === 0) {
      progress.info("No new sessions to process.");
      if (!dryRun) {
        await saveState(statePath, state);
      }
      log("state=done selected=0", true);
      return result;
    }

    progress.info(`Found ${selected.length} session${selected.length === 1 ? "" : "s"} to process.`);

    for (const [projectId, entries] of byProject.entries()) {
      const { projectDir, playbookPath, processedLogPath, projectLockPath } = resolveProjectPaths(
        storeDir,
        projectId
      );

      await ensureDir(projectDir);
      result.playbookPaths.push(playbookPath);
      result.processedLogPaths.push(processedLogPath);

      log(
        `state=project_start projectId=${projectId} selected=${entries.length} dryRun=${dryRun}`,
        true
      );

      const processedQueueKeys = new Set<string>();
      const failedQueueErrors = new Map<string, string>();
      let skippedPreviouslyProcessedCount = 0;

      await withLock(projectLockPath, async () => {
        const playbook: Playbook = await loadPlaybook(playbookPath);
        const processedSessions = await readProcessedSessionMap(processedLogPath);
        const pendingProcessedRecords: ProcessedSessionRecord[] = [];
        const pendingDiaryBatch: Array<{
          queueKey: string;
          sessionId: string;
          sessionPath: string;
          diary: DiaryEntry;
        }> = [];
        let playbookChanged = false;
        let projectReviewResult: ReviewResult | undefined;
        let projectShouldExportMemory = true;

        // Phase 1: Generate diaries from sessions
        for (let entryIdx = 0; entryIdx < entries.length; entryIdx++) {
          const entry = entries[entryIdx];
          const sessionId = normalizeSessionId(entry.sessionId);
          const queueKey = sessionKey(projectId, sessionId);
          const sessionPath = resolveSessionPath(projectId, sessionId, opts.config);
          const displayName = entry.display ? entry.display.slice(0, 50) : sessionId.slice(0, 12);
          progress.step(entryIdx + 1, entries.length, `Extracting diary — ${displayName}`);

          if (!includeProcessed && processedSessions.has(sessionId)) {
            result.sessionReports.push({
              projectId,
              sessionId,
              sessionPath,
              processed: false,
              skipped: true,
              skipReason: "already_processed",
              deltasGenerated: 0,
              deltasAccepted: 0,
              rejections: [],
            });
            processedQueueKeys.add(queueKey);
            skippedPreviouslyProcessedCount += 1;
            continue;
          }

          try {
            const sessionJsonl = await loadSessionJsonl(sessionPath);
            const transcript = renderSessionToTranscript(sessionJsonl);
            const sanitizedTranscript = sanitizeContent(transcript, {
              enabled: opts.config.sanitizationEnabled,
            });

            const metadata = extractSessionMetadata(sessionPath);

            // LLM extraction schema (omit fields filled from metadata)
            const ExtractionSchema = DiaryEntrySchema.omit({
              id: true,
              sessionPath: true,
              timestamp: true,
              agent: true,
              workspace: true,
              relatedSessions: true,
              searchAnchors: true,
            });

            const extracted = await extractDiary(
              ExtractionSchema,
              sanitizedTranscript,
              metadata,
              opts.config,
              claudeIO,
              PROMPTS.claudeImproveDiary
            );

            const diary: DiaryEntry = {
              id: generateDiaryId(sessionPath, sanitizedTranscript),
              sessionPath,
              timestamp: now(),
              agent: metadata.agent,
              workspace: metadata.workspace,
              relatedSessions: [],
              searchAnchors: [],
              ...(extracted as any),
            };

            pendingDiaryBatch.push({ queueKey, sessionId, sessionPath, diary });
          } catch (error: unknown) {
            const errorMsg = toErrorMessage(error);
            warn(`Session ${sessionId} failed diary extraction: ${errorMsg}`);
            result.errors.push(errorMsg);
            failedQueueErrors.set(queueKey, errorMsg);
            result.sessionReports.push({
              projectId,
              sessionId,
              sessionPath,
              processed: false,
              skipped: false,
              deltasGenerated: 0,
              deltasAccepted: 0,
              rejections: [],
              error: errorMsg,
            });
          }
        }

        // Phase 2: Batch reflect over all diaries for this project
        if (pendingDiaryBatch.length > 0) {
          try {
            const existingBullets = formatExistingBulletsForReflector(playbook);
            log(
              `state=batch_reflect_start projectId=${projectId} diaries=${pendingDiaryBatch.length} existingBullets=${playbook.bullets.length}`,
              true
            );
            progress.start(`Reflecting on ${pendingDiaryBatch.length} ${pendingDiaryBatch.length === 1 ? "diary" : "diaries"}...`);

            const reflection = await runBatchReflector(
              makeReflectorOutputSchema(8),
              pendingDiaryBatch.map((entry) => entry.diary),
              existingBullets,
              opts.config,
              claudeIO
            );
            const gated = normalizeQualityReducerOutput(
              postProcessSessionDeltas(reflection.deltas as PlaybookDelta[], playbook.bullets)
            );

            result.sessionsProcessed += pendingDiaryBatch.length;
            result.deltasGenerated += reflection.deltas.length;
            result.deltasAccepted += gated.accepted.length;
            result.deltasRejected += gated.rejected.length;

            progress.stop(`Reflection done — ${gated.accepted.length} learning${gated.accepted.length === 1 ? "" : "s"} accepted, ${gated.rejected.length} rejected.`);
            log(
              `state=batch_reflect_done projectId=${projectId} generated=${reflection.deltas.length} accepted=${gated.accepted.length} rejected=${gated.rejected.length}`,
              true
            );

            if (dryRun) {
              const dryRunPayload = {
                projectId,
                deltas: gated.accepted,
              };
              log(
                `state=dry_run_deltas projectId=${projectId} accepted=${gated.accepted.length} rejected=${gated.rejected.length}`,
                true
              );
              log(`dry_run_payload ${JSON.stringify(dryRunPayload)}`, true);
              result.proposedDeltas.push(dryRunPayload);
            } else {
              let deltasToApply = gated.accepted;

              // Interactive review: pause for user input between quality gates and curate
              if (opts.review?.enabled && isInteractive() && gated.accepted.length > 0) {
                projectReviewResult = await reviewLearnings(
                  projectId,
                  gated.accepted,
                  playbook,
                  opts.config,
                  opts.review
                );
                deltasToApply = projectReviewResult.deltasToApply;
                projectShouldExportMemory = projectReviewResult.shouldExportMemory;

                // Update counts to reflect user choices
                result.deltasAccepted = result.deltasAccepted - gated.accepted.length + deltasToApply.length;
              }

              if (deltasToApply.length > 0) {
                curatePlaybook(playbook, deltasToApply, opts.config);
                playbookChanged = true;
              }

              for (const processedEntry of pendingDiaryBatch) {
                const processedRecord: ProcessedSessionRecord = {
                  sessionId: processedEntry.sessionId,
                  processedAt: now(),
                  diaryId: processedEntry.diary.id,
                  deltasGenerated: 0,
                };
                pendingProcessedRecords.push(processedRecord);
                processedSessions.set(processedEntry.sessionId, processedRecord);
              }
            }

            for (const processedEntry of pendingDiaryBatch) {
              processedQueueKeys.add(processedEntry.queueKey);
              result.sessionReports.push({
                projectId,
                sessionId: processedEntry.sessionId,
                sessionPath: processedEntry.sessionPath,
                processed: true,
                skipped: false,
                diaryId: processedEntry.diary.id,
                deltasGenerated: 0,
                deltasAccepted: 0,
                rejections: [],
              });
            }
          } catch (error: unknown) {
            progress.stop("Reflection failed.");
            for (const failedEntry of pendingDiaryBatch) {
              const errorMsg = toErrorMessage(error);
              warn(`Batch reflection failed for ${failedEntry.sessionId}: ${errorMsg}`);
              result.errors.push(errorMsg);
              failedQueueErrors.set(failedEntry.queueKey, errorMsg);
              result.sessionReports.push({
                projectId,
                sessionId: failedEntry.sessionId,
                sessionPath: failedEntry.sessionPath,
                processed: false,
                skipped: false,
                deltasGenerated: 0,
                deltasAccepted: 0,
                rejections: [],
                error: errorMsg,
              });
            }
          }
        }

        // Phase 3: Persist
        if (!dryRun) {
          if (playbookChanged) {
            progress.start("Saving playbook...");
            await savePlaybook(playbook, playbookPath, { updateLastReflection: true });
            progress.stop("Playbook saved.");

            // Export to Claude memory directory (skip if review mode opted out)
            if (projectShouldExportMemory) {
              try {
                progress.start("Exporting to MEMORY.md...");
                const exportResult = await exportClaudeMemory(playbook, projectId, opts.config);
                progress.stop("Memory exported.");
                log(`state=memory_exported memoryDir=${exportResult.memoryDir}`, true);
              } catch (exportError) {
                progress.stop("Memory export failed.");
                warn(`Memory export failed: ${toErrorMessage(exportError)}`);
                result.errors.push(`Memory export failed: ${toErrorMessage(exportError)}`);
              }
            }
          }

          // Write review outputs (local file, clipboard, stdout)
          if (projectReviewResult?.outputs) {
            await writeReviewOutputs(projectReviewResult.outputs);
          }

          await appendProcessedSessions(processedLogPath, pendingProcessedRecords);
        }
      });

      if (!dryRun) {
        const projectState = getOrCreateProjectState(state, projectId);
        const beforeQueueLength = projectState.queue.length;
        projectState.queue = projectState.queue.filter(
          (queuedSession) => !processedQueueKeys.has(sessionKey(projectId, queuedSession.sessionId))
        );
        const removedCount = beforeQueueLength - projectState.queue.length;

        if (removedCount > 0) {
          projectState.stats.processed += removedCount;
        }
        if (skippedPreviouslyProcessedCount > 0) {
          projectState.stats.skipped += skippedPreviouslyProcessedCount;
        }

        for (const [queueKey, errorMessage] of failedQueueErrors.entries()) {
          const queuedSession = projectState.queue.find(
            (entry) => sessionKey(projectId, entry.sessionId) === queueKey
          );
          if (!queuedSession) continue;

          queuedSession.attempts += 1;
          queuedSession.lastAttemptAt = now();
          queuedSession.lastError = errorMessage;
          queuedSession.status = "queued";
          queuedSession.runId = undefined;
          projectState.stats.failed += 1;
        }

        for (const queuedSession of projectState.queue) {
          const key = sessionKey(projectId, queuedSession.sessionId);
          if (!selectedKeys.has(key)) continue;
          if (failedQueueErrors.has(key)) continue;
          queuedSession.status = "queued";
          queuedSession.runId = undefined;
        }

        projectState.lastRunAt = now();
      }

      log(`state=project_done projectId=${projectId}`, true);
    }

    if (!dryRun) {
      await saveState(statePath, state);
    }

    log(
      `state=done processed=${result.sessionsProcessed} accepted=${result.deltasAccepted} rejected=${result.deltasRejected}`,
      true
    );
    progress.info(
      `Done. Processed ${result.sessionsProcessed} session${result.sessionsProcessed === 1 ? "" : "s"}, ` +
      `${result.deltasAccepted} learning${result.deltasAccepted === 1 ? "" : "s"} accepted.`
    );
    return result;
  } finally {
    LLM_RETRY_CONFIG.perOperationTimeoutMs = previousPerOperationTimeoutMs;
    LLM_RETRY_CONFIG.totalTimeoutMs = previousTotalTimeoutMs;
  }
}
