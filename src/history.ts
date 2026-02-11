import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const CLAUDE_HISTORY_FILE_NAME = "history.jsonl";
const CLAUDE_DIR_NAME = ".claude";
const DAY_IN_MS = 24 * 60 * 60 * 1000;
const RECENCY_DECAY_LAMBDA = Math.log(10) / 14;
const STRUGGLE_PATTERN = /\b(error|failed|retry|exception|timeout)\b/gi;

export interface ClaudeHistoryEntry {
  display: string;
  /** ISO string — converted from numeric Unix ms at parse time */
  timestamp: string;
  project: string;
  sessionId: string;
  pastedContents?: string;
  messageCount?: number;
  [key: string]: unknown;
}

export interface HistoryScanCursor {
  path: string;
  offset: number;
  inode?: number;
  size?: number;
  mtimeMs?: number;
  partial?: string;
}

export interface ScoreAndSelectOptions {
  now?: Date;
  topKPerSignal?: number;
  maxSessions?: number;
}

export interface ScoredHistoryEntry extends ClaudeHistoryEntry {
  recencyScore: number;
  struggleScore: number;
  complexityScore: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function resolveHomePath(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/")) return path.join(os.homedir(), rawPath.slice(2));
  return path.resolve(rawPath);
}

function resolveHistoryPath(historyPath?: string): string {
  if (typeof historyPath === "string" && historyPath.trim() !== "") {
    return resolveHomePath(historyPath.trim());
  }
  return path.join(os.homedir(), CLAUDE_DIR_NAME, CLAUDE_HISTORY_FILE_NAME);
}

function parseHistoryEntry(rawLine: string): ClaudeHistoryEntry | null {
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(rawLine);
  } catch {
    return null;
  }

  if (!isRecord(parsedValue)) return null;

  const display: unknown = parsedValue.display;
  const timestamp: unknown = parsedValue.timestamp;
  const project: unknown = parsedValue.project;
  const sessionId: unknown = parsedValue.sessionId;
  const pastedContents: unknown = parsedValue.pastedContents;
  const messageCount: unknown = parsedValue.messageCount;

  if (
    typeof display !== "string" ||
    typeof project !== "string" ||
    typeof sessionId !== "string"
  ) {
    return null;
  }

  let isoTimestamp: string;
  if (typeof timestamp === "number" && Number.isFinite(timestamp)) {
    isoTimestamp = new Date(timestamp).toISOString();
  } else if (typeof timestamp === "string") {
    isoTimestamp = timestamp;
  } else {
    return null;
  }

  return {
    ...parsedValue,
    display,
    timestamp: isoTimestamp,
    project,
    sessionId,
    pastedContents: typeof pastedContents === "string" ? pastedContents : undefined,
    messageCount:
      typeof messageCount === "number" && Number.isFinite(messageCount) ? messageCount : undefined,
  };
}

function getAgeDays(timestamp: string, now: Date): number {
  const eventTimeMs: number = Date.parse(timestamp);
  if (!Number.isFinite(eventTimeMs)) return Number.POSITIVE_INFINITY;
  const ageMs: number = Math.max(0, now.getTime() - eventTimeMs);
  return ageMs / DAY_IN_MS;
}

function getRecencyScore(timestamp: string, now: Date): number {
  const ageDays: number = getAgeDays(timestamp, now);
  if (!Number.isFinite(ageDays)) return 0;
  return Math.exp(-RECENCY_DECAY_LAMBDA * ageDays);
}

function getStruggleScore(display: string): number {
  const matches: RegExpMatchArray | null = display.match(STRUGGLE_PATTERN);
  return matches ? matches.length : 0;
}

function getComplexityScore(entry: ClaudeHistoryEntry): number {
  const messageCount: number = entry.messageCount ?? 0;
  if (!Number.isFinite(messageCount) || messageCount <= 0) return 0;
  return Math.log2(messageCount + 1);
}

function compareScore<K extends keyof ScoredHistoryEntry>(
  key: K
): (a: ScoredHistoryEntry, b: ScoredHistoryEntry) => number {
  return (a: ScoredHistoryEntry, b: ScoredHistoryEntry): number => {
    const left: number = a[key] as number;
    const right: number = b[key] as number;
    const scoreDelta: number = right - left;
    if (scoreDelta !== 0) return scoreDelta;
    return Date.parse(b.timestamp) - Date.parse(a.timestamp);
  };
}

function getSessionKey(entry: ClaudeHistoryEntry): string {
  return `${entry.project}::${entry.sessionId}`;
}

export function readHistoryEntries(historyPath?: string): ClaudeHistoryEntry[] {
  const resolvedPath: string = resolveHistoryPath(historyPath);
  if (!fs.existsSync(resolvedPath)) return [];

  const fileContent: string = fs.readFileSync(resolvedPath, "utf-8");
  const entries: ClaudeHistoryEntry[] = [];

  for (const rawLine of fileContent.split(/\r?\n/u)) {
    const trimmedLine: string = rawLine.trim();
    if (trimmedLine.length === 0) continue;

    const entry: ClaudeHistoryEntry | null = parseHistoryEntry(trimmedLine);
    if (entry) entries.push(entry);
  }

  return entries;
}

export async function readHistoryEntriesIncremental(
  historyPath?: string,
  cursor?: HistoryScanCursor
): Promise<{ entries: ClaudeHistoryEntry[]; cursor: HistoryScanCursor; reset: boolean }> {
  const resolvedPath: string = resolveHistoryPath(historyPath);
  const initialReset: boolean = !cursor || cursor.path !== resolvedPath;

  if (!fs.existsSync(resolvedPath)) {
    return {
      entries: [],
      cursor: {
        path: resolvedPath,
        offset: 0,
      },
      reset: initialReset,
    };
  }

  const stat: fs.Stats = fs.statSync(resolvedPath);
  const rawInode: unknown = (stat as { ino?: unknown }).ino;
  const inode: number | undefined = typeof rawInode === "number" ? rawInode : undefined;
  const cursorOffset: number =
    typeof cursor?.offset === "number" && Number.isFinite(cursor.offset) && cursor.offset >= 0
      ? Math.floor(cursor.offset)
      : 0;
  const inodeMismatch: boolean =
    typeof cursor?.inode === "number" && typeof inode === "number" && cursor.inode !== inode;
  const fileShrank: boolean = stat.size < cursorOffset;
  const reset: boolean = initialReset || inodeMismatch || fileShrank;
  const startOffset: number = reset ? 0 : cursorOffset;
  const previousPartial: string = reset ? "" : cursor?.partial ?? "";

  const nextCursorBase: HistoryScanCursor = {
    path: resolvedPath,
    offset: stat.size,
    inode,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };

  if (stat.size === startOffset) {
    return {
      entries: [],
      cursor: previousPartial.length > 0 ? { ...nextCursorBase, partial: previousPartial } : nextCursorBase,
      reset,
    };
  }

  const stream: fs.ReadStream = fs.createReadStream(resolvedPath, {
    encoding: "utf8",
    start: startOffset,
  });

  let appendedText = "";
  for await (const chunk of stream) {
    appendedText += chunk;
  }

  const combinedText: string = `${previousPartial}${appendedText}`;
  const hasTrailingNewline: boolean = /\r?\n$/u.test(combinedText);
  const segments: string[] = combinedText.split(/\r?\n/u);
  let partial: string | undefined;

  if (hasTrailingNewline) {
    if (segments.length > 0 && segments[segments.length - 1] === "") segments.pop();
  } else {
    partial = segments.pop();
  }

  const entries: ClaudeHistoryEntry[] = [];
  for (const rawLine of segments) {
    const trimmedLine: string = rawLine.trim();
    if (trimmedLine.length === 0) continue;

    const entry: ClaudeHistoryEntry | null = parseHistoryEntry(trimmedLine);
    if (entry) entries.push(entry);
  }

  return {
    entries,
    cursor: partial && partial.length > 0 ? { ...nextCursorBase, partial } : nextCursorBase,
    reset,
  };
}

export function groupByProject(entries: ClaudeHistoryEntry[]): Record<string, ClaudeHistoryEntry[]> {
  const grouped: Record<string, ClaudeHistoryEntry[]> = {};
  for (const entry of entries) {
    const projectKey: string = entry.project || "unknown";
    if (!grouped[projectKey]) grouped[projectKey] = [];
    grouped[projectKey].push(entry);
  }
  return grouped;
}

export function filterByDays(entries: ClaudeHistoryEntry[], days: number): ClaudeHistoryEntry[] {
  const maxAgeDays: number = Number.isFinite(days) ? Math.max(0, days) : 0;
  const now: Date = new Date();
  return entries.filter((entry: ClaudeHistoryEntry): boolean => {
    const ageDays: number = getAgeDays(entry.timestamp, now);
    return Number.isFinite(ageDays) && ageDays <= maxAgeDays;
  });
}

export function scoreAndSelect(
  entries: ClaudeHistoryEntry[],
  opts: ScoreAndSelectOptions = {}
): ScoredHistoryEntry[] {
  if (entries.length === 0) return [];

  const now: Date = opts.now ?? new Date();
  const topKPerSignal: number = Math.max(1, Math.floor(opts.topKPerSignal ?? 5));
  const maxSessions: number = Math.max(1, Math.floor(opts.maxSessions ?? 20));

  const scoredEntries: ScoredHistoryEntry[] = entries.map((entry: ClaudeHistoryEntry): ScoredHistoryEntry => ({
    ...entry,
    recencyScore: getRecencyScore(entry.timestamp, now),
    struggleScore: getStruggleScore(entry.display),
    complexityScore: getComplexityScore(entry),
  }));

  const topRecency: ScoredHistoryEntry[] = [...scoredEntries].sort(compareScore("recencyScore")).slice(0, topKPerSignal);
  const topStruggle: ScoredHistoryEntry[] = [...scoredEntries].sort(compareScore("struggleScore")).slice(0, topKPerSignal);
  const topComplexity: ScoredHistoryEntry[] = [...scoredEntries].sort(compareScore("complexityScore")).slice(0, topKPerSignal);

  const deduped: ScoredHistoryEntry[] = [];
  const seen: Set<string> = new Set<string>();

  for (const entry of [...topRecency, ...topStruggle, ...topComplexity]) {
    const key: string = getSessionKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
    if (deduped.length >= maxSessions) break;
  }

  return deduped;
}
