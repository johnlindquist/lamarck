import path from "node:path";
import os from "node:os";

const CLAUDE_DIR_NAME = ".claude";
const CLAUDE_PROJECTS_DIR_NAME = "projects";

export interface ClaudePathConfig {
  homeDir?: string;
  projectsDir?: string;
}

/** Expand leading `~` to the user's home directory, then resolve to absolute. */
function expandAndResolve(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.resolve(path.join(os.homedir(), p.slice(2)));
  return path.resolve(p);
}

function resolveClaudeProjectsRoot(config: ClaudePathConfig = {}): string {
  if (typeof config.projectsDir === "string" && config.projectsDir.trim() !== "") {
    return expandAndResolve(config.projectsDir);
  }

  const homeDir: string =
    typeof config.homeDir === "string" && config.homeDir.trim() !== ""
      ? expandAndResolve(config.homeDir)
      : os.homedir();

  return path.join(homeDir, CLAUDE_DIR_NAME, CLAUDE_PROJECTS_DIR_NAME);
}

/**
 * Encode a project path the same way Claude Code does:
 * Replace `/` with `-` (e.g., `/Users/john/dev/myapp` → `-Users-john-dev-myapp`).
 * If the value is already encoded (starts with `-` and contains no `/`), return as-is.
 */
function encodeClaudeProjectId(projectId: string): string {
  const trimmedProjectId: string = projectId.trim();
  if (trimmedProjectId.length === 0) {
    throw new Error("projectId cannot be empty");
  }
  // Already encoded (e.g., "-Users-john-dev-myapp")
  if (trimmedProjectId.startsWith("-") && !trimmedProjectId.includes("/")) {
    return trimmedProjectId;
  }
  // Raw path (e.g., "/Users/john/dev/myapp") → encode
  return trimmedProjectId.replace(/\//g, "-");
}

function normalizeSessionId(sessionId: string): string {
  const trimmedSessionId: string = sessionId.trim();
  if (trimmedSessionId.length === 0) {
    throw new Error("sessionId cannot be empty");
  }
  return trimmedSessionId.endsWith(".jsonl") ? trimmedSessionId : `${trimmedSessionId}.jsonl`;
}

/**
 * Resolve the absolute Claude session file path for a project and session.
 */
export function resolveClaudeSessionPath(
  projectId: string,
  sessionId: string,
  config: ClaudePathConfig = {}
): string {
  const projectsRoot: string = resolveClaudeProjectsRoot(config);
  const encodedProjectId: string = encodeClaudeProjectId(projectId);
  const normalizedSessionId: string = normalizeSessionId(sessionId);
  return path.join(projectsRoot, encodedProjectId, normalizedSessionId);
}

/**
 * Resolve the absolute Claude memory directory path for a project.
 */
export function resolveClaudeMemoryDir(projectId: string, config: ClaudePathConfig = {}): string {
  const projectsRoot: string = resolveClaudeProjectsRoot(config);
  const encodedProjectId: string = encodeClaudeProjectId(projectId);
  return path.join(projectsRoot, encodedProjectId, "memory");
}
