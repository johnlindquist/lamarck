import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createInterface } from "node:readline";

const DEFAULT_MAX_MESSAGE_CHARS = 2000;
const IGNORED_TYPES: Set<string> = new Set<string>(["progress", "file-history-snapshot"]);

export interface ClaudeSessionLine {
  type?: string;
  message?: {
    content?: unknown;
    [key: string]: unknown;
  };
  content?: unknown;
  [key: string]: unknown;
}

export interface RenderTranscriptOptions {
  maxMessageChars?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function resolveHomePath(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/")) return path.join(os.homedir(), rawPath.slice(2));
  return path.resolve(rawPath);
}

function getLineType(line: ClaudeSessionLine): string {
  return typeof line.type === "string" ? line.type : "";
}

function truncateMessage(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3)}...`;
}

function formatArgValue(value: unknown): string {
  if (typeof value === "string") {
    const singleLine: string = value.replace(/\s+/gu, " ").trim();
    const truncated: string = singleLine.length > 40 ? `${singleLine.slice(0, 37)}...` : singleLine;
    return `"${truncated}"`;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  if (Array.isArray(value)) return `[${value.length} items]`;
  if (isRecord(value)) return "{...}";
  return "unknown";
}

function summarizeToolArgs(input: unknown, maxKeys = 3): string {
  if (!isRecord(input)) return "no args";
  const entries: Array<[string, unknown]> = Object.entries(input).slice(0, maxKeys);
  if (entries.length === 0) return "no args";
  return entries.map(([key, value]: [string, unknown]) => `${key}=${formatArgValue(value)}`).join(", ");
}

function extractContentValue(line: ClaudeSessionLine): unknown {
  if (isRecord(line.message) && "content" in line.message) return line.message.content;
  if ("content" in line) return line.content;
  return undefined;
}

function extractUserText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    const textParts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") { textParts.push(block); continue; }
      if (!isRecord(block)) continue;
      const blockType: string = typeof block.type === "string" ? block.type : "";
      const text: unknown = block.text;
      if ((blockType === "text" || blockType === "") && typeof text === "string") textParts.push(text);
    }
    return textParts.join("\n").trim();
  }
  if (isRecord(content) && typeof content.text === "string") return content.text.trim();
  return "";
}

function formatToolUseBlock(block: Record<string, unknown>): string {
  const toolName: string = typeof block.name === "string" ? block.name : "unknown";
  const argSummary: string = summarizeToolArgs(block.input);
  return `TOOL: ${toolName} (${argSummary})`;
}

function extractAssistantText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") { parts.push(block); continue; }
      if (!isRecord(block)) continue;
      const blockType: string = typeof block.type === "string" ? block.type : "";
      if ((blockType === "text" || blockType === "") && typeof block.text === "string") {
        parts.push(block.text);
        continue;
      }
      if (blockType === "tool_use") parts.push(formatToolUseBlock(block));
    }
    return parts.join("\n").trim();
  }
  if (isRecord(content) && typeof content.text === "string") return content.text.trim();
  return "";
}

export async function loadSessionJsonl(sessionPath: string): Promise<ClaudeSessionLine[]> {
  const resolvedPath: string = resolveHomePath(sessionPath);
  const parsedLines: ClaudeSessionLine[] = [];

  const readStream: fs.ReadStream = fs.createReadStream(resolvedPath, { encoding: "utf-8" });
  const lineReader = createInterface({ input: readStream, crlfDelay: Infinity });

  let lineNumber = 0;
  for await (const rawLine of lineReader) {
    lineNumber += 1;
    const trimmedLine: string = rawLine.trim();
    if (trimmedLine.length === 0) continue;

    let parsedValue: unknown;
    try {
      parsedValue = JSON.parse(trimmedLine);
    } catch (error: unknown) {
      const reason: string = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to parse JSONL line ${lineNumber} in ${resolvedPath}: ${reason}`);
    }

    if (isRecord(parsedValue)) parsedLines.push(parsedValue as ClaudeSessionLine);
  }

  return parsedLines;
}

export function renderSessionToTranscript(
  lines: ClaudeSessionLine[],
  opts: RenderTranscriptOptions = {}
): string {
  const maxMessageChars: number = Number.isFinite(opts.maxMessageChars ?? NaN)
    ? Math.max(1, Math.floor(opts.maxMessageChars as number))
    : DEFAULT_MAX_MESSAGE_CHARS;

  const transcriptLines: string[] = [];

  for (const line of lines) {
    const lineType: string = getLineType(line);
    if (IGNORED_TYPES.has(lineType)) continue;

    if (lineType === "user") {
      const content: unknown = extractContentValue(line);
      const text: string = extractUserText(content);
      if (text.length > 0) transcriptLines.push(`USER: ${truncateMessage(text, maxMessageChars)}`);
      continue;
    }

    if (lineType === "assistant") {
      const content: unknown = extractContentValue(line);
      const text: string = extractAssistantText(content);
      if (text.length > 0) transcriptLines.push(`ASSISTANT: ${truncateMessage(text, maxMessageChars)}`);
    }
  }

  return transcriptLines.join("\n\n");
}
