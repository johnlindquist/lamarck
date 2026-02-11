import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

// --- Path Utilities ---

export function expandPath(p: string): string {
  if (!p) return "";
  if (p === "~") return process.env.HOME || os.homedir();

  if (p.startsWith("~/")) {
    const home = process.env.HOME || os.homedir();
    return path.join(home, p.slice(2));
  }

  if (p.startsWith("~")) {
    const home = process.env.HOME || os.homedir();
    return path.join(home, p.slice(1));
  }

  return p;
}

export async function ensureDir(dir: string): Promise<void> {
  const expanded = expandPath(dir);
  try {
    await fs.access(expanded);
  } catch {
    await fs.mkdir(expanded, { recursive: true });
  }
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(expandPath(filePath));
    return true;
  } catch {
    return false;
  }
}

// --- Content & Hashing ---

export function hashContent(content: string): string {
  if (!content) return crypto.createHash("sha256").update("").digest("hex").substring(0, 16);

  const normalized = content.toLowerCase().replace(/\s+/g, " ").trim();
  return crypto.createHash("sha256").update(normalized).digest("hex").substring(0, 16);
}

export function tokenize(text: string): string[] {
  if (!text) return [];

  const pattern = /[a-z0-9]+(?:[._\-+]+[a-z0-9]+)*[+#]*|[a-z0-9]+[+#]*/g;
  const tokens = text.toLowerCase().match(pattern);

  return (tokens || []).filter((t) => t.length >= 2);
}

export function jaccardSimilarity(a: string, b: string): number {
  const tokensA = new Set(tokenize(a));
  const tokensB = new Set(tokenize(b));

  if (tokensA.size === 0 && tokensB.size === 0) return 1.0;
  if (tokensA.size === 0 || tokensB.size === 0) return 0.0;

  const intersection = new Set([...tokensA].filter((x) => tokensB.has(x)));
  const union = new Set([...tokensA, ...tokensB]);

  return intersection.size / union.size;
}

export function jaccardSimilaritySets(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1.0;
  if (a.size === 0 || b.size === 0) return 0.0;

  let intersectionSize = 0;
  if (a.size < b.size) {
    for (const token of a) {
      if (b.has(token)) intersectionSize++;
    }
  } else {
    for (const token of b) {
      if (a.has(token)) intersectionSize++;
    }
  }

  const unionSize = a.size + b.size - intersectionSize;
  return intersectionSize / unionSize;
}

// --- ID Generation ---

export function generateBulletId(): string {
  const timestamp36 = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  return `b-${timestamp36}-${random}`;
}

// --- Date/Time ---

export function now(): string {
  return new Date().toISOString();
}

// --- Truncation ---

export function truncateForContext(
  text: string,
  options: { maxChars?: number } = {}
): string {
  if (!text) return "";
  const maxChars = options.maxChars ?? 4000;
  if (text.length <= maxChars) return text;

  const marker = "\n\n[...truncated...]\n\n";
  const availableChars = maxChars - marker.length;
  if (availableChars <= 0) return text.slice(0, maxChars);

  const headBudget = Math.floor(availableChars * 0.6);
  const tailBudget = availableChars - headBudget;

  const headPart = text.slice(0, headBudget).trimEnd();
  const tailPart = text.slice(text.length - tailBudget).trimStart();

  return headPart + marker + tailPart;
}

// --- Logging ---

export function log(msg: string, verbose = false): void {
  if (verbose || process.env.CLAUDE_IMPROVE_VERBOSE === "true" || process.env.CLAUDE_IMPROVE_VERBOSE === "1") {
    console.error(`[claude-improve]`, msg);
  }
}

export function warn(msg: string): void {
  console.error(`[claude-improve] WARNING:`, msg);
}

// --- File I/O ---

export async function atomicWrite(filePath: string, content: string): Promise<void> {
  const expanded = expandPath(filePath);
  await ensureDir(path.dirname(expanded));

  const tempPath = `${expanded}.tmp.${crypto.randomBytes(8).toString("hex")}`;

  try {
    await fs.writeFile(tempPath, content, { encoding: "utf-8", mode: 0o600 });
    await fs.rename(tempPath, expanded);
  } catch (err: any) {
    try {
      await fs.unlink(tempPath);
    } catch {}
    throw new Error(`Failed to atomic write to ${expanded}: ${err?.message || String(err)}`);
  }
}

// --- Agent Extraction ---

export function extractAgentFromPath(sessionPath: string): string {
  const lower = sessionPath.toLowerCase();
  if (lower.includes(".claude")) return "claude";
  if (lower.includes(".cursor")) return "cursor";
  if (lower.includes(".codex")) return "codex";
  if (lower.includes(".aider")) return "aider";
  return "unknown";
}
