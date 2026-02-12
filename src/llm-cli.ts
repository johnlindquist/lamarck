/**
 * LLMIO adapter that uses the local `claude` CLI binary (already authenticated)
 * instead of requiring a separate API key.
 *
 * Usage:
 *   import { createClaudeCLIIO } from "./llm-cli.js";
 *   const io = createClaudeCLIIO();
 *   await extractDiary(schema, content, metadata, config, io);
 */
import { spawn } from "node:child_process";
import { z } from "zod";
import type { LLMIO, LLMGenerateObjectResult } from "./llm.js";

/** Maximum time to wait for a single `claude -p` invocation (ms). */
const DEFAULT_TIMEOUT_MS = 180_000;

/** Path to the claude binary. Can be overridden via CLAUDE_BIN env var. */
function getClaudeBin(): string {
  return process.env.CLAUDE_BIN || "claude";
}

/**
 * Extract JSON from Claude's response text.
 * Handles both raw JSON and JSON wrapped in markdown code fences.
 */
function extractJson(text: string): string {
  const trimmed = text.trim();

  // Try markdown code fence first
  const fenceMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }

  // Try to find JSON object or array directly
  const jsonStart = trimmed.indexOf("{");
  const jsonArrayStart = trimmed.indexOf("[");
  const start =
    jsonStart >= 0 && (jsonArrayStart < 0 || jsonStart < jsonArrayStart)
      ? jsonStart
      : jsonArrayStart;

  if (start >= 0) {
    const openChar = trimmed[start];
    const closeChar = openChar === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escape = false;

    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === openChar) depth++;
      if (ch === closeChar) depth--;
      if (depth === 0) {
        return trimmed.slice(start, i + 1);
      }
    }
  }

  return trimmed;
}

/**
 * Invoke the claude CLI with a prompt piped via stdin.
 */
async function invokeClaudeCLI(
  prompt: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  model: string = "sonnet"
): Promise<string> {
  const claudeBin = getClaudeBin();

  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      claudeBin,
      ["-p", "-", "--output-format", "json", "--model", model],
      {
        timeout: timeoutMs,
        env: { ...process.env },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
      const stderr = Buffer.concat(stderrChunks).toString("utf-8");

      if (code !== 0) {
        reject(new Error(`Claude CLI exited with code ${code}: ${stderr.slice(0, 500)}`));
        return;
      }

      try {
        const envelope = JSON.parse(stdout.trim());
        if (envelope.is_error) {
          reject(new Error(`Claude CLI error: ${envelope.result || "unknown error"}`));
          return;
        }
        resolve(envelope.result || "");
      } catch (parseErr) {
        reject(
          new Error(
            `Failed to parse Claude CLI output: ${parseErr instanceof Error ? parseErr.message : parseErr}`
          )
        );
      }
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
}

/**
 * Normalize delta objects from the LLM's flat format into the nested format
 * expected by PlaybookDeltaSchema.
 *
 * The LLM often returns add deltas as flat objects:
 *   { type: "add", content: "...", category: "...", reason: "..." }
 * But the schema expects:
 *   { type: "add", bullet: { content: "...", category: "..." }, reason: "...", sourceSession: "..." }
 */
function normalizeSingleDelta(delta: Record<string, unknown>): Record<string, unknown> {
  // Fix "lifecycle" → "type" (common LLM misformat)
  if (!delta.type && delta.lifecycle && typeof delta.lifecycle === "string") {
    delta.type = delta.lifecycle;
    delete delta.lifecycle;
  }

  // Normalize category aliases at top level
  if (!delta.category && delta.section && typeof delta.section === "string") {
    delta.category = delta.section;
    delete delta.section;
  }

  if (delta.type !== "add") return delta;

  // If bullet is a string, wrap it into the expected object
  if (typeof delta.bullet === "string") {
    const content = delta.bullet;
    const category = (delta.category as string) || "workflow";
    delta.bullet = { content, category };
    delete delta.category;
  }

  // Already has a bullet object — ensure it has content and category
  if (delta.bullet && typeof delta.bullet === "object") {
    const bullet = delta.bullet as Record<string, unknown>;
    if (!bullet.category && delta.category) {
      bullet.category = delta.category;
      delete delta.category;
    }
    if (!bullet.category) bullet.category = "workflow";
    if (!delta.reason) delta.reason = "";
    if (!delta.sourceSession) delta.sourceSession = "claude-cli";
    return delta;
  }

  // Flat format detected: extract bullet fields and wrap them
  const { type, reason, sourceSession, ...bulletFields } = delta;
  return {
    type,
    bullet: {
      content: bulletFields.content || bulletFields.bullet || "",
      category: bulletFields.category || "workflow",
      ...bulletFields,
    },
    reason: reason || "",
    sourceSession: sourceSession || "claude-cli",
  };
}

function normalizeDeltas(parsed: unknown): unknown {
  if (!parsed || typeof parsed !== "object") return parsed;

  // Handle { deltas: [...] } wrapper
  if ("deltas" in (parsed as Record<string, unknown>)) {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.deltas)) {
      obj.deltas = obj.deltas.map((d: unknown) =>
        d && typeof d === "object" ? normalizeSingleDelta(d as Record<string, unknown>) : d
      );
    }
    return obj;
  }

  // Handle bare array of deltas
  if (Array.isArray(parsed)) {
    return parsed.map((d: unknown) =>
      d && typeof d === "object" ? normalizeSingleDelta(d as Record<string, unknown>) : d
    );
  }

  return parsed;
}

/**
 * Create an LLMIO adapter that uses the local `claude` CLI binary.
 *
 * This allows lamarck to use the user's existing Claude login
 * (Pro/Max subscription) without requiring a separate API key.
 */
export function createClaudeCLIIO(
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  model: string = "sonnet"
): LLMIO {
  return {
    async generateObject<T>(options: {
      schema?: z.ZodSchema<T>;
      prompt?: string;
      temperature?: number;
      [key: string]: unknown;
    }): Promise<LLMGenerateObjectResult<T>> {
      const prompt = options.prompt;
      if (!prompt || typeof prompt !== "string") {
        throw new Error("Claude CLI IO requires a prompt string");
      }

      const jsonPrompt = `${prompt}

IMPORTANT: Your response MUST be ONLY a valid JSON object matching the requested schema. No markdown, no explanation, no code fences — just the raw JSON object.`;

      const responseText = await invokeClaudeCLI(jsonPrompt, timeoutMs, model);
      const jsonText = extractJson(responseText);

      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonText);
      } catch (err) {
        throw new Error(
          `Failed to parse Claude CLI response as JSON: ${err instanceof Error ? err.message : err}\nResponse: ${responseText.slice(0, 500)}`
        );
      }

      parsed = normalizeDeltas(parsed);

      if (options.schema) {
        const result = options.schema.safeParse(parsed);
        if (!result.success) {
          throw new Error(
            `Claude CLI response failed schema validation: ${result.error.message}\nParsed: ${JSON.stringify(parsed).slice(0, 500)}`
          );
        }
        return {
          object: result.data,
          usage: { promptTokens: 0, completionTokens: 0 },
        };
      }

      return {
        object: parsed as T,
        usage: { promptTokens: 0, completionTokens: 0 },
      };
    },
  };
}
