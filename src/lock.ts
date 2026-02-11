import fs from "node:fs/promises";
import path from "node:path";
import { expandPath, warn } from "./utils.js";

/** Maximum age in milliseconds for a lock directory before it's considered stale. */
const STALE_LOCK_THRESHOLD_MS = 30_000;

function looksLikeLockDirPath(lockPath: string): boolean {
  return lockPath.endsWith(".lock.d");
}

async function isLockStale(lockPath: string, thresholdMs: number): Promise<boolean> {
  try {
    const stat = await fs.stat(lockPath);
    const ageMs = Date.now() - stat.mtimeMs;
    return ageMs > thresholdMs;
  } catch {
    return false;
  }
}

async function tryRemoveStaleLock(lockPath: string, thresholdMs: number): Promise<boolean> {
  try {
    if (!(await isLockStale(lockPath, thresholdMs))) return false;
    if (!looksLikeLockDirPath(lockPath)) return false;

    await fs.rm(lockPath, { recursive: true, force: true });
    warn(`[lock] Removed stale lock: ${lockPath}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Simplified file lock mechanism using atomic mkdir.
 * Uses a `.lock.d` directory next to the target file.
 */
export async function withLock<T>(
  targetPath: string,
  operation: () => Promise<T>,
  options: { retries?: number; delay?: number; staleLockThresholdMs?: number } = {}
): Promise<T> {
  const maxRetries = options.retries ?? 20;
  const retryDelay = options.delay ?? 100;
  const staleThreshold = options.staleLockThresholdMs ?? STALE_LOCK_THRESHOLD_MS;
  const expandedTargetPath = typeof targetPath === "string" ? expandPath(targetPath) : "";
  if (!expandedTargetPath) {
    throw new Error("withLock targetPath must be a non-empty path");
  }

  const lockPath = `${expandedTargetPath}.lock.d`;

  for (let i = 0; i < maxRetries; i++) {
    try {
      await fs.mkdir(lockPath);
    } catch (err: any) {
      if (err?.code === "EEXIST") {
        if (await tryRemoveStaleLock(lockPath, staleThreshold)) {
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelay));
        continue;
      }
      if (err?.code === "ENOENT") {
        const dir = path.dirname(lockPath);
        await fs.mkdir(dir, { recursive: true });
        continue;
      }
      throw err;
    }

    try {
      return await operation();
    } finally {
      try {
        if (looksLikeLockDirPath(lockPath)) {
          await fs.rm(lockPath, { recursive: true, force: true });
        }
      } catch {
        // Best-effort cleanup
      }
    }
  }

  throw new Error(`Could not acquire lock for ${targetPath} after ${maxRetries} retries.`);
}
