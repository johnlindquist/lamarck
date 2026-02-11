import type {
  Playbook,
  PlaybookDelta,
  CurationResult,
  PlaybookBullet,
  InversionReport,
  DecisionLogEntry,
} from "./types.js";
import type { ImproveConfig } from "./config.js";
import { findBullet, addBullet, deprecateBullet } from "./playbook.js";
import {
  hashContent,
  jaccardSimilaritySets,
  generateBulletId,
  now,
  log,
  tokenize,
} from "./utils.js";
import { checkForPromotion, checkForDemotion, getDecayedCounts } from "./scoring.js";

// --- Helper: Optimized similarity search ---

function findSimilarBulletFromMeta(
  newTokens: Set<string>,
  metaList: ConflictMeta[],
  threshold: number
): PlaybookBullet | undefined {
  let bestDeprecated: PlaybookBullet | undefined;

  for (const meta of metaList) {
    const b = meta.bullet;
    const isDeprecated =
      Boolean(b.deprecated) || b.maturity === "deprecated" || b.state === "retired";

    const sizeA = newTokens.size;
    const sizeB = meta.tokens.size;
    if (sizeA === 0 && sizeB === 0) return b;
    if (sizeA === 0 || sizeB === 0) continue;

    const maxPossible = Math.min(sizeA, sizeB) / Math.max(sizeA, sizeB);
    if (maxPossible < threshold) continue;

    const sim = jaccardSimilaritySets(newTokens, meta.tokens);
    if (sim >= threshold) {
      if (!isDeprecated) return b;
      if (!bestDeprecated) bestDeprecated = b;
    }
  }

  return bestDeprecated;
}

// --- Helper: Conflict Detection ---

const NEGATIVE_MARKERS = [
  "never", "dont", "don't", "avoid", "forbid", "forbidden", "disable", "prevent", "stop", "skip",
];
const POSITIVE_MARKERS = ["always", "must", "required", "ensure", "use", "enable"];
const EXCEPTION_MARKERS = ["unless", "except", "only if", "only when", "except when"];

function hasMarker(text: string, markers: string[]): boolean {
  const lower = text.toLowerCase();
  return markers.some((m) => new RegExp(`\\b${m}\\b`, "i").test(lower));
}

interface ConflictMeta {
  bullet: PlaybookBullet;
  tokens: Set<string>;
  neg: boolean;
  pos: boolean;
  exc: boolean;
}

function computeConflictMeta(bullet: PlaybookBullet): ConflictMeta {
  return {
    bullet,
    tokens: new Set(tokenize(bullet.content)),
    neg: hasMarker(bullet.content, NEGATIVE_MARKERS),
    pos: hasMarker(bullet.content, POSITIVE_MARKERS),
    exc: hasMarker(bullet.content, EXCEPTION_MARKERS),
  };
}

export function detectConflicts(
  newContent: string,
  existingBullets: PlaybookBullet[]
): { id: string; content: string; reason: string }[] {
  const meta = existingBullets.map(computeConflictMeta);
  return detectConflictsWithMeta(newContent, meta);
}

function detectConflictsWithMeta(
  newContent: string,
  existingMeta: ConflictMeta[]
): { id: string; content: string; reason: string }[] {
  const conflicts: { id: string; content: string; reason: string }[] = [];

  const newTokens = tokenize(newContent);
  const newTokenSet = new Set(newTokens);

  const newNeg = hasMarker(newContent, NEGATIVE_MARKERS);
  const newPos = hasMarker(newContent, POSITIVE_MARKERS);
  const newExc = hasMarker(newContent, EXCEPTION_MARKERS);

  const hasNewMarkers = newNeg || newPos || newExc;

  for (const m of existingMeta) {
    if (m.bullet.deprecated || m.bullet.maturity === "deprecated" || m.bullet.state === "retired")
      continue;

    if (newTokens.length === 0 || m.tokens.size === 0) continue;

    const maxSize = Math.max(newTokenSet.size, m.tokens.size);
    const minSize = Math.min(newTokenSet.size, m.tokens.size);
    const hasDirectiveMarkers = hasNewMarkers || m.neg || m.pos || m.exc;
    const minOverlap = hasDirectiveMarkers ? 0.1 : 0.2;

    if (minSize / maxSize < minOverlap) continue;

    const intersectionSize = [...newTokenSet].filter((x) => m.tokens.has(x)).length;
    const unionSize = new Set([...newTokenSet, ...m.tokens]).size;
    const overlap = intersectionSize / unionSize;

    if (overlap < minOverlap) continue;

    if (overlap >= minOverlap && newNeg !== m.neg) {
      conflicts.push({
        id: m.bullet.id,
        content: m.bullet.content,
        reason:
          "Possible negation conflict (one says do, the other says avoid) with high term overlap",
      });
      continue;
    }

    if (overlap >= minOverlap && ((newPos && m.neg) || (m.pos && newNeg))) {
      conflicts.push({
        id: m.bullet.id,
        content: m.bullet.content,
        reason: "Opposite directives (must vs avoid) on similar subject matter",
      });
      continue;
    }

    if (overlap >= minOverlap && ((newPos && m.exc) || (m.pos && newExc))) {
      conflicts.push({
        id: m.bullet.id,
        content: m.bullet.content,
        reason: "Potential scope conflict (always vs exception) on overlapping topic",
      });
      continue;
    }
  }

  return conflicts;
}

// --- Helper: Decision Logging ---

function logDecision(
  decisionLog: DecisionLogEntry[],
  phase: DecisionLogEntry["phase"],
  action: DecisionLogEntry["action"],
  reason: string,
  options?: { bulletId?: string; content?: string; details?: Record<string, unknown> }
): void {
  decisionLog.push({
    timestamp: now(),
    phase,
    action,
    reason,
    bulletId: options?.bulletId,
    content: options?.content,
    details: options?.details,
  });
}

// --- Helper: Anti-Pattern Inversion ---

function invertToAntiPattern(bullet: PlaybookBullet, config: ImproveConfig): PlaybookBullet {
  const reason = `Marked harmful ${bullet.harmfulCount} times`;
  const cleaned = bullet.content
    .replace(/^(always |prefer |use |try |consider |ensure )/i, "")
    .trim();
  const invertedContent = `AVOID: ${cleaned}. ${reason}`;

  return {
    id: generateBulletId(),
    content: invertedContent,
    category: bullet.category,
    kind: "anti_pattern",
    type: "anti-pattern",
    isNegative: true,
    scope: bullet.scope,
    workspace: bullet.workspace,
    source: "learned",
    state: "active",
    maturity: "candidate",
    createdAt: now(),
    updatedAt: now(),
    sourceSessions: [...(bullet.sourceSessions || [])],
    sourceAgents: [...(bullet.sourceAgents || [])],
    tags: [...(bullet.tags || []), "inverted", "anti-pattern"],
    feedbackEvents: [],
    helpfulCount: 0,
    harmfulCount: 0,
    deprecated: false,
    pinned: false,
    confidenceDecayHalfLifeDays: config.decayHalfLifeDays,
  };
}

// --- Main Curator ---

export function curatePlaybook(
  targetPlaybook: Playbook,
  deltas: PlaybookDelta[],
  config: ImproveConfig
): CurationResult {
  const bulletContentMap = new Map<string, PlaybookBullet>();
  for (const b of targetPlaybook.bullets) {
    bulletContentMap.set(hashContent(b.content), b);
  }

  const conflictMeta = targetPlaybook.bullets.map(computeConflictMeta);
  const decisionLog: DecisionLogEntry[] = [];

  const result: CurationResult = {
    playbook: targetPlaybook,
    applied: 0,
    skipped: 0,
    conflicts: [],
    promotions: [],
    inversions: [],
    pruned: 0,
    decisionLog,
  };

  for (const delta of deltas) {
    let applied = false;

    switch (delta.type) {
      case "add": {
        if (!delta.bullet?.content || !delta.bullet?.category) {
          logDecision(decisionLog, "add", "rejected", "Missing required content or category", {
            content: delta.bullet?.content?.slice(0, 100),
          });
          break;
        }

        const content = delta.bullet.content;
        const hash = hashContent(content);

        const newTokens = tokenize(content);
        const newTokenSet = new Set(newTokens);

        const conflicts = detectConflictsWithMeta(content, conflictMeta);

        for (const c of conflicts) {
          result.conflicts.push({
            newBulletContent: content,
            conflictingBulletId: c.id,
            conflictingContent: c.content,
            reason: c.reason,
          });
          logDecision(decisionLog, "conflict", "skipped", c.reason, {
            content: content.slice(0, 100),
            bulletId: c.id,
            details: { conflictingContent: c.content.slice(0, 100) },
          });
        }

        // 1. Exact duplicate check
        const exactMatch = bulletContentMap.get(hash);

        if (exactMatch) {
          const isDeprecated =
            Boolean(exactMatch.deprecated) ||
            exactMatch.maturity === "deprecated" ||
            exactMatch.state === "retired";

          if (isDeprecated) {
            logDecision(decisionLog, "dedup", "skipped", "Exact duplicate exists but is deprecated", {
              content: content.slice(0, 100),
              bulletId: exactMatch.id,
            });
            break;
          }

          const targetBullet = findBullet(targetPlaybook, exactMatch.id);

          if (targetBullet) {
            const alreadyReinforcedForSession = targetBullet.feedbackEvents.some(
              (event) => event.sessionPath === delta.sourceSession
            );

            if (alreadyReinforcedForSession) {
              logDecision(
                decisionLog,
                "dedup",
                "skipped",
                "Exact duplicate reinforcement already recorded for this session",
                {
                  bulletId: targetBullet.id,
                  content: content.slice(0, 100),
                  details: { sourceSession: delta.sourceSession },
                }
              );
              break;
            }

            targetBullet.feedbackEvents.push({
              type: "helpful",
              timestamp: now(),
              sessionPath: delta.sourceSession,
              context: "Reinforced by exact duplicate insight",
            });
            targetBullet.helpfulCount++;
            targetBullet.updatedAt = now();
            applied = true;
            logDecision(decisionLog, "dedup", "modified", "Reinforced existing exact duplicate", {
              bulletId: targetBullet.id,
              content: content.slice(0, 100),
            });
          } else {
            logDecision(
              decisionLog,
              "dedup",
              "skipped",
              "Exact duplicate exists in other playbook layer",
              {
                content: content.slice(0, 100),
                bulletId: exactMatch.id,
              }
            );
          }
          break;
        }

        // 2. Semantic duplicate check
        const similar = findSimilarBulletFromMeta(
          newTokenSet,
          conflictMeta,
          config.dedupSimilarityThreshold
        );

        if (similar) {
          const similarIsDeprecated =
            Boolean(similar.deprecated) ||
            similar.maturity === "deprecated" ||
            similar.state === "retired";

          if (similarIsDeprecated) {
            logDecision(
              decisionLog,
              "dedup",
              "skipped",
              "Similar bullet exists but is deprecated; skipping to avoid resurrecting blocked content",
              {
                content: content.slice(0, 100),
                bulletId: similar.id,
                details: { similarTo: similar.content.slice(0, 100) },
              }
            );
            break;
          }

          const targetSimilar = findBullet(targetPlaybook, similar.id);
          if (targetSimilar) {
            const targetIsDeprecated =
              Boolean(targetSimilar.deprecated) ||
              targetSimilar.maturity === "deprecated" ||
              targetSimilar.state === "retired";

            if (targetIsDeprecated) {
              logDecision(
                decisionLog,
                "dedup",
                "skipped",
                "Similar bullet exists but is deprecated in target; not reinforcing",
                {
                  bulletId: targetSimilar.id,
                  content: content.slice(0, 100),
                  details: { similarTo: similar.content.slice(0, 100) },
                }
              );
              break;
            }

            const alreadyReinforcedForSession = targetSimilar.feedbackEvents.some(
              (event) => event.sessionPath === delta.sourceSession
            );

            if (alreadyReinforcedForSession) {
              logDecision(
                decisionLog,
                "dedup",
                "skipped",
                "Similar duplicate reinforcement already recorded for this session",
                {
                  bulletId: targetSimilar.id,
                  content: content.slice(0, 100),
                  details: {
                    sourceSession: delta.sourceSession,
                    similarTo: similar.content.slice(0, 100),
                  },
                }
              );
              break;
            }

            targetSimilar.feedbackEvents.push({
              type: "helpful",
              timestamp: now(),
              sessionPath: delta.sourceSession,
              context: "Reinforced by similar insight",
            });
            targetSimilar.helpfulCount++;
            targetSimilar.updatedAt = now();
            applied = true;
            logDecision(decisionLog, "dedup", "modified", "Reinforced existing similar bullet", {
              bulletId: targetSimilar.id,
              content: content.slice(0, 100),
              details: {
                similarTo: similar.content.slice(0, 100),
                similarity: config.dedupSimilarityThreshold,
              },
            });
          } else {
            logDecision(
              decisionLog,
              "dedup",
              "skipped",
              "Similar bullet exists in repo playbook (or just added)",
              {
                content: content.slice(0, 100),
                details: { similarTo: similar.content.slice(0, 100) },
              }
            );
          }
          break;
        }

        // 3. Add new
        const newBullet = addBullet(
          targetPlaybook,
          {
            id: delta.bullet.id,
            content,
            category: delta.bullet.category,
            tags: delta.bullet.tags,
            kind: delta.bullet.kind,
            type: delta.bullet.type,
            isNegative: delta.bullet.isNegative,
            scope: delta.bullet.scope,
            workspace: delta.bullet.workspace,
            searchPointer: delta.bullet.searchPointer,
          },
          delta.sourceSession,
          config.decayHalfLifeDays
        );

        if (typeof delta.reason === "string" && delta.reason.trim()) {
          newBullet.reasoning = delta.reason.trim();
        }

        bulletContentMap.set(hash, newBullet);

        const newMeta: ConflictMeta = {
          bullet: newBullet,
          tokens: newTokenSet,
          neg: hasMarker(content, NEGATIVE_MARKERS),
          pos: hasMarker(content, POSITIVE_MARKERS),
          exc: hasMarker(content, EXCEPTION_MARKERS),
        };
        conflictMeta.push(newMeta);

        applied = true;
        logDecision(decisionLog, "add", "accepted", "New bullet added to playbook", {
          bulletId: newBullet.id,
          content: content.slice(0, 100),
          details: { category: delta.bullet.category, tags: delta.bullet.tags },
        });
        break;
      }

      case "helpful": {
        const bullet = findBullet(targetPlaybook, delta.bulletId);
        if (!bullet) {
          logDecision(decisionLog, "feedback", "rejected", "Bullet not found for helpful feedback", {
            bulletId: delta.bulletId,
          });
          break;
        }

        const alreadyRecorded = bullet.feedbackEvents.some(
          (e) =>
            e.type === "helpful" &&
            e.sessionPath &&
            delta.sourceSession &&
            e.sessionPath === delta.sourceSession
        );

        if (alreadyRecorded) {
          logDecision(
            decisionLog,
            "feedback",
            "skipped",
            "Helpful feedback already recorded for this session",
            { bulletId: delta.bulletId }
          );
          break;
        }

        bullet.feedbackEvents.push({
          type: "helpful",
          timestamp: now(),
          sessionPath: delta.sourceSession,
          context: delta.context,
        });
        bullet.helpfulCount++;
        bullet.lastValidatedAt = now();
        bullet.updatedAt = now();
        applied = true;
        logDecision(decisionLog, "feedback", "accepted", "Helpful feedback recorded", {
          bulletId: delta.bulletId,
          content: bullet.content.slice(0, 100),
          details: { helpfulCount: bullet.helpfulCount, context: delta.context },
        });
        break;
      }

      case "harmful": {
        const bullet = findBullet(targetPlaybook, delta.bulletId);
        if (!bullet) {
          logDecision(decisionLog, "feedback", "rejected", "Bullet not found for harmful feedback", {
            bulletId: delta.bulletId,
          });
          break;
        }

        const alreadyRecorded = bullet.feedbackEvents.some(
          (e) =>
            e.type === "harmful" &&
            e.sessionPath &&
            delta.sourceSession &&
            e.sessionPath === delta.sourceSession
        );

        if (alreadyRecorded) {
          logDecision(
            decisionLog,
            "feedback",
            "skipped",
            "Harmful feedback already recorded for this session",
            { bulletId: delta.bulletId }
          );
          break;
        }

        bullet.feedbackEvents.push({
          type: "harmful",
          timestamp: now(),
          sessionPath: delta.sourceSession,
          reason: delta.reason,
          context: delta.context,
        });
        bullet.harmfulCount++;
        bullet.updatedAt = now();
        applied = true;
        logDecision(decisionLog, "feedback", "accepted", "Harmful feedback recorded", {
          bulletId: delta.bulletId,
          content: bullet.content.slice(0, 100),
          details: { harmfulCount: bullet.harmfulCount, reason: delta.reason },
        });
        break;
      }

      case "replace": {
        const bullet = findBullet(targetPlaybook, delta.bulletId);
        if (!bullet) {
          logDecision(decisionLog, "add", "rejected", "Bullet not found for replacement", {
            bulletId: delta.bulletId,
          });
          break;
        }
        const oldContent = bullet.content;
        bullet.content = delta.newContent;
        bullet.updatedAt = now();
        applied = true;
        logDecision(decisionLog, "add", "modified", "Bullet content replaced", {
          bulletId: delta.bulletId,
          content: delta.newContent.slice(0, 100),
          details: { previousContent: oldContent.slice(0, 100) },
        });
        break;
      }

      case "deprecate": {
        if (deprecateBullet(targetPlaybook, delta.bulletId, delta.reason, delta.replacedBy)) {
          applied = true;
          logDecision(decisionLog, "demotion", "accepted", "Bullet deprecated", {
            bulletId: delta.bulletId,
            details: { reason: delta.reason, replacedBy: delta.replacedBy },
          });
        } else {
          logDecision(decisionLog, "demotion", "rejected", "Failed to deprecate bullet", {
            bulletId: delta.bulletId,
          });
        }
        break;
      }

      case "merge": {
        const bulletsToMerge = delta.bulletIds
          .map((id) => findBullet(targetPlaybook, id))
          .filter((b): b is PlaybookBullet => b !== undefined);

        if (bulletsToMerge.length !== delta.bulletIds.length || bulletsToMerge.length < 2) {
          logDecision(
            decisionLog,
            "add",
            "rejected",
            "Cannot merge: missing bullets or insufficient count",
            { details: { requested: delta.bulletIds.length, found: bulletsToMerge.length } }
          );
          break;
        }

        const merged = addBullet(
          targetPlaybook,
          {
            content: delta.mergedContent,
            category: bulletsToMerge[0].category,
            tags: [...new Set(bulletsToMerge.flatMap((b) => b.tags))],
          },
          "merged",
          config.decayHalfLifeDays
        );

        bulletsToMerge.forEach((b) => {
          deprecateBullet(targetPlaybook, b.id, `Merged into ${merged.id}`, merged.id);
        });

        applied = true;
        logDecision(decisionLog, "add", "accepted", "Bullets merged into new combined bullet", {
          bulletId: merged.id,
          content: delta.mergedContent.slice(0, 100),
          details: { mergedFrom: delta.bulletIds },
        });
        break;
      }
    }

    if (applied) result.applied++;
    else result.skipped++;
  }

  // --- Post-Processing ---

  // 1. Anti-Pattern Inversion (before auto-deprecation)
  const inversions: InversionReport[] = [];
  const invertedBulletIds = new Set<string>();

  for (const bullet of [...targetPlaybook.bullets]) {
    if (bullet.deprecated || bullet.pinned || bullet.kind === "anti_pattern") continue;

    const { decayedHarmful, decayedHelpful } = getDecayedCounts(bullet, config);
    const pruneThreshold = config.pruneHarmfulThreshold;
    const epsilon = 0.01;

    if (decayedHarmful >= pruneThreshold - epsilon && decayedHarmful > decayedHelpful * 2) {
      if (bullet.isNegative) {
        deprecateBullet(
          targetPlaybook,
          bullet.id,
          "Negative rule marked harmful (likely incorrect restriction)"
        );
        result.pruned++;
        logDecision(
          decisionLog,
          "inversion",
          "rejected",
          "Negative rule deprecated (not inverted) due to harmful feedback",
          {
            bulletId: bullet.id,
            content: bullet.content.slice(0, 100),
            details: { decayedHarmful, decayedHelpful },
          }
        );
      } else {
        const antiPattern = invertToAntiPattern(bullet, config);
        targetPlaybook.bullets.push(antiPattern);

        deprecateBullet(
          targetPlaybook,
          bullet.id,
          `Inverted to anti-pattern: ${antiPattern.id}`,
          antiPattern.id
        );
        invertedBulletIds.add(bullet.id);

        inversions.push({
          originalId: bullet.id,
          originalContent: bullet.content,
          antiPatternId: antiPattern.id,
          antiPatternContent: antiPattern.content,
          bulletId: bullet.id,
          reason: `Marked as blocked/anti-pattern`,
        });

        logDecision(
          decisionLog,
          "inversion",
          "accepted",
          "Positive rule inverted to anti-pattern due to harmful feedback",
          {
            bulletId: bullet.id,
            content: bullet.content.slice(0, 100),
            details: { antiPatternId: antiPattern.id, decayedHarmful, decayedHelpful },
          }
        );
      }
    }
  }
  result.inversions = inversions;

  // 2. Promotions & Demotions
  for (const bullet of [...targetPlaybook.bullets]) {
    if (bullet.deprecated || invertedBulletIds.has(bullet.id)) continue;

    const oldMaturity = bullet.maturity;
    const promoted = checkForPromotion(bullet, config);

    if (promoted !== oldMaturity) {
      bullet.maturity = promoted;
      result.promotions.push({
        bulletId: bullet.id,
        from: oldMaturity,
        to: promoted,
        reason: `Auto-promoted based on feedback`,
      });

      logDecision(
        decisionLog,
        "promotion",
        "accepted",
        `Maturity promoted from ${oldMaturity} to ${promoted}`,
        {
          bulletId: bullet.id,
          content: bullet.content.slice(0, 100),
          details: { from: oldMaturity, to: promoted },
        }
      );
    }

    const demotionCheck = checkForDemotion(bullet, config);
    if (demotionCheck === "auto-deprecate") {
      deprecateBullet(targetPlaybook, bullet.id, "Auto-deprecated due to negative score");
      result.pruned++;
      logDecision(
        decisionLog,
        "demotion",
        "accepted",
        "Bullet auto-deprecated due to negative effective score",
        {
          bulletId: bullet.id,
          content: bullet.content.slice(0, 100),
        }
      );
    } else if (demotionCheck !== bullet.maturity) {
      const prevMaturity = bullet.maturity;
      bullet.maturity = demotionCheck;
      logDecision(
        decisionLog,
        "demotion",
        "accepted",
        `Maturity demoted from ${prevMaturity} to ${demotionCheck}`,
        {
          bulletId: bullet.id,
          content: bullet.content.slice(0, 100),
          details: { from: prevMaturity, to: demotionCheck },
        }
      );
    }
  }

  return result;
}
