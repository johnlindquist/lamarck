import fs from "node:fs/promises";
import path from "node:path";
import { getActiveBullets } from "./playbook.js";
import { getEffectiveScore } from "./scoring.js";
import type { Playbook, PlaybookBullet } from "./types.js";
import type { ImproveConfig } from "./config.js";
import { resolveClaudeMemoryDir } from "./paths.js";

const BEGIN_MARKER = "<!-- BEGIN CM AUTO-GENERATED -->";
const END_MARKER = "<!-- END CM AUTO-GENERATED -->";

const CLAUDE_TOPIC_KEYS = [
  "workflow",
  "tooling",
  "debugging",
  "repo_conventions",
  "preferences",
  "pitfalls",
] as const;

type ClaudeTopicKey = (typeof CLAUDE_TOPIC_KEYS)[number];

const PROVEN_MATURITY = new Set(["proven", "established"]);

interface SortedBullet {
  bullet: PlaybookBullet;
  score: number;
}

export interface ClaudeMemoryExportResult {
  memoryDir: string;
  memoryFilePath: string;
  topicFilePaths: Record<ClaudeTopicKey, string>;
  maxItemsPerSection: number;
}

function normalizeCategoryKey(category: string): string {
  return category.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function topicLabel(topicKey: ClaudeTopicKey): string {
  return topicKey.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

function compactBulletContent(content: string): string {
  return content.replace(/\s+/g, " ").trim();
}

function countLines(content: string): number {
  if (!content) return 0;
  return content.split(/\r?\n/).length;
}

function isPitfallBullet(bullet: PlaybookBullet): boolean {
  if (bullet.type === "anti-pattern" || bullet.kind === "anti_pattern" || bullet.isNegative) {
    return true;
  }
  return normalizeCategoryKey(bullet.category) === "pitfalls";
}

function isClaudeTopicKey(value: string): value is ClaudeTopicKey {
  return (CLAUDE_TOPIC_KEYS as readonly string[]).includes(value);
}

function resolveTopicKey(bullet: PlaybookBullet): ClaudeTopicKey {
  if (isPitfallBullet(bullet)) return "pitfalls";

  const normalized = normalizeCategoryKey(bullet.category);
  if (isClaudeTopicKey(normalized)) return normalized;

  return "workflow";
}

function getTopicFileName(topicKey: ClaudeTopicKey): string {
  return `${topicKey}.md`;
}

function joinLines(lines: string[]): string {
  return lines.join("\n").replace(/\s+$/, "");
}

function renderBulletList(
  bullets: SortedBullet[],
  options: { maxItems?: number; prefix?: string }
): string[] {
  const maxItems =
    typeof options.maxItems === "number" && options.maxItems >= 0
      ? options.maxItems
      : bullets.length;
  const prefix = options.prefix ?? "";

  const selected = bullets.slice(0, maxItems);
  if (selected.length === 0) {
    return ["- None yet."];
  }

  return selected.map(({ bullet }) => {
    const compactContent = compactBulletContent(bullet.content);
    const normalizedContent =
      prefix === "AVOID: " ? compactContent.replace(/^AVOID:\s*/i, "") : compactContent;
    return `- ${prefix}${normalizedContent}`;
  });
}

function buildMemoryBody(
  topicFileNames: Record<ClaudeTopicKey, string>,
  workingAgreement: SortedBullet[],
  gotchas: SortedBullet[],
  repoConventions: SortedBullet[],
  debugAndToolRecipes: SortedBullet[],
  maxItemsPerSection: number
): string {
  const lines: string[] = [];
  lines.push("# Claude Memory");
  lines.push("");
  lines.push("## Working Agreement");
  lines.push(...renderBulletList(workingAgreement, { maxItems: maxItemsPerSection }));
  lines.push("");
  lines.push("## Gotchas");
  lines.push(...renderBulletList(gotchas, { maxItems: maxItemsPerSection, prefix: "AVOID: " }));
  lines.push("");
  lines.push("## Repo Conventions");
  lines.push(...renderBulletList(repoConventions, { maxItems: maxItemsPerSection }));
  lines.push("");
  lines.push("## Debug & Tool Recipes");
  lines.push(...renderBulletList(debugAndToolRecipes, { maxItems: maxItemsPerSection }));
  lines.push("");
  lines.push("## Topic files");
  for (const topicKey of CLAUDE_TOPIC_KEYS) {
    const fileName = topicFileNames[topicKey];
    lines.push(`- [${topicLabel(topicKey)}](./${fileName})`);
  }

  return joinLines(lines);
}

function buildTopicBody(topicKey: ClaudeTopicKey, bullets: SortedBullet[]): string {
  const proven = bullets.filter(({ bullet }) => PROVEN_MATURITY.has(bullet.maturity));
  const candidate = bullets.filter(({ bullet }) => !PROVEN_MATURITY.has(bullet.maturity));

  const lines: string[] = [];
  lines.push(`# ${topicLabel(topicKey)}`);
  lines.push("");
  lines.push("## Proven");
  lines.push(...renderBulletList(proven, {}));
  lines.push("");
  lines.push("## Candidate");
  lines.push(...renderBulletList(candidate, {}));

  return joinLines(lines);
}

function renderGeneratedBlock(generatedBody: string): string {
  return `${BEGIN_MARKER}\n${generatedBody}\n${END_MARKER}`;
}

function replaceManagedBlock(existingContent: string | null, generatedBody: string): string {
  const generatedBlock = renderGeneratedBlock(generatedBody);
  if (!existingContent || existingContent.trim().length === 0) {
    return `${generatedBlock}\n`;
  }

  const beginIndex = existingContent.indexOf(BEGIN_MARKER);
  const endIndex = existingContent.indexOf(END_MARKER);

  if (beginIndex >= 0 && endIndex >= 0 && endIndex > beginIndex) {
    const before = existingContent.slice(0, beginIndex).replace(/\s*$/, "");
    const after = existingContent.slice(endIndex + END_MARKER.length).replace(/^\s*/, "");

    if (before.length > 0 && after.length > 0) {
      return `${before}\n\n${generatedBlock}\n\n${after}\n`;
    }
    if (before.length > 0) {
      return `${before}\n\n${generatedBlock}\n`;
    }
    if (after.length > 0) {
      return `${generatedBlock}\n\n${after}\n`;
    }
    return `${generatedBlock}\n`;
  }

  return `${existingContent.trimEnd()}\n\n${generatedBlock}\n`;
}

async function writeManagedFile(filePath: string, generatedBody: string): Promise<void> {
  let existing: string | null = null;
  try {
    existing = await fs.readFile(filePath, "utf8");
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }

  const nextContent = replaceManagedBlock(existing, generatedBody);
  await fs.writeFile(filePath, nextContent, "utf8");
}

function getMaturityRank(maturity: string): number {
  switch (maturity) {
    case "proven":
      return 3;
    case "established":
      return 2;
    case "candidate":
      return 1;
    default:
      return 0;
  }
}

function compareSortedBullets(a: SortedBullet, b: SortedBullet): number {
  if (a.bullet.pinned !== b.bullet.pinned) {
    return a.bullet.pinned ? -1 : 1;
  }

  const maturityDiff = getMaturityRank(b.bullet.maturity) - getMaturityRank(a.bullet.maturity);
  if (maturityDiff !== 0) return maturityDiff;

  if (b.score !== a.score) return b.score - a.score;

  const parsedAUpdatedAt = Date.parse(a.bullet.updatedAt);
  const parsedBUpdatedAt = Date.parse(b.bullet.updatedAt);
  const aUpdatedAt = Number.isNaN(parsedAUpdatedAt) ? 0 : parsedAUpdatedAt;
  const bUpdatedAt = Number.isNaN(parsedBUpdatedAt) ? 0 : parsedBUpdatedAt;
  if (bUpdatedAt !== aUpdatedAt) return bUpdatedAt - aUpdatedAt;

  return a.bullet.id.localeCompare(b.bullet.id);
}

function scoreAndSortBullets(playbook: Playbook, config: ImproveConfig): SortedBullet[] {
  const active = getActiveBullets(playbook)
    .filter((bullet) => !(bullet.tags ?? []).includes("no_claude_memory"));
  return active
    .map((bullet) => ({ bullet, score: getEffectiveScore(bullet, config) }))
    .sort(compareSortedBullets);
}

function groupBulletsByTopic(
  sortedBullets: SortedBullet[]
): Record<ClaudeTopicKey, SortedBullet[]> {
  const grouped = {
    workflow: [],
    tooling: [],
    debugging: [],
    repo_conventions: [],
    preferences: [],
    pitfalls: [],
  } as Record<ClaudeTopicKey, SortedBullet[]>;

  for (const scored of sortedBullets) {
    const topicKey = resolveTopicKey(scored.bullet);
    grouped[topicKey].push(scored);
  }

  return grouped;
}

export async function exportClaudeMemory(
  playbook: Playbook,
  projectId: string,
  config: ImproveConfig
): Promise<ClaudeMemoryExportResult> {
  const sortedBullets = scoreAndSortBullets(playbook, config);
  const grouped = groupBulletsByTopic(sortedBullets);

  const workingAgreement = [...grouped.preferences, ...grouped.workflow]
    .filter(({ bullet }) => bullet.pinned)
    .sort(compareSortedBullets);
  const gotchas = grouped.pitfalls;
  const repoConventions = grouped.repo_conventions;
  const debugAndToolRecipes = [...grouped.tooling, ...grouped.debugging].sort(compareSortedBullets);

  const topicFileNames = {
    workflow: getTopicFileName("workflow"),
    tooling: getTopicFileName("tooling"),
    debugging: getTopicFileName("debugging"),
    repo_conventions: getTopicFileName("repo_conventions"),
    preferences: getTopicFileName("preferences"),
    pitfalls: getTopicFileName("pitfalls"),
  } as Record<ClaudeTopicKey, string>;

  const memoryDir = resolveClaudeMemoryDir(projectId, {
    homeDir: config.claudeHomeDir,
    projectsDir: config.claudeProjectsDir,
  });
  await fs.mkdir(memoryDir, { recursive: true });

  const maxMemoryLines = config.maxMemoryLines;
  let maxItemsPerSection = Math.max(
    workingAgreement.length,
    gotchas.length,
    repoConventions.length,
    debugAndToolRecipes.length,
    1
  );
  let memoryBody = buildMemoryBody(
    topicFileNames,
    workingAgreement,
    gotchas,
    repoConventions,
    debugAndToolRecipes,
    maxItemsPerSection
  );

  while (maxItemsPerSection > 0 && countLines(memoryBody) > maxMemoryLines) {
    maxItemsPerSection -= 1;
    memoryBody = buildMemoryBody(
      topicFileNames,
      workingAgreement,
      gotchas,
      repoConventions,
      debugAndToolRecipes,
      maxItemsPerSection
    );
  }

  if (countLines(memoryBody) > maxMemoryLines) {
    memoryBody = memoryBody
      .split(/\r?\n/)
      .slice(0, maxMemoryLines)
      .join("\n");
  }

  const memoryFileName = config.memoryFileName || "MEMORY.md";
  const memoryFilePath = path.join(memoryDir, memoryFileName);
  await writeManagedFile(memoryFilePath, memoryBody);

  const topicFilePaths = {
    workflow: path.join(memoryDir, topicFileNames.workflow),
    tooling: path.join(memoryDir, topicFileNames.tooling),
    debugging: path.join(memoryDir, topicFileNames.debugging),
    repo_conventions: path.join(memoryDir, topicFileNames.repo_conventions),
    preferences: path.join(memoryDir, topicFileNames.preferences),
    pitfalls: path.join(memoryDir, topicFileNames.pitfalls),
  } as Record<ClaudeTopicKey, string>;

  for (const topicKey of CLAUDE_TOPIC_KEYS) {
    const topicBody = buildTopicBody(topicKey, grouped[topicKey]);
    await writeManagedFile(topicFilePaths[topicKey], topicBody);
  }

  return {
    memoryDir,
    memoryFilePath,
    topicFilePaths,
    maxItemsPerSection,
  };
}
