import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execSync } from "node:child_process";
import type { ImproveConfig } from "./config.js";
import { readHistoryEntries } from "./history.js";
import { resolveClaudeSessionPath } from "./paths.js";
import { log } from "./utils.js";

export interface DiscoveredSkillSession {
  sessionId: string;
  projectId: string;
  sessionPath: string;
  timestamp: string;
  display?: string;
  source: "history" | "grep";
}

export interface DiscoverOptions {
  skillName: string;
  config: ImproveConfig;
  deep?: boolean;
}

/**
 * Phase 1: Scan history.jsonl for sessions that invoked a skill.
 * The `display` field contains the user's message, which starts with `/skill-name`
 * when a skill is invoked.
 */
function discoverFromHistory(
  skillName: string,
  config: ImproveConfig
): DiscoveredSkillSession[] {
  const entries = readHistoryEntries(config.claudeHistoryPath);
  const pattern = `/${skillName}`;
  const results: DiscoveredSkillSession[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    if (!entry.display.startsWith(pattern)) continue;

    // Ensure it's an exact skill name match (not a prefix of another skill)
    const charAfter = entry.display[pattern.length];
    if (charAfter !== undefined && charAfter !== " " && charAfter !== "\n") continue;

    const key = `${entry.project}::${entry.sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const sessionPath = resolveClaudeSessionPath(entry.project, entry.sessionId, {
      homeDir: config.claudeHomeDir,
      projectsDir: config.claudeProjectsDir,
    });

    if (!fs.existsSync(sessionPath)) continue;

    results.push({
      sessionId: entry.sessionId,
      projectId: entry.project,
      sessionPath,
      timestamp: entry.timestamp,
      display: entry.display,
      source: "history",
    });
  }

  return results;
}

/**
 * Phase 2: Grep through session JSONL files for `<command-name>/skill-name</command-name>`.
 * Slower but catches sessions not indexed in history.jsonl.
 */
function discoverFromGrep(
  skillName: string,
  config: ImproveConfig,
  existingKeys: Set<string>
): DiscoveredSkillSession[] {
  const projectsDir = path.resolve(
    config.claudeProjectsDir.startsWith("~")
      ? path.join(os.homedir(), config.claudeProjectsDir.slice(2))
      : config.claudeProjectsDir
  );

  if (!fs.existsSync(projectsDir)) return [];

  const searchPattern = `command-name>/${skillName}<`;
  let grepOutput: string;

  try {
    grepOutput = execSync(
      `grep -rl "${searchPattern}" "${projectsDir}" --include="*.jsonl" 2>/dev/null || true`,
      { encoding: "utf-8", maxBuffer: 10 * 1024 * 1024, timeout: 30_000 }
    ).trim();
  } catch {
    return [];
  }

  if (!grepOutput) return [];

  const results: DiscoveredSkillSession[] = [];
  const lines = grepOutput.split("\n").filter(Boolean);

  for (const filePath of lines) {
    // Parse path: .../projects/{encodedProjectId}/{sessionId}.jsonl
    const relative = path.relative(projectsDir, filePath);
    const parts = relative.split(path.sep);
    if (parts.length < 2) continue;

    const encodedProjectId = parts[0];
    const fileName = parts[parts.length - 1];

    // Skip subagent sessions
    if (parts.includes("subagents")) continue;

    const sessionId = fileName.replace(/\.jsonl$/, "");

    // Decode project ID: -Users-john-dev-myapp → /Users/john/dev/myapp
    const projectId = encodedProjectId.startsWith("-")
      ? encodedProjectId.replace(/-/g, "/")
      : encodedProjectId;

    const key = `${projectId}::${sessionId}`;
    if (existingKeys.has(key)) continue;

    // Get file mtime as timestamp
    let timestamp: string;
    try {
      const stat = fs.statSync(filePath);
      timestamp = new Date(stat.mtimeMs).toISOString();
    } catch {
      timestamp = new Date().toISOString();
    }

    results.push({
      sessionId,
      projectId,
      sessionPath: filePath,
      timestamp,
      source: "grep",
    });
  }

  return results;
}

/**
 * Discover all sessions that used a specific skill.
 *
 * Phase 1 (always): Scan history.jsonl for /skill-name invocations.
 * Phase 2 (if deep=true): Grep session files for <command-name> tags.
 */
export async function discoverSkillSessions(
  opts: DiscoverOptions
): Promise<DiscoveredSkillSession[]> {
  const { skillName, config, deep } = opts;

  log(`state=discover_start skill=${skillName} deep=${!!deep}`, true);

  // Phase 1: History-based discovery
  const historyResults = discoverFromHistory(skillName, config);
  log(`state=discover_history found=${historyResults.length}`, true);

  const existingKeys = new Set(
    historyResults.map((s) => `${s.projectId}::${s.sessionId}`)
  );

  // Phase 2: Grep-based discovery (optional)
  let grepResults: DiscoveredSkillSession[] = [];
  if (deep) {
    grepResults = discoverFromGrep(skillName, config, existingKeys);
    log(`state=discover_grep found=${grepResults.length}`, true);
  }

  const all = [...historyResults, ...grepResults];

  // Sort by timestamp descending (most recent first)
  all.sort((a, b) => {
    const ta = Date.parse(a.timestamp);
    const tb = Date.parse(b.timestamp);
    if (!Number.isFinite(ta)) return 1;
    if (!Number.isFinite(tb)) return -1;
    return tb - ta;
  });

  log(`state=discover_done total=${all.length}`, true);
  return all;
}
