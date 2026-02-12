import type {
  PerSessionSkillAnalysis,
  AggregateSkillAnalysis,
  SkillGap,
  SkillSuggestion,
} from "./skill-schemas.js";

export type SkillOutputMode = "suggest" | "gaps" | "report" | "auto-improve";

export interface SkillOutputContext {
  skillName: string;
  skillPath: string;
  mode: SkillOutputMode;
  sessionsDiscovered: number;
  sessionsAnalyzed: number;
  perSessionAnalyses: Array<{
    sessionId: string;
    analysis: PerSessionSkillAnalysis;
  }>;
  aggregate: AggregateSkillAnalysis | null;
  improvedSkillPath?: string;
  changesSummary?: string[];
}

function formatGapList(gaps: SkillGap[]): string {
  if (gaps.length === 0) return "_None identified._\n";

  const byPriority: Record<string, SkillGap[]> = { critical: [], high: [], medium: [], low: [] };
  for (const gap of gaps) {
    const bucket = byPriority[gap.severity] ?? (byPriority[gap.severity] = []);
    bucket.push(gap);
  }

  const lines: string[] = [];
  for (const [severity, items] of Object.entries(byPriority)) {
    if (items.length === 0) continue;
    lines.push(`**${severity.toUpperCase()}:**`);
    for (const gap of items) {
      lines.push(`- ${gap.description}`);
      if (gap.suggestedAddition) {
        lines.push(`  - Suggested: ${gap.suggestedAddition}`);
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}

function formatSuggestionList(suggestions: SkillSuggestion[]): string {
  if (suggestions.length === 0) return "_None._\n";

  const sorted = [...suggestions].sort((a, b) => {
    const order = { critical: 0, high: 1, medium: 2, low: 3 };
    return order[a.priority] - order[b.priority];
  });

  const lines: string[] = [];
  for (const s of sorted) {
    const tag = `[${s.priority.toUpperCase()}]`;
    const target = s.targetSection ? ` (${s.targetSection})` : "";
    lines.push(`- ${tag} **${s.type}**${target}: ${s.description}`);
    lines.push(`  - Evidence: ${s.evidence}`);
  }
  return lines.join("\n");
}

// ============================================================================
// Mode: suggest (default)
// ============================================================================

function formatSuggest(ctx: SkillOutputContext): string {
  const agg = ctx.aggregate;
  if (!agg) return `No aggregate analysis available for skill "${ctx.skillName}".\n`;

  const lines: string[] = [
    `# Skill Analysis: ${ctx.skillName}`,
    "",
    `> ${agg.overallAssessment}`,
    "",
    `**Sessions analyzed:** ${agg.totalSessions} | **Avg adherence:** ${agg.averageAdherenceScore.toFixed(1)}/10`,
    "",
    "## Strengths",
    "",
  ];

  if (agg.topStrengths.length > 0) {
    for (const s of agg.topStrengths) lines.push(`- ${s}`);
  } else {
    lines.push("_None identified._");
  }

  lines.push("", "## Weaknesses", "");
  if (agg.topWeaknesses.length > 0) {
    for (const w of agg.topWeaknesses) lines.push(`- ${w}`);
  } else {
    lines.push("_None identified._");
  }

  lines.push("", "## Gaps", "");
  lines.push(formatGapList(agg.recurringGaps));

  lines.push("## Suggested Improvements", "");
  lines.push(formatSuggestionList(agg.suggestions));

  return lines.join("\n");
}

// ============================================================================
// Mode: gaps
// ============================================================================

function formatGaps(ctx: SkillOutputContext): string {
  const agg = ctx.aggregate;
  if (!agg) return `No aggregate analysis available for skill "${ctx.skillName}".\n`;

  const lines: string[] = [
    `# Skill Gaps: ${ctx.skillName}`,
    "",
    `**Sessions analyzed:** ${agg.totalSessions}`,
    "",
    "## Recurring Gaps",
    "",
    formatGapList(agg.recurringGaps),
  ];

  // Also include per-session unique gaps
  const allGaps = new Map<string, { gap: SkillGap; sessions: string[] }>();
  for (const entry of ctx.perSessionAnalyses) {
    for (const gap of entry.analysis.gaps) {
      const key = gap.description.toLowerCase().trim();
      const existing = allGaps.get(key);
      if (existing) {
        existing.sessions.push(entry.sessionId.slice(0, 8));
      } else {
        allGaps.set(key, { gap, sessions: [entry.sessionId.slice(0, 8)] });
      }
    }
  }

  const uniqueGaps = [...allGaps.values()].filter((g) => g.sessions.length === 1);
  if (uniqueGaps.length > 0) {
    lines.push("## One-Off Gaps (appeared in a single session)", "");
    for (const { gap, sessions } of uniqueGaps) {
      lines.push(`- [${gap.severity}] ${gap.description} (session: ${sessions[0]})`);
      if (gap.suggestedAddition) {
        lines.push(`  - Suggested: ${gap.suggestedAddition}`);
      }
    }
  }

  return lines.join("\n");
}

// ============================================================================
// Mode: report
// ============================================================================

function formatReport(ctx: SkillOutputContext): string {
  const agg = ctx.aggregate;
  const lines: string[] = [
    `# Full Skill Report: ${ctx.skillName}`,
    "",
    `**Skill path:** ${ctx.skillPath}`,
    `**Sessions discovered:** ${ctx.sessionsDiscovered}`,
    `**Sessions analyzed:** ${ctx.sessionsAnalyzed}`,
    "",
  ];

  if (agg) {
    lines.push(
      "## Aggregate Summary",
      "",
      `> ${agg.overallAssessment}`,
      "",
      `| Metric | Value |`,
      `|--------|-------|`,
      `| Avg adherence score | ${agg.averageAdherenceScore.toFixed(1)}/10 |`,
      `| Total sessions | ${agg.totalSessions} |`,
      "",
      "### Strengths",
      "",
    );
    for (const s of agg.topStrengths) lines.push(`- ${s}`);

    lines.push("", "### Weaknesses", "");
    for (const w of agg.topWeaknesses) lines.push(`- ${w}`);

    lines.push("", "### Recurring Gaps", "");
    lines.push(formatGapList(agg.recurringGaps));

    lines.push("### Suggested Improvements", "");
    lines.push(formatSuggestionList(agg.suggestions));
  }

  lines.push("---", "", "## Per-Session Breakdowns", "");

  for (const entry of ctx.perSessionAnalyses) {
    const a = entry.analysis;
    lines.push(
      `### Session ${entry.sessionId.slice(0, 8)}`,
      "",
      `- **Adherence:** ${a.overallAdherence} (${a.adherenceScore}/10)`,
      `- **Outcome:** ${a.outcomeQuality}`,
      "",
      `> ${a.summary}`,
      "",
    );

    if (a.strengths.length > 0) {
      lines.push("**Strengths:**");
      for (const s of a.strengths) lines.push(`- ${s}`);
      lines.push("");
    }

    if (a.failures.length > 0) {
      lines.push("**Failures:**");
      for (const f of a.failures) {
        lines.push(`- [${f.rootCause}] ${f.guidanceSection}: ${f.description}`);
      }
      lines.push("");
    }

    if (a.gaps.length > 0) {
      lines.push("**Gaps:**");
      for (const g of a.gaps) {
        lines.push(`- [${g.severity}] ${g.description}`);
      }
      lines.push("");
    }

    if (a.userFrustrations.length > 0) {
      lines.push("**User frustrations:**");
      for (const uf of a.userFrustrations) lines.push(`- ${uf}`);
      lines.push("");
    }
  }

  return lines.join("\n");
}

// ============================================================================
// Mode: auto-improve
// ============================================================================

function formatAutoImprove(ctx: SkillOutputContext): string {
  const lines: string[] = [
    `# Skill Improvement: ${ctx.skillName}`,
    "",
  ];

  if (ctx.improvedSkillPath) {
    lines.push(`Improved skill written to: **${ctx.improvedSkillPath}**`, "");
  }

  if (ctx.changesSummary && ctx.changesSummary.length > 0) {
    lines.push("## Changes Made", "");
    for (const change of ctx.changesSummary) {
      lines.push(`- ${change}`);
    }
    lines.push("");
  }

  if (ctx.aggregate) {
    lines.push(
      "## Analysis Summary",
      "",
      `> ${ctx.aggregate.overallAssessment}`,
      "",
      `**Sessions analyzed:** ${ctx.aggregate.totalSessions} | **Avg adherence:** ${ctx.aggregate.averageAdherenceScore.toFixed(1)}/10`,
    );
  }

  return lines.join("\n");
}

// ============================================================================
// Public API
// ============================================================================

export function formatSkillOutput(ctx: SkillOutputContext): string {
  switch (ctx.mode) {
    case "suggest":
      return formatSuggest(ctx);
    case "gaps":
      return formatGaps(ctx);
    case "report":
      return formatReport(ctx);
    case "auto-improve":
      return formatAutoImprove(ctx);
    default:
      return formatSuggest(ctx);
  }
}
