export const SKILL_PROMPTS = {
  perSessionAnalysis: `You are evaluating how well a Claude Code skill was followed in a conversation session.

<skill_name>{skillName}</skill_name>

<skill_content>
{skillContent}
</skill_content>

<session_transcript>
{transcript}
</session_transcript>

SESSION ID: {sessionId}

INSTRUCTIONS:
Analyze this conversation against the skill's guidance. Be specific and evidence-based.

1. **Adherence**: How closely did the agent follow the skill's instructions? Cite specific guidance that was followed or ignored. Score 1-10 (1=completely ignored, 10=perfectly followed).
2. **Outcome quality**: Did the conversation achieve a good result for the user?
3. **Strengths**: What parts of the skill worked well? Which specific guidance sections were most useful?
4. **Failures**: Where did the skill's guidance fail? For each failure, identify:
   - The specific section/instruction in the skill that failed
   - What went wrong
   - Root cause: was the guidance unclear, wrong, ignored by the agent, missing context, or other?
5. **Gaps**: What situations came up in the conversation that the skill doesn't cover? Be specific about what guidance would have helped. Rate severity (high/medium/low).
6. **User frustrations**: Note any evidence of the user correcting the agent, expressing frustration, repeating themselves, or having to work around the skill's guidance.

If the skill was not meaningfully used in this session (e.g., only briefly mentioned), set overallAdherence to "not_applicable".

Respond with JSON matching this shape:
{
  "overallAdherence": "followed" | "partially_followed" | "ignored" | "not_applicable",
  "adherenceScore": <1-10>,
  "outcomeQuality": "excellent" | "good" | "acceptable" | "poor" | "failed",
  "strengths": ["..."],
  "failures": [{ "guidanceSection": "...", "description": "...", "rootCause": "unclear_guidance" | "wrong_guidance" | "ignored_by_agent" | "missing_context" | "other" }],
  "gaps": [{ "description": "...", "severity": "high" | "medium" | "low", "suggestedAddition": "..." }],
  "userFrustrations": ["..."],
  "summary": "2-3 sentence summary"
}`,

  aggregateAnalysis: `You are synthesizing multiple skill analysis reports into actionable improvements for a Claude Code skill.

<skill_name>{skillName}</skill_name>

<skill_content>
{skillContent}
</skill_content>

<per_session_analyses>
{analyses}
</per_session_analyses>

TOTAL SESSIONS ANALYZED: {totalSessions}

INSTRUCTIONS:
Identify patterns across all session analyses. Focus on:

1. **Recurring strengths**: What consistently works well across sessions? Cite specific skill sections.
2. **Recurring weaknesses**: What consistently fails or causes problems? Group similar failures.
3. **Recurring gaps**: What situations come up repeatedly that the skill doesn't address? Merge similar gaps and rate by severity.
4. **Prioritized suggestions**: Concrete improvements to the skill, ordered by impact. Each suggestion must:
   - Specify the type of change (add_section, modify_section, remove_section, reword, add_example, add_warning)
   - Identify which section of the skill it affects (if applicable)
   - Cite evidence from the session analyses
   - Be prioritized as critical/high/medium/low

Prioritize changes that would prevent the most common failures and fill the most impactful gaps.

Respond with JSON matching this shape:
{
  "totalSessions": <number>,
  "averageAdherenceScore": <number>,
  "topStrengths": ["..."],
  "topWeaknesses": ["..."],
  "recurringGaps": [{ "description": "...", "severity": "high" | "medium" | "low", "suggestedAddition": "..." }],
  "suggestions": [{ "type": "add_section" | "modify_section" | "remove_section" | "reword" | "add_example" | "add_warning", "targetSection": "...", "description": "...", "priority": "critical" | "high" | "medium" | "low", "evidence": "..." }],
  "overallAssessment": "3-5 sentence overall verdict on the skill's effectiveness"
}`,

  improveSkill: `You are improving a Claude Code skill based on real-world usage analysis.

<skill_name>{skillName}</skill_name>

<current_skill>
{skillContent}
</current_skill>

<analysis>
{aggregateAnalysis}
</analysis>

INSTRUCTIONS:
Generate an improved version of this skill that addresses the issues found in the analysis.

Rules:
- Keep the same YAML frontmatter format if present (name, description fields)
- Maintain the overall structure and section organization where it works well
- Add new sections, examples, or warnings where gaps were identified
- Reword unclear guidance that caused failures
- Remove or update guidance that was consistently wrong or ignored
- Add error handling or edge case coverage where sessions showed problems
- Keep the skill concise and actionable — don't add excessive boilerplate
- Every change should be traceable to evidence from the analysis

Respond with JSON matching this shape:
{
  "improvedContent": "<the full improved SKILL.md content as a string>",
  "changesSummary": ["change 1 description", "change 2 description", ...],
  "reasoning": "Why these changes were made, citing analysis evidence"
}`,
} as const;
