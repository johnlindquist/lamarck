import type {
  PlaybookBullet,
  FeedbackEvent,
  BulletMaturity,
} from "./types.js";
import type { ImproveConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Decay
// ---------------------------------------------------------------------------

export function calculateDecayedValue(
  event: FeedbackEvent,
  now: Date,
  halfLifeDays = 90
): number {
  const eventDate = new Date(event.timestamp);
  const ageMs = now.getTime() - eventDate.getTime();
  const ageDays = ageMs / (1000 * 60 * 60 * 24);

  if (!Number.isFinite(ageDays) || halfLifeDays <= 0) return 0;

  return Math.pow(0.5, Math.max(0, ageDays) / halfLifeDays);
}

export function getDecayedCounts(
  bullet: PlaybookBullet,
  config: ImproveConfig
): { decayedHelpful: number; decayedHarmful: number } {
  const now = new Date();
  const halfLifeDays = config.decayHalfLifeDays;
  let decayedHelpful = 0;
  let decayedHarmful = 0;

  const allHelpful = (bullet.feedbackEvents || []).filter((e) => e.type === "helpful");
  const allHarmful = (bullet.feedbackEvents || []).filter((e) => e.type === "harmful");

  for (const event of allHelpful) {
    const base = calculateDecayedValue(event, now, halfLifeDays);
    const weight =
      typeof event.decayedValue === "number" && Number.isFinite(event.decayedValue)
        ? Math.max(0, event.decayedValue)
        : 1;
    const val = base * weight;
    if (Number.isFinite(val)) decayedHelpful += val;
  }
  for (const event of allHarmful) {
    const base = calculateDecayedValue(event, now, halfLifeDays);
    const weight =
      typeof event.decayedValue === "number" && Number.isFinite(event.decayedValue)
        ? Math.max(0, event.decayedValue)
        : 1;
    const val = base * weight;
    if (Number.isFinite(val)) decayedHarmful += val;
  }

  return { decayedHelpful, decayedHarmful };
}

// ---------------------------------------------------------------------------
// Effective score
// ---------------------------------------------------------------------------

export function getEffectiveScore(
  bullet: PlaybookBullet,
  config: ImproveConfig
): number {
  const { decayedHelpful, decayedHarmful } = getDecayedCounts(bullet, config);

  const harmfulMultiplier = config.harmfulMultiplier;
  const rawScore = decayedHelpful - harmfulMultiplier * decayedHarmful;

  const maturityMultiplier: Record<BulletMaturity, number> = {
    candidate: 0.5,
    established: 1.0,
    proven: 1.5,
    deprecated: 0,
  };

  const multiplier = maturityMultiplier[bullet.maturity] ?? 1.0;
  return rawScore * multiplier;
}

// ---------------------------------------------------------------------------
// Maturity transitions
// ---------------------------------------------------------------------------

export function calculateMaturityState(
  bullet: PlaybookBullet,
  config: ImproveConfig
): BulletMaturity {
  if (bullet.maturity === "deprecated" || bullet.deprecated) return "deprecated";

  if (bullet.pinned) return bullet.maturity;

  const { decayedHelpful, decayedHarmful } = getDecayedCounts(bullet, config);

  const total = decayedHelpful + decayedHarmful;
  const epsilon = 0.01;
  const safeTotal = total > epsilon ? total : 0;

  const harmfulRatio = safeTotal > 0 ? decayedHarmful / safeTotal : 0;

  const { minFeedbackForActive, minHelpfulForProven, maxHarmfulRatioForProven } = config;

  if (harmfulRatio > 0.3 && safeTotal >= minFeedbackForActive - epsilon) return "deprecated";

  if (safeTotal < minFeedbackForActive - epsilon) return "candidate";

  if (decayedHelpful >= minHelpfulForProven - epsilon && harmfulRatio < maxHarmfulRatioForProven) return "proven";

  return "established";
}

export function checkForPromotion(
  bullet: PlaybookBullet,
  config: ImproveConfig
): BulletMaturity {
  const current = bullet.maturity;
  if (current === "proven" || current === "deprecated") return current;

  const newState = calculateMaturityState(bullet, config);

  const isPromotion =
    (current === "candidate" && (newState === "established" || newState === "proven")) ||
    (current === "established" && newState === "proven");

  return isPromotion ? newState : current;
}

export function checkForDemotion(
  bullet: PlaybookBullet,
  config: ImproveConfig
): BulletMaturity | "auto-deprecate" {
  if (bullet.pinned) return bullet.maturity;

  const score = getEffectiveScore(bullet, config);

  if (score < -config.pruneHarmfulThreshold) {
    return "auto-deprecate";
  }

  if (score < 0) {
    if (bullet.maturity === "proven") return "established";
    if (bullet.maturity === "established") return "candidate";
  }

  return bullet.maturity;
}

// ---------------------------------------------------------------------------
// Staleness
// ---------------------------------------------------------------------------

export function isStale(
  bullet: PlaybookBullet,
  staleDays = 90
): boolean {
  const events = bullet.feedbackEvents || [];

  if (events.length === 0) {
    return (
      Date.now() - new Date(bullet.createdAt).getTime() >
      staleDays * 86_400_000
    );
  }

  const lastTs = Math.max(
    ...events.map((e) => new Date(e.timestamp).getTime())
  );
  return Date.now() - lastTs > staleDays * 86_400_000;
}
