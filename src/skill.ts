import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import type { ImproveConfig } from "./config.js";
import type {
  PerSessionSkillAnalysis,
  AggregateSkillAnalysis,
  ImprovedSkill,
} from "./skill-schemas.js";
import {
  PerSessionSkillAnalysisSchema,
  AggregateSkillAnalysisSchema,
  ImprovedSkillSchema,
} from "./skill-schemas.js";
import { SKILL_PROMPTS } from "./skill-prompts.js";
import {
  discoverSkillSessions,
  type DiscoveredSkillSession,
} from "./skill-discover.js";
import {
  resolveSkillStatePath,
  loadSkillState,
  saveSkillState,
  type SkillAnalysisState,
} from "./skill-state.js";
import {
  formatSkillOutput,
  type SkillOutputMode,
  type SkillOutputContext,
} from "./skill-output.js";
import { loadSessionJsonl, renderSessionToTranscript } from "./session.js";
import { sanitize as sanitizeContent } from "./sanitize.js";
import {
  fillPrompt,
  generateObjectSafe,
  llmWithRetry,
  LLM_RETRY_CONFIG,
  type LLMIO,
} from "./llm.js";
import { createClaudeCLIIO } from "./llm-cli.js";
import { isInteractive } from "./review.js";
import { expandPath, ensureDir, truncateForContext, log, warn, now } from "./utils.js";

// ============================================================================
// Progress output (always visible on stderr)
// ============================================================================

function progress(msg: string): void {
  process.stderr.write(`\r\x1b[K${msg}`);
}

function progressDone(msg: string): void {
  process.stderr.write(`\r\x1b[K${msg}\n`);
}

// ============================================================================
// Types
// ============================================================================

export interface SkillAnalysisOptions {
  skillName: string;
  mode: SkillOutputMode;
  config: ImproveConfig;
  deep?: boolean;
  force?: boolean;
  maxSessions?: number;
  apply?: boolean;
  verbose?: boolean;
  model?: string;
}

export interface SkillAnalysisResult {
  skillName: string;
  skillPath: string;
  mode: SkillOutputMode;
  sessionsDiscovered: number;
  sessionsAnalyzed: number;
  sessionsSkipped: number;
  perSessionAnalyses: Array<{
    sessionId: string;
    analysis: PerSessionSkillAnalysis;
  }>;
  aggregate: AggregateSkillAnalysis | null;
  output: string;
  improvedSkillPath?: string;
  errors: string[];
}

// ============================================================================
// Constants
// ============================================================================

const DEFAULT_MAX_SESSIONS = 15;
const DEFAULT_STORE_DIR = path.join(os.homedir(), ".claude-improve");
const SKILL_ANALYSIS_PER_OP_TIMEOUT_MS = 180_000;
const SKILL_ANALYSIS_TOTAL_TIMEOUT_MS = 600_000;

// ============================================================================
// Helpers
// ============================================================================

function resolveSkillPath(skillName: string): string {
  return path.join(os.homedir(), ".claude", "skills", skillName, "SKILL.md");
}

function resolveStoreDir(config: ImproveConfig): string {
  const configured = config.storeDir?.trim();
  if (configured) return path.resolve(expandPath(configured));
  return path.resolve(DEFAULT_STORE_DIR);
}

async function readSkillContent(skillPath: string): Promise<string> {
  if (!fs.existsSync(skillPath)) {
    throw new Error(`Skill file not found: ${skillPath}`);
  }
  return fs.promises.readFile(skillPath, "utf-8");
}

function formatPerSessionAnalysesForAggregation(
  analyses: Array<{ sessionId: string; analysis: PerSessionSkillAnalysis }>
): string {
  if (analyses.length === 0) return "(No session analyses)";

  return analyses
    .map(
      (entry, i) =>
        `### Session ${i + 1} (${entry.sessionId.slice(0, 8)})
- Adherence: ${entry.analysis.overallAdherence} (${entry.analysis.adherenceScore}/10)
- Outcome: ${entry.analysis.outcomeQuality}
- Summary: ${entry.analysis.summary}

Strengths:
${entry.analysis.strengths.map((s) => `- ${s}`).join("\n") || "- (none)"}

Failures:
${entry.analysis.failures.map((f) => `- [${f.rootCause}] ${f.guidanceSection}: ${f.description}`).join("\n") || "- (none)"}

Gaps:
${entry.analysis.gaps.map((g) => `- [${g.severity}] ${g.description}`).join("\n") || "- (none)"}

User frustrations:
${entry.analysis.userFrustrations.map((uf) => `- ${uf}`).join("\n") || "- (none)"}`
    )
    .join("\n\n");
}

// ============================================================================
// Main Orchestrator
// ============================================================================

export async function analyzeSkill(opts: SkillAnalysisOptions): Promise<SkillAnalysisResult> {
  const {
    skillName,
    mode,
    config,
    deep = false,
    force = false,
    apply = false,
    verbose = false,
    model = "opus",
  } = opts;
  const maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const storeDir = resolveStoreDir(config);

  const claudeIO: LLMIO = createClaudeCLIIO(SKILL_ANALYSIS_PER_OP_TIMEOUT_MS, model);
  const previousPerOpTimeout = LLM_RETRY_CONFIG.perOperationTimeoutMs;
  const previousTotalTimeout = LLM_RETRY_CONFIG.totalTimeoutMs;
  LLM_RETRY_CONFIG.perOperationTimeoutMs = SKILL_ANALYSIS_PER_OP_TIMEOUT_MS;
  LLM_RETRY_CONFIG.totalTimeoutMs = SKILL_ANALYSIS_TOTAL_TIMEOUT_MS;

  try {
    log(`state=skill_start skill=${skillName} mode=${mode} deep=${deep} force=${force} maxSessions=${maxSessions}`, true);

    // Step 1: Read the skill
    const skillPath = resolveSkillPath(skillName);
    progress(`Loading skill "${skillName}"...`);
    const skillContent = await readSkillContent(skillPath);
    log(`state=skill_loaded path=${skillPath} chars=${skillContent.length}`, true);

    // Step 2: Discover sessions
    progress(`Searching for sessions using "${skillName}"...`);
    const discovered = await discoverSkillSessions({ skillName, config, deep });
    progressDone(`Found ${discovered.length} session${discovered.length === 1 ? "" : "s"} using "${skillName}".`);

    // Step 3: Filter already-analyzed sessions
    const statePath = resolveSkillStatePath(storeDir, skillName);
    let state = await loadSkillState(statePath);
    if (!state) {
      state = { skillName, analyzedSessions: [], totalRuns: 0 };
    }

    const analyzedSet = new Set(state.analyzedSessions);
    let toAnalyze: DiscoveredSkillSession[];

    if (force) {
      toAnalyze = discovered.slice(0, maxSessions);
    } else {
      toAnalyze = discovered
        .filter((s) => !analyzedSet.has(s.sessionId))
        .slice(0, maxSessions);
    }

    const skipped = discovered.length - toAnalyze.length;
    log(`state=skill_selection discovered=${discovered.length} toAnalyze=${toAnalyze.length} skipped=${skipped}`, true);

    const result: SkillAnalysisResult = {
      skillName,
      skillPath,
      mode,
      sessionsDiscovered: discovered.length,
      sessionsAnalyzed: 0,
      sessionsSkipped: skipped,
      perSessionAnalyses: [],
      aggregate: null,
      output: "",
      errors: [],
    };

    if (toAnalyze.length === 0) {
      if (discovered.length === 0) {
        result.output = `No sessions found that use the "${skillName}" skill. Try --deep for a more thorough search.`;
      } else {
        result.output = `All ${discovered.length} sessions using "${skillName}" have already been analyzed. Use --force to reprocess.`;
      }
      return result;
    }

    progressDone(`Analyzing ${toAnalyze.length} session${toAnalyze.length === 1 ? "" : "s"} (${skipped} already processed)...`);

    // Step 4: Per-session analysis
    const truncatedSkillContent = truncateForContext(skillContent, { maxChars: 30000 });

    for (let i = 0; i < toAnalyze.length; i++) {
      const session = toAnalyze[i];
      const label = session.display
        ? session.display.slice(0, 50).replace(/\n/g, " ")
        : session.sessionId.slice(0, 8);
      progress(`[${i + 1}/${toAnalyze.length}] Analyzing: ${label}...`);
      log(`state=session_analyze sessionId=${session.sessionId.slice(0, 8)} path=${session.sessionPath}`, true);

      try {
        const sessionJsonl = await loadSessionJsonl(session.sessionPath);
        const transcript = renderSessionToTranscript(sessionJsonl);
        const sanitizedTranscript = sanitizeContent(transcript, {
          enabled: config.sanitizationEnabled,
        });
        const truncatedTranscript = truncateForContext(sanitizedTranscript, { maxChars: 50000 });

        const prompt = fillPrompt(SKILL_PROMPTS.perSessionAnalysis, {
          skillName,
          skillContent: truncatedSkillContent,
          sessionId: session.sessionId,
          transcript: truncatedTranscript,
        });

        const analysis = await llmWithRetry(async () => {
          return generateObjectSafe(
            PerSessionSkillAnalysisSchema,
            prompt,
            config,
            3,
            claudeIO
          );
        }, `skill-analyze-session-${session.sessionId.slice(0, 8)}`);

        result.perSessionAnalyses.push({
          sessionId: session.sessionId,
          analysis,
        });
        result.sessionsAnalyzed += 1;

        // Track in state
        if (!analyzedSet.has(session.sessionId)) {
          state.analyzedSessions.push(session.sessionId);
          analyzedSet.add(session.sessionId);
        }

        progressDone(`[${i + 1}/${toAnalyze.length}] ${session.sessionId.slice(0, 8)}: adherence=${analysis.adherenceScore}/10 outcome=${analysis.outcomeQuality}`);
        log(
          `state=session_done sessionId=${session.sessionId.slice(0, 8)} adherence=${analysis.overallAdherence} score=${analysis.adherenceScore}`,
          true
        );
      } catch (err: any) {
        const msg = `Session ${session.sessionId.slice(0, 8)} analysis failed: ${err.message}`;
        progressDone(`[${i + 1}/${toAnalyze.length}] ${session.sessionId.slice(0, 8)}: FAILED`);
        warn(msg);
        result.errors.push(msg);
      }
    }

    if (result.perSessionAnalyses.length === 0) {
      result.output = `All ${toAnalyze.length} session analyses failed. Check --verbose for details.`;
      await saveSkillState(statePath, state);
      return result;
    }

    // Step 5: Aggregate analysis
    progress(`Aggregating findings across ${result.perSessionAnalyses.length} sessions...`);
    log(`state=aggregate_start sessions=${result.perSessionAnalyses.length}`, true);

    try {
      const formattedAnalyses = formatPerSessionAnalysesForAggregation(result.perSessionAnalyses);
      const aggregatePrompt = fillPrompt(SKILL_PROMPTS.aggregateAnalysis, {
        skillName,
        skillContent: truncatedSkillContent,
        analyses: truncateForContext(formattedAnalyses, { maxChars: 50000 }),
        totalSessions: String(result.perSessionAnalyses.length),
      });

      result.aggregate = await llmWithRetry(async () => {
        return generateObjectSafe(
          AggregateSkillAnalysisSchema,
          aggregatePrompt,
          config,
          3,
          claudeIO
        );
      }, "skill-aggregate");

      progressDone(`Aggregate: avg adherence=${result.aggregate.averageAdherenceScore.toFixed(1)}/10, ${result.aggregate.suggestions.length} suggestions.`);
      log(
        `state=aggregate_done avgScore=${result.aggregate.averageAdherenceScore.toFixed(1)} suggestions=${result.aggregate.suggestions.length}`,
        true
      );
    } catch (err: any) {
      const msg = `Aggregate analysis failed: ${err.message}`;
      warn(msg);
      result.errors.push(msg);
    }

    // Step 6: Auto-improve (if requested)
    if (mode === "auto-improve" && result.aggregate) {
      progress("Generating improved SKILL.md...");
      log("state=improve_start", true);

      try {
        const improvePrompt = fillPrompt(SKILL_PROMPTS.improveSkill, {
          skillName,
          skillContent,
          aggregateAnalysis: JSON.stringify(result.aggregate, null, 2),
        });

        const improved = await llmWithRetry(async () => {
          return generateObjectSafe(
            ImprovedSkillSchema,
            improvePrompt,
            config,
            3,
            claudeIO
          );
        }, "skill-improve");

        // Determine output path
        let outputPath: string;
        if (apply) {
          if (!isInteractive()) {
            warn("--apply requires a TTY for confirmation. Writing to SKILL.md.improved instead.");
            outputPath = skillPath + ".improved";
          } else {
            // Import clack for confirmation
            const { confirm } = await import("@clack/prompts");
            const shouldApply = await confirm({
              message: `Overwrite ${skillPath} with the improved version?`,
            });

            if (shouldApply === true) {
              outputPath = skillPath;
            } else {
              outputPath = skillPath + ".improved";
            }
          }
        } else {
          outputPath = skillPath + ".improved";
        }

        await ensureDir(path.dirname(outputPath));
        await fs.promises.writeFile(outputPath, improved.improvedContent, "utf-8");
        result.improvedSkillPath = outputPath;

        progressDone(`Improved skill written to: ${outputPath}`);
        log(`state=improve_done path=${outputPath} changes=${improved.changesSummary.length}`, true);

        // Pass changes summary to output formatter
        (result as any)._changesSummary = improved.changesSummary;
      } catch (err: any) {
        const msg = `Skill improvement failed: ${err.message}`;
        warn(msg);
        result.errors.push(msg);
      }
    }

    // Step 7: Format output
    progressDone("");
    const outputCtx: SkillOutputContext = {
      skillName,
      skillPath,
      mode,
      sessionsDiscovered: result.sessionsDiscovered,
      sessionsAnalyzed: result.sessionsAnalyzed,
      perSessionAnalyses: result.perSessionAnalyses,
      aggregate: result.aggregate,
      improvedSkillPath: result.improvedSkillPath,
      changesSummary: (result as any)._changesSummary,
    };
    result.output = formatSkillOutput(outputCtx);

    // Step 8: Save state
    await saveSkillState(statePath, state);

    log(
      `state=skill_done analyzed=${result.sessionsAnalyzed} errors=${result.errors.length}`,
      true
    );

    return result;
  } finally {
    LLM_RETRY_CONFIG.perOperationTimeoutMs = previousPerOpTimeout;
    LLM_RETRY_CONFIG.totalTimeoutMs = previousTotalTimeout;
  }
}
