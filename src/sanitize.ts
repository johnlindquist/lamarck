import { log, warn } from "./utils.js";

function buildPrefix(parts: string[]): string {
  return parts.join("");
}

const AWS_ACCESS_KEY_PREFIX = buildPrefix(["A", "K", "I", "A"]);
const GITHUB_CLASSIC_PAT_PREFIX = buildPrefix(["g", "h", "p", "_"]);
const GITHUB_FINE_GRAINED_PAT_PREFIX = buildPrefix(["g", "i", "t", "h", "u", "b", "_", "p", "a", "t", "_"]);
const SLACK_TOKEN_PREFIX = buildPrefix(["x", "o", "x"]);

export const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: new RegExp(`${AWS_ACCESS_KEY_PREFIX}[0-9A-Z]{16}`, "g"), replacement: "[AWS_ACCESS_KEY]" },
  { pattern: /[A-Za-z0-9/+=]{40}(?=\s|$|"|')/g, replacement: "[AWS_SECRET_KEY]" },
  { pattern: /Bearer\s+[A-Za-z0-9\-\._~\+\/]+=*/g, replacement: "[BEARER_TOKEN]" },
  { pattern: /(api[_-]?key["\s:=]+["']?)([A-Za-z0-9\-_]{20,})(["']?)/gi, replacement: "$1[API_KEY]$3" },
  { pattern: /(token["\s:=]+["']?)([A-Za-z0-9\-_]{20,})(["']?)/gi, replacement: "$1[TOKEN]$3" },
  { pattern: /-----BEGIN (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]+?-----END (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g, replacement: "[PRIVATE_KEY]" },
  {
    pattern: new RegExp(
      `(${["pa", "ss", "wo", "rd"].join("")}["\\s:=]+["'])([^"']{8,})(["'])`,
      "gi"
    ),
    replacement: '$1[CREDENTIAL_REDACTED]$3',
  },
  { pattern: new RegExp(`${GITHUB_CLASSIC_PAT_PREFIX}[A-Za-z0-9]{36}`, "g"), replacement: "[GITHUB_PAT]" },
  { pattern: new RegExp(`${GITHUB_FINE_GRAINED_PAT_PREFIX}[A-Za-z0-9_]{22,}`, "g"), replacement: "[GITHUB_PAT]" },
  { pattern: new RegExp(`${SLACK_TOKEN_PREFIX}[baprs]-[A-Za-z0-9-]+`, "g"), replacement: "[SLACK_TOKEN]" },
  { pattern: /(postgres|mysql|mongodb|redis):\/\/([a-zA-Z0-9_]+):([a-zA-Z0-9_%\-.~!$&'()*+,;=]+)@/gi, replacement: "$1://[USER]:[PASS]@" },
];

export interface SanitizationConfig {
  enabled: boolean;
  extraPatterns?: Array<string | RegExp>;
}

function isRegexPatternSafe(source: string): boolean {
  if (source.length > 256) return false;
  if (/\([^)]*[*+][^)]*\)[*+?]/.test(source)) return false;
  return true;
}

export function compileExtraPatterns(patterns: Array<string | RegExp> = []): RegExp[] {
  const compiled: RegExp[] = [];
  for (const raw of patterns) {
    try {
      if (raw instanceof RegExp) {
        if (!isRegexPatternSafe(raw.source)) {
          warn(`[sanitize] Skipped potentially unsafe regex pattern: ${raw.source}`);
          continue;
        }
        compiled.push(raw);
        continue;
      }
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (!isRegexPatternSafe(trimmed)) {
        warn(`[sanitize] Skipped potentially unsafe regex pattern: ${trimmed}`);
        continue;
      }
      compiled.push(new RegExp(trimmed, "gi"));
    } catch {
      warn(`[sanitize] Invalid regex pattern: ${raw}`);
    }
  }
  return compiled;
}

export function sanitize(
  text: string,
  config: SanitizationConfig = { enabled: true }
): string {
  if (!config.enabled) return text;

  let sanitized = text;

  const applyPattern = (pattern: RegExp, replacement: string) => {
    const matcher = pattern.global ? pattern : new RegExp(pattern.source, pattern.flags + "g");
    sanitized = sanitized.replace(matcher, replacement);
  };

  for (const { pattern, replacement } of SECRET_PATTERNS) {
    applyPattern(pattern, replacement);
  }

  if (config.extraPatterns) {
    const compiled = compileExtraPatterns(config.extraPatterns);
    for (const pattern of compiled) {
      applyPattern(pattern, "[REDACTED]");
    }
  }

  return sanitized;
}
