import { describe, expect, it, vi } from "vitest";

import type { ImproveResult } from "./orchestrator.js";
import { loadConfig } from "./config.js";
import { createProgram, runCli } from "./cli.js";

function createImproveResult(overrides: Partial<ImproveResult> = {}): ImproveResult {
  return {
    dryRun: false,
    storeDir: "/tmp/store",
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
    ...overrides,
  };
}

describe("cli", () => {
  it("test_runCli_invokes_claudeImprove_with_defaults_when_zero_args", async () => {
    const claudeImproveFn = vi.fn(async () => createImproveResult());
    const loadConfigFn = vi.fn((overrides?: Parameters<typeof loadConfig>[0]) => loadConfig(overrides));
    const stdout = vi.fn();
    const stderr = vi.fn();

    await runCli([], { claudeImproveFn, loadConfigFn, stdout, stderr });

    expect(claudeImproveFn).toHaveBeenCalledTimes(1);
    expect(claudeImproveFn).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: process.cwd(),
        sessionId: undefined,
        days: 7,
        maxSessions: 25,
        dryRun: false,
      })
    );
    expect(loadConfigFn).toHaveBeenCalledWith({
      verbose: false,
      storeDir: undefined,
    });
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(stderr).not.toHaveBeenCalled();
  });

  it("test_runCli_passes_session_id_when_option_is_provided", async () => {
    const claudeImproveFn = vi.fn(async () => createImproveResult());
    const loadConfigFn = vi.fn((overrides?: Parameters<typeof loadConfig>[0]) => loadConfig(overrides));

    await runCli(["--session-id", "session-123"], {
      claudeImproveFn,
      loadConfigFn,
      stdout: vi.fn(),
      stderr: vi.fn(),
    });

    expect(claudeImproveFn).toHaveBeenCalledTimes(1);
    expect(claudeImproveFn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-123",
      })
    );
  });

  it("test_createProgram_marks_days_and_max_sessions_as_advanced", () => {
    const program = createProgram({
      claudeImproveFn: vi.fn(async () => createImproveResult()),
      loadConfigFn: vi.fn((overrides?: Parameters<typeof loadConfig>[0]) => loadConfig(overrides)),
    });

    const daysOption = program.options.find((option) => option.long === "--days");
    const maxSessionsOption = program.options.find((option) => option.long === "--max-sessions");
    const sessionIdOption = program.options.find((option) => option.long === "--session-id");

    expect(daysOption?.description).toContain("(advanced)");
    expect(maxSessionsOption?.description).toContain("(advanced)");
    expect(sessionIdOption?.description).toBe("Process a specific session (hook mode)");
  });
});
