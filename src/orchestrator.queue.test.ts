import { describe, expect, it } from "vitest";

import { getOrCreateProjectState, sessionKey } from "./orchestrator.js";
import { createEmptyState } from "./state.js";

describe("sessionKey", () => {
  it("test_sessionKey_normalizes_jsonl_suffix", () => {
    expect(sessionKey("project-a", "abc123.jsonl")).toBe("project-a::abc123");
    expect(sessionKey("project-a", "abc123")).toBe("project-a::abc123");
  });
});

describe("getOrCreateProjectState", () => {
  it("test_getOrCreateProjectState_creates_and_reuses_project_state", () => {
    const state = createEmptyState("~/.claude/history.jsonl", 0);

    const first = getOrCreateProjectState(state, "project-a");
    expect(first.projectId).toBe("project-a");
    expect(first.queue).toEqual([]);
    expect(first.stats).toEqual({
      processed: 0,
      failed: 0,
      skipped: 0,
    });

    const second = getOrCreateProjectState(state, "project-a");
    expect(second).toBe(first);
  });
});
