import { describe, expect, it } from "vitest";

import type { PlaybookDelta } from "./types.js";
import { loadConfig } from "./config.js";
import { curatePlaybook } from "./curate.js";
import { addBullet, createEmptyPlaybook } from "./playbook.js";

describe("curatePlaybook add-delta idempotency", () => {
  it("test_add_does_not_increment_helpful_when_exact_duplicate_session_already_recorded", () => {
    const playbook = createEmptyPlaybook();
    const bullet = addBullet(
      playbook,
      {
        content: "Use rg for fast code search",
        category: "workflow",
      },
      "session-a"
    );
    bullet.feedbackEvents.push({
      type: "helpful",
      timestamp: "2026-01-01T00:00:00.000Z",
      sessionPath: "session-a",
      context: "seed",
    });
    bullet.helpfulCount = 1;

    const deltas: PlaybookDelta[] = [
      {
        type: "add",
        bullet: {
          content: "Use rg for fast code search",
          category: "workflow",
        },
        reason: "same idea",
        sourceSession: "session-a",
      },
    ];

    const result = curatePlaybook(playbook, deltas, loadConfig());

    expect(result.applied).toBe(0);
    expect(result.skipped).toBe(1);
    expect(bullet.helpfulCount).toBe(1);
    expect(bullet.feedbackEvents).toHaveLength(1);
  });

  it("test_add_does_not_increment_helpful_when_semantic_duplicate_session_already_recorded", () => {
    const playbook = createEmptyPlaybook();
    const bullet = addBullet(
      playbook,
      {
        content: "Use rg for fast code search",
        category: "workflow",
      },
      "session-a"
    );
    bullet.feedbackEvents.push({
      type: "helpful",
      timestamp: "2026-01-01T00:00:00.000Z",
      sessionPath: "session-a",
      context: "seed",
    });
    bullet.helpfulCount = 1;

    const deltas: PlaybookDelta[] = [
      {
        type: "add",
        bullet: {
          content: "Use ripgrep for fast code search",
          category: "workflow",
        },
        reason: "same idea",
        sourceSession: "session-a",
      },
    ];

    const result = curatePlaybook(
      playbook,
      deltas,
      loadConfig({
        dedupSimilarityThreshold: 0.7,
      })
    );

    expect(result.applied).toBe(0);
    expect(result.skipped).toBe(1);
    expect(bullet.helpfulCount).toBe(1);
    expect(bullet.feedbackEvents).toHaveLength(1);
  });
});
