import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { atomicWrite, expandPath, fileExists, now } from "./utils.js";

const NonNegativeIntSchema = z.number().int().nonnegative();

export const HistoryCursorSchema = z.object({
  path: z.string(),
  offset: NonNegativeIntSchema,
  inode: NonNegativeIntSchema.optional(),
  size: NonNegativeIntSchema.optional(),
  mtimeMs: z.number().nonnegative().optional(),
  partial: z.boolean().optional(),
  lastScannedAt: z.string().optional(),
});
export type HistoryCursor = z.infer<typeof HistoryCursorSchema>;

export const QueuedSessionStatusSchema = z.enum(["queued", "processing"]);
export type QueuedSessionStatus = z.infer<typeof QueuedSessionStatusSchema>;

export const QueuedSessionSchema = z.object({
  key: z.string(),
  project: z.string(),
  sessionId: z.string(),
  timestamp: z.string(),
  display: z.string().optional(),
  messageCount: NonNegativeIntSchema.optional(),
  status: QueuedSessionStatusSchema.default("queued"),
  attempts: NonNegativeIntSchema.default(0),
  addedAt: z.string(),
  lastAttemptAt: z.string().optional(),
  lastError: z.string().optional(),
  runId: z.string().optional(),
});
export type QueuedSession = z.infer<typeof QueuedSessionSchema>;

export const ProjectStatsSchema = z.object({
  processed: NonNegativeIntSchema.default(0),
  failed: NonNegativeIntSchema.default(0),
  skipped: NonNegativeIntSchema.default(0),
}).default({
  processed: 0,
  failed: 0,
  skipped: 0,
});
export type ProjectStats = z.infer<typeof ProjectStatsSchema>;

export const ProjectStateSchema = z.object({
  projectId: z.string(),
  lastRunAt: z.string().optional(),
  queue: z.array(QueuedSessionSchema).default([]),
  stats: ProjectStatsSchema,
});
export type ProjectState = z.infer<typeof ProjectStateSchema>;

export const ImproveStateSchema = z.object({
  schema_version: z.literal(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  historyCursor: HistoryCursorSchema,
  projects: z.record(ProjectStateSchema).default({}),
  pipelineVersion: z.string().optional(),
});
export type ImproveState = z.infer<typeof ImproveStateSchema>;

export function resolveStatePath(storeDir: string): string {
  return path.join(storeDir, "state.json");
}

export function createEmptyState(historyPath: string, offset: number): ImproveState {
  const timestamp = now();
  return ImproveStateSchema.parse({
    schema_version: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
    historyCursor: {
      path: expandPath(historyPath),
      offset,
    },
  });
}

export async function loadState(statePath: string): Promise<ImproveState | null> {
  const resolvedPath = expandPath(statePath);
  if (!(await fileExists(resolvedPath))) {
    return null;
  }

  try {
    const raw = await fs.readFile(resolvedPath, "utf-8");
    return ImproveStateSchema.parse(JSON.parse(raw));
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to load state from ${resolvedPath}: ${detail}`);
  }
}

export async function saveState(statePath: string, state: ImproveState): Promise<void> {
  const resolvedPath = expandPath(statePath);
  const nextState = ImproveStateSchema.parse({
    ...state,
    updatedAt: now(),
  });

  const serializedState = JSON.stringify(nextState, null, 2);
  await atomicWrite(resolvedPath, serializedState);
}
