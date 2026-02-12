import { z } from "zod";

// ============================================================================
// Per-Session Skill Analysis
// ============================================================================

export const SkillAdherenceEnum = z.enum([
  "followed",
  "partially_followed",
  "ignored",
  "not_applicable",
]);

export const SkillFailureSchema = z.object({
  guidanceSection: z.string(),
  description: z.string(),
  rootCause: z.string(),
});
export type SkillFailure = z.infer<typeof SkillFailureSchema>;

export const SkillGapSchema = z.object({
  description: z.string(),
  severity: z.enum(["critical", "high", "medium", "low"]),
  suggestedAddition: z.string().optional(),
});
export type SkillGap = z.infer<typeof SkillGapSchema>;

export const PerSessionSkillAnalysisSchema = z.object({
  overallAdherence: SkillAdherenceEnum,
  adherenceScore: z.number().min(1).max(10),
  outcomeQuality: z.enum(["excellent", "good", "acceptable", "poor", "failed"]),
  strengths: z.array(z.string()),
  failures: z.array(SkillFailureSchema),
  gaps: z.array(SkillGapSchema),
  userFrustrations: z.array(z.string()),
  summary: z.string(),
});
export type PerSessionSkillAnalysis = z.infer<typeof PerSessionSkillAnalysisSchema>;

// ============================================================================
// Aggregate Skill Analysis
// ============================================================================

export const SkillSuggestionSchema = z.object({
  type: z.string(),
  targetSection: z.string().optional(),
  description: z.string(),
  priority: z.enum(["critical", "high", "medium", "low"]),
  evidence: z.string(),
});
export type SkillSuggestion = z.infer<typeof SkillSuggestionSchema>;

export const AggregateSkillAnalysisSchema = z.object({
  totalSessions: z.number(),
  averageAdherenceScore: z.number(),
  topStrengths: z.array(z.string()),
  topWeaknesses: z.array(z.string()),
  recurringGaps: z.array(SkillGapSchema),
  suggestions: z.array(SkillSuggestionSchema),
  overallAssessment: z.string(),
});
export type AggregateSkillAnalysis = z.infer<typeof AggregateSkillAnalysisSchema>;

// ============================================================================
// Improved Skill (for --auto-improve)
// ============================================================================

export const ImprovedSkillSchema = z.object({
  improvedContent: z.string(),
  changesSummary: z.array(z.string()),
  reasoning: z.string(),
});
export type ImprovedSkill = z.infer<typeof ImprovedSkillSchema>;
