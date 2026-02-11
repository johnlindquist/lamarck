import { z } from "zod";

export const ImproveConfigSchema = z.object({
  claudeHomeDir: z.string().default("~/.claude"),
  claudeHistoryPath: z.string().default("~/.claude/history.jsonl"),
  claudeProjectsDir: z.string().default("~/.claude/projects"),
  storeDir: z.string().default("~/.claude-improve"),
  memoryFileName: z.string().default("MEMORY.md"),
  maxMemoryLines: z.number().default(200),
  decayHalfLifeDays: z.number().default(90),
  harmfulMultiplier: z.number().default(4),
  minFeedbackForActive: z.number().default(3),
  minHelpfulForProven: z.number().default(10),
  maxHarmfulRatioForProven: z.number().default(0.1),
  dedupSimilarityThreshold: z.number().default(0.85),
  pruneHarmfulThreshold: z.number().default(3),
  sanitizationEnabled: z.boolean().default(true),
  verbose: z.boolean().default(false),
});

export type ImproveConfig = z.infer<typeof ImproveConfigSchema>;

export function loadConfig(overrides: Partial<ImproveConfig> = {}): ImproveConfig {
  return ImproveConfigSchema.parse(overrides);
}
