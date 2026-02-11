import type { PlaybookBullet, PlaybookDelta } from "./types.js";

const DEFAULT_SIMILARITY_THRESHOLD = 0.55;
const DEFAULT_MAX_ADDS = 8;
const DEFAULT_MAX_TOTAL = 8;
const MAX_PASS_THROUGH_DELTAS = 2;
const MIN_ACCEPTABLE_SCORE = 3;

const CATEGORY_WEIGHTS: Record<string, number> = {
  preferences: 6,
  pitfalls: 5,
  repo_conventions: 4,
  workflow: 3,
  tooling: 2,
  debugging: 1,
};

const CATEGORY_QUOTAS: Record<string, number> = {
  preferences: 2,
  pitfalls: 3,
  repo_conventions: 2,
  workflow: 1,
  tooling: 1,
  debugging: 1,
};

const STOPWORDS = new Set([
  "the", "and", "for", "that", "with", "this", "from", "into", "your", "you", "are", "was",
  "were", "have", "has", "had", "not", "but", "can", "should", "would", "could", "will", "when",
  "then", "than", "about", "after", "before", "over", "under", "into", "onto", "between", "within",
  "without", "because", "while", "where", "which", "what", "why", "how", "use", "using", "used",
  "run", "runs", "running", "just", "only", "very", "more", "most", "some", "many", "each", "per",
  "all", "any", "both", "also", "their", "there", "them", "they", "our", "out", "off", "via", "per",
]);

const ABSOLUTE_PATH_PATTERN = /(?:\/Users\/|\/home\/|~\/)/i;
const COMMIT_HASH_PATTERN = /\b[a-f0-9]{7,40}\b/i;
const BACKTICK_ANCHOR_PATTERN = /`[^`]+`/;
const SRC_OR_FILE_ANCHOR_PATTERN = /(?:\bsrc\/[\w./-]+|\b[\w.-]+\.[a-z0-9]{1,8}\b)/i;
const STRUGGLE_SIGNAL_PATTERN = /\b(failed|blocked|retry|stuck|frustrated)\b/i;
const GENERIC_GIT_LOG_PATTERN = /\bgit\s+log\s+-p\b/i;
const GIT_LOG_WITH_PATH_CONTEXT_PATTERN = /\bgit\s+log\s+-p\s+--\s+\S+/i;

interface RejectedDelta {
  delta: PlaybookDelta;
  reason: string;
}

interface PostProcessResult {
  accepted: PlaybookDelta[];
  rejected: RejectedDelta[];
}

interface FlattenedDelta {
  delta: PlaybookDelta;
  index: number;
  sessionId?: string;
}

interface CandidateDelta {
  delta: PlaybookDelta;
  index: number;
  sessionId?: string;
  text: string;
  tokens: Set<string>;
  score: number;
  category: string | null;
  hasAbsolutePath: boolean;
  hasCommitHash: boolean;
}

interface WinnerCandidate {
  candidate: CandidateDelta;
  sessionCount: number;
}

interface ProcessOptions {
  similarityThreshold: number;
  maxContentDeltas: number;
  maxTotalDeltas?: number;
  annotateMultiSessionPreferences: boolean;
}

export function postProcessSessionDeltas(
  deltas: PlaybookDelta[],
  existingBullets: PlaybookBullet[],
  similarityThreshold = DEFAULT_SIMILARITY_THRESHOLD
): PostProcessResult {
  const flattened = deltas.map((delta, index) => ({
    delta,
    index,
    sessionId: getSessionId(delta),
  }));

  return processDeltas(flattened, existingBullets, {
    similarityThreshold,
    maxContentDeltas: DEFAULT_MAX_ADDS,
    annotateMultiSessionPreferences: false,
  });
}

export function consolidateProjectDeltas(
  perSession: Array<{ sessionId: string; deltas: PlaybookDelta[] }>,
  existingBullets: PlaybookBullet[],
  opts: { maxTotal?: number; similarityThreshold?: number } = {}
): PostProcessResult {
  const flattened: FlattenedDelta[] = [];
  let index = 0;

  for (const session of perSession) {
    for (const delta of session.deltas) {
      flattened.push({ delta, index, sessionId: session.sessionId });
      index += 1;
    }
  }

  const maxTotal = opts.maxTotal ?? DEFAULT_MAX_TOTAL;

  return processDeltas(flattened, existingBullets, {
    similarityThreshold: opts.similarityThreshold ?? DEFAULT_SIMILARITY_THRESHOLD,
    maxContentDeltas: maxTotal,
    maxTotalDeltas: maxTotal,
    annotateMultiSessionPreferences: true,
  });
}

function processDeltas(
  flattened: FlattenedDelta[],
  existingBullets: PlaybookBullet[],
  options: ProcessOptions
): PostProcessResult {
  const rejected: RejectedDelta[] = [];
  const existingById = new Map(existingBullets.map((bullet) => [bullet.id, bullet]));
  const existingTokenSets = buildExistingTokenSets(existingBullets);
  const contentCandidates: CandidateDelta[] = [];
  const passThroughCandidates: PlaybookDelta[] = [];

  for (const entry of flattened) {
    const normalizedDelta = normalizePitfallAvoidPrefix(entry.delta);

    if (!isContentDelta(normalizedDelta)) {
      passThroughCandidates.push(normalizedDelta);
      continue;
    }

    const text = getDeltaText(normalizedDelta).trim();
    const hasAbsolutePath = ABSOLUTE_PATH_PATTERN.test(text);
    const hasCommitHash = COMMIT_HASH_PATTERN.test(text);

    if (normalizedDelta.type === "add" && hasAbsolutePath) {
      rejected.push({ delta: normalizedDelta, reason: "Contains absolute path" });
      continue;
    }

    if (normalizedDelta.type === "add" && hasCommitHash) {
      rejected.push({ delta: normalizedDelta, reason: "Contains commit hash" });
      continue;
    }

    const category = getDeltaCategory(normalizedDelta, existingById);
    const candidate: CandidateDelta = {
      delta: normalizedDelta,
      index: entry.index,
      sessionId: entry.sessionId,
      text,
      tokens: tokenize(text),
      score: 0,
      category,
      hasAbsolutePath,
      hasCommitHash,
    };

    candidate.score = scoreCandidate(candidate);
    contentCandidates.push(candidate);
  }

  const winners = clusterCandidates(contentCandidates, options.similarityThreshold, rejected);
  const existingThreshold = Math.min(1, options.similarityThreshold + 0.1);

  const dedupedWinners: WinnerCandidate[] = [];
  for (const winner of winners) {
    const candidate = winner.candidate;

    if (
      candidate.delta.type === "add" &&
      isNearDuplicateOfExisting(candidate.tokens, existingTokenSets, existingThreshold)
    ) {
      rejected.push({ delta: candidate.delta, reason: "Near-duplicate of existing bullet" });
      continue;
    }

    let resolvedCandidate = candidate;
    if (
      options.annotateMultiSessionPreferences &&
      winner.sessionCount >= 2 &&
      candidate.delta.type === "add" &&
      candidate.category === "preferences"
    ) {
      resolvedCandidate = annotateObservedAcrossSessions(candidate, winner.sessionCount);
    }

    if (resolvedCandidate.score < MIN_ACCEPTABLE_SCORE) {
      rejected.push({ delta: resolvedCandidate.delta, reason: `Low score: ${resolvedCandidate.score}` });
      continue;
    }

    dedupedWinners.push({ candidate: resolvedCandidate, sessionCount: winner.sessionCount });
  }

  dedupedWinners.sort((a, b) => compareCandidatePriority(a.candidate, b.candidate));

  const categoryCounts = new Map<string, number>();
  const acceptedContent: PlaybookDelta[] = [];

  for (const winner of dedupedWinners) {
    const candidate = winner.candidate;

    if (acceptedContent.length >= options.maxContentDeltas) {
      rejected.push({ delta: candidate.delta, reason: "Exceeded max add/replace delta limit" });
      continue;
    }

    if (candidate.category) {
      const quota = CATEGORY_QUOTAS[candidate.category];
      if (typeof quota === "number") {
        const currentCount = categoryCounts.get(candidate.category) ?? 0;
        if (currentCount >= quota) {
          rejected.push({ delta: candidate.delta, reason: `Category quota exceeded: ${candidate.category}` });
          continue;
        }
        categoryCounts.set(candidate.category, currentCount + 1);
      }
    }

    acceptedContent.push(candidate.delta);
  }

  const acceptedPassThrough: PlaybookDelta[] = [];
  for (const delta of passThroughCandidates) {
    if (acceptedPassThrough.length >= MAX_PASS_THROUGH_DELTAS) {
      rejected.push({ delta, reason: "Exceeded pass-through delta limit" });
      continue;
    }
    acceptedPassThrough.push(delta);
  }

  let accepted = [...acceptedContent, ...acceptedPassThrough];

  if (typeof options.maxTotalDeltas === "number" && accepted.length > options.maxTotalDeltas) {
    const overflow = accepted.slice(options.maxTotalDeltas);
    accepted = accepted.slice(0, options.maxTotalDeltas);
    for (const delta of overflow) {
      rejected.push({ delta, reason: "Exceeded max total delta limit" });
    }
  }

  return { accepted, rejected };
}

function annotateObservedAcrossSessions(candidate: CandidateDelta, sessionCount: number): CandidateDelta {
  const delta = candidate.delta;
  if (delta.type !== "add") return candidate;

  const observedText = `(Observed in ${sessionCount} sessions)`;
  const baseReason = (delta.reason || "").trim();
  const reason = baseReason.includes(observedText)
    ? baseReason
    : `${baseReason}${baseReason ? " " : ""}${observedText}`.trim();

  return {
    ...candidate,
    delta: {
      ...delta,
      reason,
      bullet: {
        ...delta.bullet,
        pinned: true,
        pinnedReason: "Observed across multiple sessions",
      },
    },
  };
}

function clusterCandidates(
  candidates: CandidateDelta[],
  similarityThreshold: number,
  rejected: RejectedDelta[]
): WinnerCandidate[] {
  if (candidates.length === 0) return [];

  const uf = new UnionFind(candidates.length);

  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const similarity = jaccardSimilarity(candidates[i].tokens, candidates[j].tokens);
      if (similarity >= similarityThreshold) uf.union(i, j);
    }
  }

  const groups = new Map<number, CandidateDelta[]>();
  for (let i = 0; i < candidates.length; i += 1) {
    const root = uf.find(i);
    const group = groups.get(root);
    if (group) { group.push(candidates[i]); continue; }
    groups.set(root, [candidates[i]]);
  }

  const orderedGroups = [...groups.values()].sort((a, b) => {
    const minA = Math.min(...a.map((entry) => entry.index));
    const minB = Math.min(...b.map((entry) => entry.index));
    return minA - minB;
  });

  const winners: WinnerCandidate[] = [];

  for (const group of orderedGroups) {
    const sorted = [...group].sort(compareCandidatePriority);
    const winner = sorted[0];
    const sessionCount = getUniqueSessionCount(group);

    for (let i = 1; i < sorted.length; i += 1) {
      rejected.push({ delta: sorted[i].delta, reason: "Near-duplicate of higher-scored delta" });
    }

    winners.push({ candidate: winner, sessionCount });
  }

  return winners;
}

function isNearDuplicateOfExisting(
  tokens: Set<string>,
  existingTokenSets: Set<string>[],
  threshold: number
): boolean {
  for (const existingTokens of existingTokenSets) {
    const similarity = jaccardSimilarity(tokens, existingTokens);
    if (similarity >= threshold) return true;
  }
  return false;
}

function buildExistingTokenSets(existingBullets: PlaybookBullet[]): Set<string>[] {
  const tokenSets: Set<string>[] = [];
  for (const bullet of existingBullets) {
    const normalizedContent = normalizePitfallBulletContent(bullet.category, bullet.content);
    tokenSets.push(tokenize(normalizedContent));
  }
  return tokenSets;
}

function getUniqueSessionCount(group: CandidateDelta[]): number {
  const sessions = new Set<string>();
  for (const candidate of group) {
    if (candidate.sessionId) sessions.add(candidate.sessionId);
  }
  return sessions.size;
}

function compareCandidatePriority(a: CandidateDelta, b: CandidateDelta): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.index !== b.index) return a.index - b.index;
  return a.text.localeCompare(b.text);
}

function scoreCandidate(candidate: CandidateDelta): number {
  let score = CATEGORY_WEIGHTS[candidate.category ?? ""] ?? 0;

  const reasonText = getDeltaReasonText(candidate.delta);
  if (STRUGGLE_SIGNAL_PATTERN.test(reasonText)) score += 2;
  if (BACKTICK_ANCHOR_PATTERN.test(candidate.text)) score += 1;
  if (SRC_OR_FILE_ANCHOR_PATTERN.test(candidate.text)) score += 1;
  if (candidate.hasAbsolutePath) score -= 6;
  if (candidate.hasCommitHash) score -= 4;
  if (isGenericGitLogFiller(candidate.text)) score -= 3;

  return score;
}

function isGenericGitLogFiller(text: string): boolean {
  if (!GENERIC_GIT_LOG_PATTERN.test(text)) return false;
  if (GIT_LOG_WITH_PATH_CONTEXT_PATTERN.test(text)) return false;
  return !SRC_OR_FILE_ANCHOR_PATTERN.test(text);
}

function getDeltaReasonText(delta: PlaybookDelta): string {
  if (delta.type === "add") return delta.reason;
  if (delta.type === "replace") return delta.reason ?? "";
  return "";
}

function normalizePitfallAvoidPrefix(delta: PlaybookDelta): PlaybookDelta {
  if (delta.type !== "add") return delta;
  const normalizedCategory = normalizeCategory(delta.bullet.category);
  if (normalizedCategory !== "pitfalls") return delta;
  const cleanedContent = normalizePitfallBulletContent(delta.bullet.category, delta.bullet.content);
  if (cleanedContent === delta.bullet.content) return delta;
  return { ...delta, bullet: { ...delta.bullet, content: cleanedContent } };
}

function normalizePitfallBulletContent(category: string | undefined, content: string): string {
  if (normalizeCategory(category) !== "pitfalls") return content;
  return content.replace(/^\s*AVOID:\s*/i, "").trim();
}

function normalizeCategory(category: string | undefined): string | null {
  if (!category) return null;
  const normalized = category.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return normalized.length > 0 ? normalized : null;
}

function getDeltaCategory(
  delta: PlaybookDelta,
  existingById: Map<string, PlaybookBullet>
): string | null {
  if (delta.type === "add") return normalizeCategory(delta.bullet.category);
  if (delta.type === "replace") {
    const existing = existingById.get(delta.bulletId);
    return normalizeCategory(existing?.category);
  }
  return null;
}

function isContentDelta(delta: PlaybookDelta): delta is Extract<PlaybookDelta, { type: "add" | "replace" }> {
  return delta.type === "add" || delta.type === "replace";
}

function getDeltaText(delta: Extract<PlaybookDelta, { type: "add" | "replace" }>): string {
  if (delta.type === "add") return delta.bullet.content;
  return delta.newContent;
}

function getSessionId(delta: PlaybookDelta): string | undefined {
  if (delta.type === "add") return delta.sourceSession;
  if (delta.type === "helpful" || delta.type === "harmful") return delta.sourceSession;
  return undefined;
}

function tokenize(text: string): Set<string> {
  const cleaned = text.toLowerCase().replace(/`/g, " ").replace(/[^a-z0-9\s]/g, " ");
  const tokens = cleaned.split(/\s+/u).filter((token) => token.length >= 3).filter((token) => !STOPWORDS.has(token));
  return new Set(tokens);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersectionSize = 0;
  for (const token of a) {
    if (b.has(token)) intersectionSize += 1;
  }
  const unionSize = a.size + b.size - intersectionSize;
  if (unionSize <= 0) return 0;
  return intersectionSize / unionSize;
}

class UnionFind {
  private parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, index) => index);
  }

  find(x: number): number {
    if (this.parent[x] === x) return x;
    this.parent[x] = this.find(this.parent[x]);
    return this.parent[x];
  }

  union(a: number, b: number): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA === rootB) return;
    if (rootA < rootB) { this.parent[rootB] = rootA; return; }
    this.parent[rootA] = rootB;
  }
}
