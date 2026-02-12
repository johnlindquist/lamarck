import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Command } from "commander";
import { claudeImprove } from "./orchestrator.js";
import { loadConfig } from "./config.js";
import { isInteractive } from "./review.js";
import { analyzeSkill } from "./skill.js";
import type { SkillOutputMode } from "./skill-output.js";

interface CliDependencies {
  claudeImproveFn?: typeof claudeImprove;
  loadConfigFn?: typeof loadConfig;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

function addCommonOptions(cmd: Command): Command {
  return cmd
    .option("--project <path>", "Project path to analyze (defaults to cwd)", process.cwd())
    .option("--session-id <id>", "Process a specific session (hook mode)")
    .option("--days <n>", "Lookback window in days (advanced)", "7")
    .option("--max-sessions <n>", "Maximum sessions to process (advanced)", "25")
    .option("--verbose", "Enable verbose logging")
    .option("--store-dir <path>", "Override storage directory");
}

export function createProgram(deps: CliDependencies = {}): Command {
  const runClaudeImprove = deps.claudeImproveFn ?? claudeImprove;
  const runLoadConfig = deps.loadConfigFn ?? loadConfig;
  const stdout = deps.stdout ?? console.log;
  const stderr = deps.stderr ?? console.error;

  const program = new Command();

  program
    .name("lamarck")
    .description("Analyze Claude Code sessions and extract high-signal learnings into MEMORY.md")
    .enablePositionalOptions()
    .passThroughOptions();

  // Default command: batch mode
  const defaultCmd = addCommonOptions(program)
    .option("--dry-run", "Preview changes without writing to disk")
    .action(async (opts) => {
      const config = runLoadConfig({
        verbose: opts.verbose ?? false,
        storeDir: opts.storeDir,
      });

      if (opts.verbose) {
        process.env.CLAUDE_IMPROVE_VERBOSE = "true";
      }

      try {
        const result = await runClaudeImprove({
          projectId: opts.project,
          sessionId: opts.sessionId,
          days: Number(opts.days),
          maxSessions: Number(opts.maxSessions),
          dryRun: opts.dryRun ?? false,
          config,
        });

        stdout(
          JSON.stringify(
            {
              dryRun: result.dryRun,
              sessionsConsidered: result.sessionsConsidered,
              sessionsSelected: result.sessionsSelected,
              sessionsProcessed: result.sessionsProcessed,
              deltasGenerated: result.deltasGenerated,
              deltasAccepted: result.deltasAccepted,
              deltasRejected: result.deltasRejected,
              playbookPaths: result.playbookPaths,
              errors: result.errors,
              proposedDeltas: result.dryRun ? result.proposedDeltas : undefined,
            },
            null,
            2
          )
        );

        if (result.errors.length > 0) {
          process.exitCode = 1;
        }
      } catch (err: any) {
        stderr(`Fatal error: ${err.message}`);
        process.exitCode = 2;
      }
    });

  // Review subcommand: interactive mode
  const reviewCmd = new Command("review")
    .description("Interactively review and route learnings (requires TTY)");

  addCommonOptions(reviewCmd)
    .option("--local-path <path>", "Default local output path", "./LEARNINGS.md")
    .action(async (opts) => {
      const config = runLoadConfig({
        verbose: opts.verbose ?? false,
        storeDir: opts.storeDir,
      });

      if (opts.verbose) {
        process.env.CLAUDE_IMPROVE_VERBOSE = "true";
      }

      // Fall back to batch mode when not interactive
      if (!isInteractive()) {
        try {
          const result = await runClaudeImprove({
            projectId: opts.project,
            sessionId: opts.sessionId,
            days: Number(opts.days),
            maxSessions: Number(opts.maxSessions),
            dryRun: false,
            config,
          });
          stdout(JSON.stringify(result, null, 2));
          if (result.errors.length > 0) process.exitCode = 1;
        } catch (err: any) {
          stderr(`Fatal error: ${err.message}`);
          process.exitCode = 2;
        }
        return;
      }

      // Interactive review mode
      const { intro, outro } = await import("@clack/prompts");

      intro("lamarck · review");

      try {
        const result = await runClaudeImprove({
          projectId: opts.project,
          sessionId: opts.sessionId,
          days: Number(opts.days),
          maxSessions: Number(opts.maxSessions),
          dryRun: false,
          config,
          review: {
            enabled: true,
            localPath: opts.localPath,
          },
        });

        outro(
          `Done. Processed ${result.sessionsProcessed} session${result.sessionsProcessed === 1 ? "" : "s"}, ` +
          `accepted ${result.deltasAccepted} learning${result.deltasAccepted === 1 ? "" : "s"}.`
        );

        if (result.errors.length > 0) {
          process.exitCode = 1;
        }
      } catch (err: any) {
        stderr(`Fatal error: ${err.message}`);
        process.exitCode = 2;
      }
    });

  program.addCommand(reviewCmd);

  // Skill analysis subcommand
  const skillCmd = new Command("skill")
    .description("Analyze how well a skill is performing across conversations")
    .argument("<skill-name>", "Name of the skill to analyze (e.g., oracle-packx)")
    .option("--mode <mode>", "Analysis mode: suggest|gaps|report|auto-improve", "suggest")
    .option("--deep", "Also grep session files for skill invocations (slower, more thorough)")
    .option("--force", "Ignore cached state and reprocess all sessions")
    .option("--max-sessions <n>", "Maximum sessions to analyze", "15")
    .option("--model <model>", "Claude model to use (opus, sonnet, haiku)", "opus")
    .option("--apply", "With --auto-improve: overwrite SKILL.md after confirmation")
    .option("--verbose", "Enable verbose logging")
    .option("--store-dir <path>", "Override storage directory")
    .action(async (skillName: string, opts) => {
      const config = runLoadConfig({
        verbose: opts.verbose ?? false,
        storeDir: opts.storeDir,
      });

      if (opts.verbose) {
        process.env.CLAUDE_IMPROVE_VERBOSE = "true";
      }

      const mode = opts.mode as SkillOutputMode;
      const validModes: SkillOutputMode[] = ["suggest", "gaps", "report", "auto-improve"];
      if (!validModes.includes(mode)) {
        stderr(`Invalid mode "${opts.mode}". Must be one of: ${validModes.join(", ")}`);
        process.exitCode = 2;
        return;
      }

      try {
        const result = await analyzeSkill({
          skillName,
          mode,
          config,
          deep: opts.deep ?? false,
          force: opts.force ?? false,
          maxSessions: Number(opts.maxSessions),
          apply: opts.apply ?? false,
          verbose: opts.verbose ?? false,
          model: opts.model,
        });

        stdout(result.output);

        if (result.errors.length > 0) {
          for (const err of result.errors) {
            stderr(`Warning: ${err}`);
          }
          process.exitCode = 1;
        }
      } catch (err: any) {
        stderr(`Fatal error: ${err.message}`);
        process.exitCode = 2;
      }
    });

  program.addCommand(skillCmd);

  return program;
}

export async function runCli(
  argv: string[] = process.argv.slice(2),
  deps: CliDependencies = {}
): Promise<void> {
  const program = createProgram(deps);
  await program.parseAsync(argv, { from: "user" });
}

function isDirectExecution(): boolean {
  const entryFile = process.argv[1];
  if (!entryFile) return false;

  // Resolve symlinks (npm link creates double symlinks that break naive comparison)
  let resolvedEntryFile: string;
  try {
    resolvedEntryFile = fs.realpathSync(path.resolve(entryFile));
  } catch {
    resolvedEntryFile = path.resolve(entryFile);
  }

  const entryFileUrl = pathToFileURL(resolvedEntryFile).href;
  return import.meta.url === entryFileUrl;
}

if (isDirectExecution()) {
  runCli().catch((err: any) => {
    console.error(`Fatal error: ${err.message}`);
    process.exitCode = 2;
  });
}
