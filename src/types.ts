import { z } from "zod";

// ============================================================================
// ENUMS & CONSTANTS
// ============================================================================

export const HarmfulReasonEnum = z.enum([
  "caused_bug",
  "wasted_time",
  "contradicted_requirements",
  "wrong_context",
  "outdated",
  "other",
]);
export type HarmfulReason = z.infer<typeof HarmfulReasonEnum>;

export const SessionStatusEnum = z.enum(["success", "failure", "mixed"]);
export type SessionStatus = z.infer<typeof SessionStatusEnum>;

export const BulletScopeEnum = z.enum(["global", "workspace", "language", "framework", "task"]);
export type BulletScope = z.infer<typeof BulletScopeEnum>;

export const BulletTypeEnum = z.enum(["rule", "anti-pattern"]);
export type BulletType = z.infer<typeof BulletTypeEnum>;

export const BulletKindEnum = z.enum([
  "project_convention",
  "stack_pattern",
  "workflow_rule",
  "anti_pattern",
]);
export type BulletKind = z.infer<typeof BulletKindEnum>;

export const BulletSourceEnum = z.enum(["learned", "community", "manual", "custom"]);
export type BulletSource = z.infer<typeof BulletSourceEnum>;

export const BulletStateEnum = z.enum(["draft", "active", "retired"]);
export type BulletState = z.infer<typeof BulletStateEnum>;

export const BulletMaturityEnum = z.enum(["candidate", "established", "proven", "deprecated"]);
export type BulletMaturity = z.infer<typeof BulletMaturityEnum>;

// ============================================================================
// FEEDBACK EVENT
// ============================================================================

export const FeedbackEventSchema = z.object({
  type: z.enum(["helpful", "harmful"]),
  timestamp: z.string(),
  sessionPath: z.string().optional(),
  reason: HarmfulReasonEnum.optional(),
  context: z.string().optional(),
  decayedValue: z.number().optional(),
});
export type FeedbackEvent = z.infer<typeof FeedbackEventSchema>;

// ============================================================================
// PLAYBOOK BULLET
// ============================================================================

export const PlaybookBulletSchema = z.object({
  id: z.string(),
  scope: BulletScopeEnum.default("global"),
  scopeKey: z.string().optional(),
  workspace: z.string().optional(),
  category: z.string(),
  content: z.string(),
  source: BulletSourceEnum.default("learned"),
  searchPointer: z.string().optional(),
  type: BulletTypeEnum.default("rule"),
  isNegative: z.boolean().default(false),
  kind: BulletKindEnum.default("stack_pattern"),
  state: BulletStateEnum.default("draft"),
  maturity: BulletMaturityEnum.default("candidate"),
  promotedAt: z.string().optional(),
  helpfulCount: z.number().default(0),
  harmfulCount: z.number().default(0),
  feedbackEvents: z.array(FeedbackEventSchema).default([]),
  lastValidatedAt: z.string().optional(),
  confidenceDecayHalfLifeDays: z.number().default(90),
  createdAt: z.string(),
  updatedAt: z.string(),
  pinned: z.boolean().default(false),
  pinnedReason: z.string().optional(),
  deprecated: z.boolean().default(false),
  replacedBy: z.string().optional(),
  deprecationReason: z.string().optional(),
  sourceSessions: z.array(z.string()).default([]),
  sourceAgents: z.array(z.string()).default([]),
  reasoning: z.string().optional(),
  tags: z.array(z.string()).default([]),
  effectiveScore: z.number().optional(),
  deprecatedAt: z.string().optional(),
});
export type PlaybookBullet = z.infer<typeof PlaybookBulletSchema>;

// ============================================================================
// NEW BULLET DATA
// ============================================================================

export const NewBulletDataSchema = PlaybookBulletSchema.partial().extend({
  content: z.string(),
  category: z.string(),
});
export type NewBulletData = z.infer<typeof NewBulletDataSchema>;

// ============================================================================
// PLAYBOOK DELTA
// ============================================================================

export const AddDeltaSchema = z.object({
  type: z.literal("add"),
  bullet: NewBulletDataSchema,
  reason: z.string(),
  sourceSession: z.string(),
});

export const HelpfulDeltaSchema = z.object({
  type: z.literal("helpful"),
  bulletId: z.string(),
  sourceSession: z.string().optional(),
  context: z.string().optional(),
});

export const HarmfulDeltaSchema = z.object({
  type: z.literal("harmful"),
  bulletId: z.string(),
  sourceSession: z.string().optional(),
  reason: HarmfulReasonEnum.optional(),
  context: z.string().optional(),
});

export const ReplaceDeltaSchema = z.object({
  type: z.literal("replace"),
  bulletId: z.string(),
  newContent: z.string(),
  reason: z.string().optional(),
});

export const DeprecateDeltaSchema = z.object({
  type: z.literal("deprecate"),
  bulletId: z.string(),
  reason: z.string(),
  replacedBy: z.string().optional(),
});

export const MergeDeltaSchema = z.object({
  type: z.literal("merge"),
  bulletIds: z.array(z.string()),
  mergedContent: z.string(),
  reason: z.string().optional(),
});

export const PlaybookDeltaSchema = z.discriminatedUnion("type", [
  AddDeltaSchema,
  HelpfulDeltaSchema,
  HarmfulDeltaSchema,
  ReplaceDeltaSchema,
  DeprecateDeltaSchema,
  MergeDeltaSchema,
]);
export type PlaybookDelta = z.infer<typeof PlaybookDeltaSchema>;

// ============================================================================
// DEPRECATED PATTERN
// ============================================================================

export const DeprecatedPatternSchema = z.object({
  pattern: z.string(),
  deprecatedAt: z.string(),
  reason: z.string(),
  replacement: z.string().optional(),
});
export type DeprecatedPattern = z.infer<typeof DeprecatedPatternSchema>;

// ============================================================================
// PLAYBOOK METADATA & SCHEMA
// ============================================================================

export const PlaybookMetadataSchema = z.object({
  createdAt: z.string(),
  lastReflection: z.string().optional(),
  totalReflections: z.number().default(0),
  totalSessionsProcessed: z.number().default(0),
});
export type PlaybookMetadata = z.infer<typeof PlaybookMetadataSchema>;

export const PlaybookSchema = z.object({
  schema_version: z.number().default(2),
  name: z.string().default("playbook"),
  description: z.string().default("Auto-generated by claude-code-improve"),
  metadata: PlaybookMetadataSchema,
  deprecatedPatterns: z.array(DeprecatedPatternSchema).default([]),
  bullets: z.array(PlaybookBulletSchema).default([]),
});
export type Playbook = z.infer<typeof PlaybookSchema>;

// ============================================================================
// DIARY ENTRY
// ============================================================================

export const DiaryEntrySchema = z.object({
  id: z.string(),
  sessionPath: z.string(),
  timestamp: z.string(),
  agent: z.string(),
  workspace: z.string().optional(),
  duration: z.number().optional(),
  status: SessionStatusEnum,
  accomplishments: z.array(z.string()).default([]),
  decisions: z.array(z.string()).default([]),
  challenges: z.array(z.string()).default([]),
  preferences: z.array(z.string()).default([]),
  keyLearnings: z.array(z.string()).default([]),
  relatedSessions: z.array(z.object({
    sessionPath: z.string(),
    agent: z.string(),
    relevanceScore: z.number(),
    snippet: z.string(),
  })).default([]),
  tags: z.array(z.string()).default([]),
  searchAnchors: z.array(z.string()).default([]),
});
export type DiaryEntry = z.infer<typeof DiaryEntrySchema>;

// ============================================================================
// CURATION RESULT
// ============================================================================

export const ConflictReportSchema = z.object({
  newBulletContent: z.string(),
  conflictingBulletId: z.string(),
  conflictingContent: z.string(),
  reason: z.string(),
});
export type ConflictReport = z.infer<typeof ConflictReportSchema>;

export const PromotionReportSchema = z.object({
  bulletId: z.string(),
  from: BulletMaturityEnum,
  to: BulletMaturityEnum,
  reason: z.string().optional(),
});
export type PromotionReport = z.infer<typeof PromotionReportSchema>;

export const InversionReportSchema = z.object({
  originalId: z.string(),
  originalContent: z.string(),
  antiPatternId: z.string(),
  antiPatternContent: z.string(),
  bulletId: z.string().optional(),
  reason: z.string().optional(),
});
export type InversionReport = z.infer<typeof InversionReportSchema>;

export const DecisionLogEntrySchema = z.object({
  timestamp: z.string(),
  phase: z.enum(["add", "feedback", "promotion", "demotion", "inversion", "conflict", "dedup"]),
  action: z.enum(["accepted", "rejected", "skipped", "modified"]),
  bulletId: z.string().optional(),
  content: z.string().optional(),
  reason: z.string(),
  details: z.record(z.unknown()).optional(),
});
export type DecisionLogEntry = z.infer<typeof DecisionLogEntrySchema>;

export const CurationResultSchema = z.object({
  playbook: PlaybookSchema,
  applied: z.number(),
  skipped: z.number(),
  conflicts: z.array(ConflictReportSchema),
  promotions: z.array(PromotionReportSchema),
  inversions: z.array(InversionReportSchema),
  pruned: z.number(),
  decisionLog: z.array(DecisionLogEntrySchema).optional(),
});
export type CurationResult = z.infer<typeof CurationResultSchema>;

// ============================================================================
// ORCHESTRATOR OPTIONS
// ============================================================================

export interface ImproveHookOptions {
  sessionId?: string;
}
