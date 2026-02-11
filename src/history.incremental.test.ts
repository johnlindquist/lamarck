import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  readHistoryEntriesIncremental,
  type ClaudeHistoryEntry,
  type HistoryScanCursor,
} from "./history.js";

function createTempHistoryPath(): { dir: string; filePath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "history-incremental-"));
  return {
    dir,
    filePath: path.join(dir, "history.jsonl"),
  };
}

function cleanupTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function createLine(sessionId: string, display: string): string {
  return JSON.stringify({
    display,
    timestamp: 1_700_000_000_000,
    project: "project-a",
    sessionId,
  });
}

function getSessionIds(entries: ClaudeHistoryEntry[]): string[] {
  return entries.map((entry) => entry.sessionId);
}

describe("readHistoryEntriesIncremental", () => {
  it("returns empty cursor when history file does not exist", async () => {
    const { dir, filePath } = createTempHistoryPath();

    try {
      const result = await readHistoryEntriesIncremental(filePath);

      expect(result.entries).toEqual([]);
      expect(result.reset).toBe(true);
      expect(result.cursor.path).toBe(path.resolve(filePath));
      expect(result.cursor.offset).toBe(0);
      expect(result.cursor.partial).toBeUndefined();
    } finally {
      cleanupTempDir(dir);
    }
  });

  it("returns empty entries when file size matches cursor offset", async () => {
    const { dir, filePath } = createTempHistoryPath();
    fs.writeFileSync(filePath, `${createLine("session-1", "one line")}\n`, "utf8");

    try {
      const initial = await readHistoryEntriesIncremental(filePath);
      const withPartial: HistoryScanCursor = {
        ...initial.cursor,
        partial: '{"display":"incomplete"',
      };

      const next = await readHistoryEntriesIncremental(filePath, withPartial);

      expect(next.entries).toEqual([]);
      expect(next.reset).toBe(false);
      expect(next.cursor.offset).toBe(initial.cursor.offset);
      expect(next.cursor.partial).toBe(withPartial.partial);
      expect(next.cursor.size).toBe(initial.cursor.size);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it("parses only complete lines and carries partial line across scans", async () => {
    const { dir, filePath } = createTempHistoryPath();
    const firstLine = createLine("session-1", "first line");
    const secondLine = createLine("session-2", "second line");
    const splitAt = Math.floor(secondLine.length / 2);
    const secondLinePrefix = secondLine.slice(0, splitAt);
    const secondLineSuffix = secondLine.slice(splitAt);

    fs.writeFileSync(filePath, `${firstLine}\n${secondLinePrefix}`, "utf8");

    try {
      const firstScan = await readHistoryEntriesIncremental(filePath);
      expect(getSessionIds(firstScan.entries)).toEqual(["session-1"]);
      expect(firstScan.cursor.partial).toBe(secondLinePrefix);

      fs.appendFileSync(filePath, `${secondLineSuffix}\n${createLine("session-3", "third line")}\n`, "utf8");

      const secondScan = await readHistoryEntriesIncremental(filePath, firstScan.cursor);
      expect(secondScan.reset).toBe(false);
      expect(getSessionIds(secondScan.entries)).toEqual(["session-2", "session-3"]);
      expect(secondScan.cursor.partial).toBeUndefined();
    } finally {
      cleanupTempDir(dir);
    }
  });

  it("resets scan when cursor inode does not match current file inode", async () => {
    const { dir, filePath } = createTempHistoryPath();
    fs.writeFileSync(
      filePath,
      `${createLine("session-1", "first line")}\n${createLine("session-2", "second line")}\n`,
      "utf8"
    );

    try {
      const initial = await readHistoryEntriesIncremental(filePath);
      const forcedMismatchCursor: HistoryScanCursor = {
        ...initial.cursor,
        offset: initial.cursor.offset,
        inode: -1,
        partial: '{"display":"stale"',
      };

      const rescan = await readHistoryEntriesIncremental(filePath, forcedMismatchCursor);

      expect(rescan.reset).toBe(true);
      expect(getSessionIds(rescan.entries)).toEqual(["session-1", "session-2"]);
      expect(rescan.cursor.partial).toBeUndefined();
      expect(rescan.cursor.offset).toBe(initial.cursor.offset);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it("resets scan when file size is smaller than cursor offset", async () => {
    const { dir, filePath } = createTempHistoryPath();
    const originalContents = `${createLine("session-1", "first line")}\n${createLine("session-2", "second line")}\n`;
    fs.writeFileSync(filePath, originalContents, "utf8");

    try {
      const initial = await readHistoryEntriesIncremental(filePath);
      fs.writeFileSync(filePath, `${createLine("session-3", "after truncate")}\n`, "utf8");

      const afterTruncate = await readHistoryEntriesIncremental(filePath, initial.cursor);

      expect(afterTruncate.reset).toBe(true);
      expect(getSessionIds(afterTruncate.entries)).toEqual(["session-3"]);
      expect(afterTruncate.cursor.offset).toBe(fs.statSync(filePath).size);
    } finally {
      cleanupTempDir(dir);
    }
  });
});
