# claude-code-improve

Automatically learns from your Claude Code conversation history and writes what it discovers into `MEMORY.md` files that get loaded into future sessions. Run it once, on a cron, or as a post-conversation hook — it tracks what it's already processed so it never re-scans the same sessions.

## How it works

```
Claude Code sessions (.jsonl)
        │
        ▼
┌─────────────────────┐
│  Incremental scan   │  Reads only new lines from ~/.claude/history.jsonl
│  (byte-offset cursor)│  using inode + offset tracking
└──────────┬──────────┘
           ▼
┌─────────────────────┐
│  Per-project queue   │  Discovered sessions queued for processing
│  with retry tracking │  Failed sessions retry on next run
└──────────┬──────────┘
           ▼
┌─────────────────────┐
│  LLM reflection      │  Claude extracts diary entries from transcripts:
│  (diary + deltas)    │  accomplishments, decisions, preferences, pitfalls
└──────────┬──────────┘
           ▼
┌─────────────────────┐
│  Quality gates       │  Similarity dedup, content filtering,
│                      │  category quotas, minimum scores
└──────────┬──────────┘
           ▼
┌─────────────────────┐
│  Playbook curation   │  Add, merge, deprecate, promote/demote bullets
│                      │  with conflict detection
└──────────┬──────────┘
           ▼
┌─────────────────────┐
│  MEMORY.md export    │  Writes to each project's memory/ directory
│                      │  + topic files (workflow, pitfalls, etc.)
└─────────────────────┘
```

Each "bullet" in the playbook has a maturity lifecycle: **candidate** → **established** → **proven** → **deprecated**. Feedback (helpful/harmful counts) decays exponentially over time (90-day half-life), so recent learnings matter more.

## Installation

```bash
# Clone and build
git clone <repo-url>
cd claude-code-improve
npm install
npm run build

# Link globally (optional)
npm link
```

Requires Node.js >= 18 and a working `claude` CLI (used for LLM reflection calls).

## Usage

### Zero-arg default (recommended)

```bash
claude-improve
```

On first run, bootstraps from the last 14 days of history, picks the highest-signal sessions, and processes them. On subsequent runs, only processes new conversations since the last run.

### Dry run (preview without writing)

```bash
claude-improve --dry-run --verbose
```

Shows what deltas would be generated and which MEMORY.md files would be updated, without actually writing anything. The `--verbose` flag adds detailed progress logging.

### Single project

```bash
claude-improve --project ~/dev/my-app
```

Only processes sessions for a specific project.

### Hook mode (post-conversation)

```bash
claude-improve --session-id <uuid> --project ~/dev/my-app
```

Processes a specific session immediately (plus 1-2 queued sessions as catch-up). Designed for use as a post-conversation hook or trigger.

### All options

| Flag | Description | Default |
|------|-------------|---------|
| `--project <path>` | Process only this project | all projects |
| `--session-id <id>` | Process a specific session (hook mode) | — |
| `--dry-run` | Preview changes without writing | false |
| `--verbose` | Detailed progress logging | false |
| `--store-dir <path>` | Override storage directory | `~/.claude-improve` |
| `--days <n>` | Lookback window in days (advanced) | 7 |
| `--max-sessions <n>` | Max sessions to process (advanced) | 25 |

## What it produces

### MEMORY.md (per project)

Written to `~/.claude/projects/<encoded-project>/memory/MEMORY.md` — this is the file Claude Code automatically loads into context for each session.

```markdown
<!-- BEGIN CM AUTO-GENERATED -->
# Claude Memory

## Working Agreement
- None yet.

## Gotchas
- AVOID: When using claude --json-schema, extract from structured_output field, not result field.

## Repo Conventions
- When adding new shape types, update both draw logic and CURSOR_CLASS_BY_TOOL mapping.

## Debug & Tool Recipes
- When npm package pages block WebFetch, use npm view, GitHub API, or DeepWiki as fallbacks.

## Topic files
- [Workflow](./workflow.md)
- [Tooling](./tooling.md)
- [Preferences](./preferences.md)
- [Pitfalls](./pitfalls.md)
<!-- END CM AUTO-GENERATED -->
```

### Topic files

Each category gets its own file (`workflow.md`, `tooling.md`, `preferences.md`, `pitfalls.md`, `debugging.md`, `repo_conventions.md`) with the full detail for that category. MEMORY.md stays under 200 lines; topic files hold the overflow.

### Playbook (YAML)

The internal knowledge store at `~/.claude-improve/projects/<encoded-project>/playbook.yaml`. Contains all bullets with metadata:

```yaml
schema_version: 2
bullets:
  - id: b_abc123
    scope: workspace
    category: pitfalls
    content: "When using claude --json-schema, extract from structured_output field"
    source: learned
    state: active
    maturity: candidate
    helpfulCount: 1
    harmfulCount: 0
    feedbackEvents:
      - type: helpful
        timestamp: "2026-02-10T23:26:00.000Z"
        sessionPath: claude-cli
    createdAt: "2026-02-10T23:26:00.000Z"
    updatedAt: "2026-02-10T23:26:00.000Z"
```

## Invocation modes

The system infers the right mode from context — no configuration needed:

| Mode | Trigger | Behavior |
|------|---------|----------|
| **Bootstrap** | First run (no state file) | Scan last 14 days, pick top sessions by score, set cursor to EOF |
| **Normal** | State exists, small gap | Scan new history lines, process up to 25 queued sessions |
| **Catch-up** | Queue > 50 sessions | Same as normal but budget raised to 50 |
| **Hook** | `--session-id` provided | Process targeted session + 2 more from queue |

## State management

State lives at `~/.claude-improve/state.json` (separate from the playbook — operational state vs knowledge content). It tracks:

- **History cursor**: byte offset + inode into `~/.claude/history.jsonl` so only new lines are read
- **Per-project queues**: sessions discovered but not yet processed, with retry counts
- **Per-project stats**: processed/failed/skipped counts

The existing `processed.jsonl` per-project ledger (append-only) serves as the canonical "already learned from this session" truth.

```
~/.claude-improve/
├── state.json                              # Global cursor + queues
└── projects/
    ├── -Users-you-dev-my-app/
    │   ├── playbook.yaml                   # Curated knowledge
    │   └── processed.jsonl                 # Session ledger
    └── -Users-you-dev-other-project/
        ├── playbook.yaml
        └── processed.jsonl
```

## Idempotency

Safe to run multiple times on the same sessions:

- `processed.jsonl` prevents re-extracting diaries from already-learned sessions
- Feedback events in `curate.ts` deduplicate by `sessionPath` — reprocessing the same session won't inflate helpful/harmful counts
- Crash recovery: sessions marked `"processing"` in the queue reset to `"queued"` on next run

## Safety

- **Secret redaction**: AWS keys, GitHub PATs, Slack tokens, private keys, database credentials are automatically stripped before LLM reflection
- **File locking**: Atomic `mkdir`-based locks prevent concurrent writes to the same playbook
- **Dry-run**: State is never persisted in dry-run mode
- **Quality gates**: Low-quality deltas (absolute paths, commit hashes, duplicates) are filtered before curation

## Architecture

```
src/
├── cli.ts              CLI entry point (commander)
├── orchestrator.ts     Main pipeline coordinator
├── state.ts            Cursor + queue persistence (Zod schemas)
├── history.ts          History parsing, scoring, incremental scanning
├── session.ts          Session transcript loading + rendering
├── llm.ts              LLM prompts and batch reflection
├── llm-cli.ts          Claude CLI subprocess adapter
├── quality.ts          Delta quality filtering
├── curate.ts           Playbook delta application + conflict detection
├── scoring.ts          Decay calculations + maturity promotion
├── playbook.ts         Playbook YAML I/O
├── export.ts           MEMORY.md + topic file generation
├── sanitize.ts         Secret/credential redaction
├── lock.ts             File-based locking
├── types.ts            Zod schemas for all data structures
├── paths.ts            Claude path resolution
├── reflect.ts          LLM output schema generation
├── utils.ts            Utilities (hashing, tokenization, I/O)
└── config.ts           Configuration schema
```

## Configuration

All configuration has sensible defaults. Override via `loadConfig()` in code or environment:

| Setting | Default | Description |
|---------|---------|-------------|
| `claudeHomeDir` | `~/.claude` | Claude Code home directory |
| `claudeHistoryPath` | `~/.claude/history.jsonl` | Global history file |
| `storeDir` | `~/.claude-improve` | Where playbooks and state live |
| `maxMemoryLines` | 200 | Max lines in MEMORY.md |
| `decayHalfLifeDays` | 90 | Feedback confidence half-life |
| `harmfulMultiplier` | 4 | Weight harmful feedback higher |
| `dedupSimilarityThreshold` | 0.85 | Jaccard threshold for dedup |
| `sanitizationEnabled` | true | Redact secrets from transcripts |

## Development

```bash
npm run dev -- --dry-run --verbose       # Run from source
npm run build                             # Build to dist/
npm run typecheck                         # Type-check
npm test                                  # Run tests
npm run test:watch                        # Watch mode
```

## Example: cron job

```bash
# Run every 6 hours
0 */6 * * * /usr/local/bin/node /path/to/claude-code-improve/dist/cli.js >> /tmp/claude-improve.log 2>&1
```

## Example: post-conversation hook

Add to your shell profile or Claude Code hooks:

```bash
# After each Claude session, process that session
claude-improve --session-id "$SESSION_ID" --project "$PROJECT_PATH"
```

## License

MIT
