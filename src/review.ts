import * as clack from "@clack/prompts";
import type { Playbook, PlaybookDelta } from "./types.js";
import type { ImproveConfig } from "./config.js";

// ============================================================================
// Types
// ============================================================================

export type ReviewDestination = "memory" | "local" | "clipboard" | "stdout" | "playbook_only";

export interface ReviewOptions {
  enabled: boolean;
  defaultDestination?: ReviewDestination;
  localPath?: string;
}

export interface LearningCandidate {
  index: number;
  delta: PlaybookDelta;
  category: string;
  content: string;
  reason?: string;
  deltaType: PlaybookDelta["type"];
}

export interface LearningDecision {
  index: number;
  keep: boolean;
  destination: ReviewDestination;
}

export interface ReviewResult {
  /** Deltas to apply to the playbook */
  deltasToApply: PlaybookDelta[];
  /** Whether to export to Claude memory */
  shouldExportMemory: boolean;
  /** Outputs by destination */
  outputs: {
    local?: { path: string; markdown: string };
    clipboard?: { markdown: string };
    stdout?: { markdown: string };
  };
}

// ============================================================================
// Helpers
// ============================================================================

const DELTA_ICONS: Record<string, string> = {
  add: "+",
  replace: "~",
  merge: "*",
  deprecate: "x",
  helpful: "^",
  harmful: "!",
};

function getDeltaContent(delta: PlaybookDelta): string {
  switch (delta.type) {
    case "add":
      return delta.bullet.content;
    case "replace":
      return delta.newContent;
    case "merge":
      return delta.mergedContent;
    case "deprecate":
      return `Deprecate: ${delta.reason}`;
    case "helpful":
      return `Reinforce bullet ${delta.bulletId}`;
    case "harmful":
      return `Flag bullet ${delta.bulletId}: ${delta.context ?? delta.reason ?? ""}`;
  }
}

function getDeltaCategory(delta: PlaybookDelta): string {
  if (delta.type === "add") return delta.bullet.category ?? "uncategorized";
  return "feedback";
}

function getDeltaReason(delta: PlaybookDelta): string | undefined {
  if (delta.type === "add") return delta.reason;
  if (delta.type === "replace") return delta.reason;
  if (delta.type === "merge") return delta.reason;
  if (delta.type === "deprecate") return delta.reason;
  if (delta.type === "harmful") return delta.context;
  return undefined;
}

function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen - 1) + "…";
}

function buildCandidates(deltas: PlaybookDelta[]): LearningCandidate[] {
  return deltas.map((delta, index) => ({
    index,
    delta,
    category: getDeltaCategory(delta),
    content: getDeltaContent(delta),
    reason: getDeltaReason(delta),
    deltaType: delta.type,
  }));
}

function groupByCategory(candidates: LearningCandidate[]): Record<string, LearningCandidate[]> {
  const groups: Record<string, LearningCandidate[]> = {};
  for (const c of candidates) {
    const key = c.category;
    if (!groups[key]) groups[key] = [];
    groups[key].push(c);
  }
  return groups;
}

function categoryLabel(key: string): string {
  return key.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function renderMarkdown(
  items: Array<{ category: string; content: string; reason?: string }>,
  opts: { includeContext: boolean; title?: string }
): string {
  const lines: string[] = [];
  if (opts.title) lines.push(`## ${opts.title}`, "");

  const grouped: Record<string, typeof items> = {};
  for (const item of items) {
    const key = item.category;
    if (!grouped[key]) grouped[key] = [];
    grouped[key].push(item);
  }

  for (const [category, entries] of Object.entries(grouped)) {
    lines.push(`### ${categoryLabel(category)}`);
    for (const entry of entries) {
      lines.push(`- ${entry.content}`);
      if (opts.includeContext && entry.reason) {
        lines.push(`  - Reason: ${entry.reason}`);
      }
    }
    lines.push("");
  }

  return lines.join("\n");
}

// ============================================================================
// Interactive review
// ============================================================================

export function isInteractive(): boolean {
  return (
    Boolean(process.stdin.isTTY) &&
    Boolean(process.stdout.isTTY) &&
    !process.env.CI
  );
}

export async function reviewLearnings(
  projectId: string,
  acceptedDeltas: PlaybookDelta[],
  _playbook: Playbook,
  _config: ImproveConfig,
  reviewOpts: ReviewOptions
): Promise<ReviewResult> {
  const candidates = buildCandidates(acceptedDeltas);

  if (candidates.length === 0) {
    clack.log.info("No learnings to review.");
    return {
      deltasToApply: [],
      shouldExportMemory: false,
      outputs: {},
    };
  }

  // --- Screen 1: Multi-select learnings grouped by category ---
  const grouped = groupByCategory(candidates);
  const groupedOptions: Record<string, Array<{ value: number; label: string; hint?: string }>> = {};
  for (const [category, items] of Object.entries(grouped)) {
    groupedOptions[categoryLabel(category)] = items.map((c) => ({
      value: c.index,
      label: `${DELTA_ICONS[c.deltaType] ?? "?"} (${c.category}) ${truncate(c.content, 80)}`,
      hint: c.reason ? truncate(c.reason, 60) : undefined,
    }));
  }

  const selectedIndices = await clack.groupMultiselect({
    message: "Select learnings to keep (space to toggle, enter to continue)",
    options: groupedOptions,
    required: false,
  });

  if (clack.isCancel(selectedIndices)) {
    clack.cancel("Review cancelled.");
    return { deltasToApply: [], shouldExportMemory: false, outputs: {} };
  }

  const selectedSet = new Set(selectedIndices as number[]);
  const selected = candidates.filter((c) => selectedSet.has(c.index));

  if (selected.length === 0) {
    clack.log.info("No learnings selected.");
    return { deltasToApply: [], shouldExportMemory: false, outputs: {} };
  }

  clack.log.success(`Selected ${selected.length} learning${selected.length === 1 ? "" : "s"}`);

  // --- Screen 2: Default destination ---
  const defaultDest = await clack.select<ReviewDestination>({
    message: "Default destination for selected learnings",
    options: [
      { value: "memory", label: "memory", hint: "Write to project MEMORY.md" },
      { value: "local", label: "local", hint: "Write to a local file" },
      { value: "clipboard", label: "clipboard", hint: "Copy to system clipboard" },
      { value: "stdout", label: "stdout", hint: "Print to terminal" },
      { value: "playbook_only", label: "playbook only", hint: "Save to playbook, skip MEMORY.md" },
    ],
  });

  if (clack.isCancel(defaultDest)) {
    clack.cancel("Review cancelled.");
    return { deltasToApply: [], shouldExportMemory: false, outputs: {} };
  }

  let localPath = reviewOpts.localPath ?? "./LEARNINGS.md";
  if (defaultDest === "local") {
    const pathResult = await clack.text({
      message: "Local output path",
      defaultValue: localPath,
      placeholder: localPath,
    });
    if (clack.isCancel(pathResult)) {
      clack.cancel("Review cancelled.");
      return { deltasToApply: [], shouldExportMemory: false, outputs: {} };
    }
    localPath = pathResult;
  }

  // --- Screen 3: Per-learning preview + destination override ---
  const decisions: LearningDecision[] = [];
  let applyToAll = false;
  let bulkDestination: ReviewDestination = defaultDest;

  for (let i = 0; i < selected.length; i++) {
    const candidate = selected[i];

    const previewLines = [
      `Category: ${categoryLabel(candidate.category)}`,
      `Type: ${candidate.deltaType}`,
      "",
      candidate.content,
    ];
    if (candidate.reason) {
      previewLines.push("", `Reason: ${candidate.reason}`);
    }

    clack.note(previewLines.join("\n"), `Learning ${i + 1} / ${selected.length}`);

    if (applyToAll) {
      decisions.push({ index: candidate.index, keep: true, destination: bulkDestination });
      continue;
    }

    const keep = await clack.confirm({
      message: "Keep this learning?",
      initialValue: true,
    });

    if (clack.isCancel(keep)) {
      clack.cancel("Review cancelled.");
      return { deltasToApply: [], shouldExportMemory: false, outputs: {} };
    }

    if (!keep) {
      decisions.push({ index: candidate.index, keep: false, destination: defaultDest });
      continue;
    }

    const dest = await clack.select<ReviewDestination>({
      message: `Destination (default: ${defaultDest})`,
      initialValue: defaultDest,
      options: [
        { value: "memory", label: "memory" },
        { value: "local", label: "local" },
        { value: "clipboard", label: "clipboard" },
        { value: "stdout", label: "stdout" },
        { value: "playbook_only", label: "playbook only" },
      ],
    });

    if (clack.isCancel(dest)) {
      clack.cancel("Review cancelled.");
      return { deltasToApply: [], shouldExportMemory: false, outputs: {} };
    }

    if (dest === "local" && defaultDest !== "local") {
      const pathResult = await clack.text({
        message: "Local output path",
        defaultValue: localPath,
        placeholder: localPath,
      });
      if (!clack.isCancel(pathResult)) {
        localPath = pathResult;
      }
    }

    decisions.push({ index: candidate.index, keep: true, destination: dest });

    // Offer bulk shortcut if more than 2 remaining
    if (i < selected.length - 2) {
      const bulk = await clack.confirm({
        message: `Apply "${dest}" to all remaining?`,
        initialValue: false,
      });
      if (!clack.isCancel(bulk) && bulk) {
        applyToAll = true;
        bulkDestination = dest;
      }
    }
  }

  const kept = decisions.filter((d) => d.keep);
  const keptSet = new Set(kept.map((d) => d.index));

  // --- Screen 4: Summary + confirmation ---
  const destCounts: Record<string, number> = {};
  for (const d of kept) {
    destCounts[d.destination] = (destCounts[d.destination] ?? 0) + 1;
  }

  const summaryLines = [`Will apply: ${kept.length} learning${kept.length === 1 ? "" : "s"}`];
  for (const [dest, count] of Object.entries(destCounts)) {
    const extra = dest === "local" ? ` (${localPath})` : "";
    summaryLines.push(`  ${dest}${extra}: ${count}`);
  }

  clack.note(summaryLines.join("\n"), "Summary");

  const proceed = await clack.confirm({
    message: "Proceed with write?",
    initialValue: true,
  });

  if (clack.isCancel(proceed) || !proceed) {
    clack.cancel("Review cancelled.");
    return { deltasToApply: [], shouldExportMemory: false, outputs: {} };
  }

  // --- Build result ---
  const deltasToApply = candidates
    .filter((c) => keptSet.has(c.index))
    .map((c) => {
      const decision = kept.find((d) => d.index === c.index)!;
      const delta = c.delta;

      // Tag non-memory bullets so export.ts can filter them
      if (decision.destination !== "memory" && delta.type === "add") {
        if (!delta.bullet.tags) delta.bullet.tags = [];
        if (!delta.bullet.tags.includes("no_claude_memory")) {
          delta.bullet.tags.push("no_claude_memory");
        }
      }

      return delta;
    });

  const shouldExportMemory = kept.some((d) => d.destination === "memory");

  const outputs: ReviewResult["outputs"] = {};

  // Build markdown for non-memory destinations
  const localItems = kept
    .filter((d) => d.destination === "local")
    .map((d) => candidates.find((c) => c.index === d.index)!)
    .map((c) => ({ category: c.category, content: c.content, reason: c.reason }));

  if (localItems.length > 0) {
    const title = `Learnings (${new Date().toISOString().split("T")[0]}) — ${projectId}`;
    outputs.local = {
      path: localPath,
      markdown: renderMarkdown(localItems, { includeContext: true, title }),
    };
  }

  const clipboardItems = kept
    .filter((d) => d.destination === "clipboard")
    .map((d) => candidates.find((c) => c.index === d.index)!)
    .map((c) => ({ category: c.category, content: c.content, reason: c.reason }));

  if (clipboardItems.length > 0) {
    outputs.clipboard = {
      markdown: renderMarkdown(clipboardItems, { includeContext: false }),
    };
  }

  const stdoutItems = kept
    .filter((d) => d.destination === "stdout")
    .map((d) => candidates.find((c) => c.index === d.index)!)
    .map((c) => ({ category: c.category, content: c.content, reason: c.reason }));

  if (stdoutItems.length > 0) {
    outputs.stdout = {
      markdown: renderMarkdown(stdoutItems, { includeContext: true }),
    };
  }

  return { deltasToApply, shouldExportMemory, outputs };
}
