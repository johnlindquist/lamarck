import { z } from "zod";
import type { DiaryEntry } from "./types.js";
import type { ImproveConfig } from "./config.js";
import { truncateForContext, warn } from "./utils.js";

// ============================================================================
// LLM IO Interface
// ============================================================================

export interface LLMUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface LLMGenerateObjectResult<T> {
  object: T;
  usage?: LLMUsage;
}

export interface LLMIO {
  generateObject: <T>(options: any) => Promise<LLMGenerateObjectResult<T>>;
}

// ============================================================================
// Prompt Templates
// ============================================================================

export const PROMPTS = {
  claudeImproveDiary: `You are extracting a HIGH-SIGNAL diary from a Claude Code session.

SESSION METADATA:
- Path: {sessionPath}
- Agent: {agent}
- Workspace: {workspace}

<session_content>
{content}
</session_content>

INSTRUCTIONS:
Prioritize only high-signal details:
1) user preferences and corrections that changed implementation
2) repeated retries, loops, or time-wasters
3) project-specific gotchas and conventions

Be concrete and evidence-based. Include errors, commands, short user quotes, file names, and decision points when available.
Avoid generic summaries.

Populate these fields:
- status: success | failure | mixed
- accomplishments: concrete outcomes with file/function/command anchors
- decisions: important tradeoffs and rationale
- challenges: blockers/retries with specific errors and commands
- preferences: user-specific rules with short quotes when possible
- keyLearnings: reusable lessons with no absolute paths and no commit hashes
- tags: compact retrieval keywords
- searchAnchors: phrases likely to match future similar sessions

If information is missing, return an empty array for that field.

Respond with JSON matching this shape:
{
  "status": "success" | "failure" | "mixed",
  "accomplishments": string[],
  "decisions": string[],
  "challenges": string[],
  "preferences": string[],
  "keyLearnings": string[],
  "tags": string[],
  "searchAnchors": string[]
}`,

  selfImproveBatchReflector: `You are consolidating multiple session diaries into one high-quality playbook update.

<existing_playbook>
{existingBullets}
</existing_playbook>

<session_diaries>
{diaries}
</session_diaries>

INSTRUCTIONS (strict):
Produce ONE consolidated result containing 5-8 deltas total.

Priority order:
- P0 = preferences
- P1 = gotchas/pitfalls
- P2 = repo_conventions
- P3 = tooling

Hard rules:
- No duplicates. Merge overlapping insights into one delta.
- No generic advice. Every delta must be specific and grounded in the diaries.
- For add/replace bullet content: single sentence under 220 chars.
- Start add/replace bullet content with: When, If, Before, or Prefer.
- Do not include absolute paths or commit hashes.
- Every add/replace/harmful/deprecate delta reason must cite concrete diary evidence.

Budget quotas for the final 5-8 deltas:
- preferences: 2
- pitfalls: 2-3
- repo_conventions: 1-2
- tooling: 1-2

Each delta MUST use this exact JSON shape:

For "add" deltas:
{
  "type": "add",
  "bullet": { "content": "<rule text>", "category": "<one of: preferences, pitfalls, repo_conventions, workflow, tooling, debugging>" },
  "reason": "<evidence from diaries>",
  "sourceSession": "claude-cli"
}

For "helpful" deltas (reinforce existing bullet):
{ "type": "helpful", "bulletId": "<id from existing_playbook>" }

For "deprecate" deltas:
{ "type": "deprecate", "bulletId": "<id>", "reason": "<why>" }

Return JSON: { "deltas": [ ...delta objects using the shapes above... ] }`,

  selfImproveDiary: `You are extracting a compact self-improvement diary from a Claude Code session.

SESSION METADATA:
- Path: {sessionPath}
- Agent: {agent}
- Workspace: {workspace}

<session_content>
{content}
</session_content>

INSTRUCTIONS:
Focus on high-signal details in five areas:
1) mistakes and retries
2) user corrections and explicit guidance
3) successful strategies worth repeating
4) repo conventions and project-specific constraints
5) tool usage patterns (commands, flags, and when they were effective)

Be specific and evidence-based. Prefer exact file paths, command lines, error strings, and decision points.
If a category is absent, return an empty array for it.

Respond with JSON:
{
  "mistakesAndRetries": string[],
  "userCorrections": string[],
  "successfulStrategies": string[],
  "repoConventions": string[],
  "toolUsagePatterns": string[]
}`,
} as const;

// ============================================================================
// fillPrompt
// ============================================================================

export function fillPrompt(
  template: string,
  values: Record<string, string>
): string {
  const keys = Object.keys(values);
  if (keys.length === 0) return template;

  const escapedKeys = keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`\\{(${escapedKeys.join("|")})\\}`, "g");

  return template.replace(pattern, (match, key) => {
    return values[key] ?? match;
  });
}

// ============================================================================
// Retry Configuration
// ============================================================================

export const LLM_RETRY_CONFIG = {
  maxRetries: 3,
  baseDelayMs: 1000,
  maxDelayMs: 30000,
  totalTimeoutMs: 60000,
  perOperationTimeoutMs: 30000,
  retryableErrors: [
    "rate_limit_exceeded",
    "server_error",
    "timeout",
    "overloaded",
    "ETIMEDOUT",
    "ECONNRESET",
    "429",
    "500",
    "503",
  ],
};

// ============================================================================
// withTimeout & llmWithRetry
// ============================================================================

async function withTimeout<T>(promise: Promise<T>, ms: number, operationName: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`${operationName} timed out after ${ms}ms`));
    }, ms);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timeoutId!);
  }
}

export async function llmWithRetry<T>(
  operation: () => Promise<T>,
  operationName: string
): Promise<T> {
  const startTime = Date.now();
  let attempt = 0;

  while (true) {
    try {
      const elapsed = Date.now() - startTime;
      if (elapsed > LLM_RETRY_CONFIG.totalTimeoutMs) {
        throw new Error(`${operationName} exceeded total timeout ceiling of ${LLM_RETRY_CONFIG.totalTimeoutMs}ms`);
      }

      return await withTimeout(operation(), LLM_RETRY_CONFIG.perOperationTimeoutMs, operationName);
    } catch (err: any) {
      attempt++;
      const isRetryable = LLM_RETRY_CONFIG.retryableErrors.some((e) => {
        const lowerE = e.toLowerCase();
        const messageMatch = err.message?.toLowerCase().includes(lowerE);
        const codeMatch = err.code?.toString().includes(e);
        const statusMatch = err.statusCode?.toString().includes(e);
        return messageMatch || codeMatch || statusMatch;
      });

      if (!isRetryable || attempt > LLM_RETRY_CONFIG.maxRetries) {
        throw err;
      }

      const delay = Math.min(
        LLM_RETRY_CONFIG.baseDelayMs * Math.pow(2, attempt),
        LLM_RETRY_CONFIG.maxDelayMs
      );

      warn(`[LLM] ${operationName} failed (attempt ${attempt}): ${err.message}. Retrying in ${delay}ms...`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

// ============================================================================
// generateObjectSafe (uses LLMIO, no AI SDK)
// ============================================================================

export async function generateObjectSafe<T>(
  schema: z.ZodSchema<T>,
  prompt: string,
  _config: ImproveConfig,
  maxAttempts: number = 3,
  io: LLMIO
): Promise<T> {
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const enhancedPrompt =
        attempt > 1
          ? `[PREVIOUS ATTEMPT FAILED - OUTPUT MUST BE VALID JSON]\n\n${prompt}\n\nCRITICAL: Your response MUST be valid JSON matching the provided schema exactly. Ensure all required fields are present.`
          : prompt;

      const result = await io.generateObject<T>({
        schema,
        prompt: enhancedPrompt,
        temperature: attempt > 1 ? 0.35 : 0.3,
      });

      return result.object;
    } catch (err: any) {
      lastError = err;

      const errorMsg = err.message || String(err);
      const isNetworkOrApiError = LLM_RETRY_CONFIG.retryableErrors.some((e) =>
        errorMsg.toLowerCase().includes(e.toLowerCase()) ||
        err.code?.toString().includes(e) ||
        err.statusCode?.toString().includes(e)
      );

      if (isNetworkOrApiError) {
        throw err;
      }

      if (attempt < maxAttempts) {
        warn(`[LLM] Schema validation failed (attempt ${attempt}): ${errorMsg}. Retrying with stricter prompt...`);
      }
    }
  }

  throw lastError ?? new Error("generateObjectSafe failed after all attempts");
}

// ============================================================================
// extractDiary
// ============================================================================

export async function extractDiary<T>(
  schema: z.ZodSchema<T>,
  sessionContent: string,
  metadata: { sessionPath: string; agent: string; workspace?: string },
  config: ImproveConfig,
  io: LLMIO,
  promptTemplate: string = PROMPTS.claudeImproveDiary
): Promise<T> {
  const truncatedContent = truncateForContext(sessionContent, { maxChars: 50000 });

  const prompt = fillPrompt(promptTemplate, {
    sessionPath: metadata.sessionPath,
    agent: metadata.agent,
    workspace: metadata.workspace || "unknown",
    content: truncatedContent,
  });

  return llmWithRetry(async () => {
    return generateObjectSafe(schema, prompt, config, 3, io);
  }, "extractDiary");
}

// ============================================================================
// runBatchReflector
// ============================================================================

function formatDiarySection(items: string[]): string {
  if (!items || items.length === 0) return "- (none)";
  return items.map((item) => `- ${item}`).join("\n");
}

function formatDiariesForBatchReflector(diaries: DiaryEntry[]): string {
  if (diaries.length === 0) return "(No diaries provided)";

  return diaries
    .map(
      (diary, index) =>
        `
### Diary ${index + 1}
- Session: ${diary.sessionPath}
- Agent: ${diary.agent}
- Workspace: ${diary.workspace || "unknown"}
- Status: ${diary.status}
- Timestamp: ${diary.timestamp}

Preferences:
${formatDiarySection(diary.preferences)}

Challenges:
${formatDiarySection(diary.challenges)}

Key Learnings:
${formatDiarySection(diary.keyLearnings)}

Search Anchors:
${formatDiarySection(diary.searchAnchors)}
`.trim()
    )
    .join("\n\n");
}

export async function runBatchReflector<T>(
  schema: z.ZodSchema<T>,
  diaries: DiaryEntry[],
  existingBullets: string,
  config: ImproveConfig,
  io: LLMIO,
  promptTemplate?: string
): Promise<T> {
  const safeExistingBullets = truncateForContext(existingBullets, { maxChars: 20000 });
  const safeDiaries = truncateForContext(formatDiariesForBatchReflector(diaries), {
    maxChars: 50000,
  });

  const prompt = fillPrompt(promptTemplate ?? PROMPTS.selfImproveBatchReflector, {
    existingBullets: safeExistingBullets,
    diaries: safeDiaries,
  });

  return llmWithRetry(async () => {
    return generateObjectSafe(schema, prompt, config, 3, io);
  }, "runBatchReflector");
}
