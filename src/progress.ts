/**
 * Lightweight stderr-based progress reporter.
 *
 * Uses spinner animation + elapsed timer when stderr is a TTY,
 * falls back to static log lines when piped.
 * Always writes to stderr so it never corrupts stdout JSON output.
 */

const SPINNER_FRAMES = ["◒", "◐", "◓", "◑"];
const SPINNER_INTERVAL_MS = 80;
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";
const CLEAR_LINE = "\x1b[2K\r";

export interface Progress {
  /** Begin a spinner with a message. */
  start(msg: string): void;
  /** Update the spinner message in-place. */
  update(msg: string): void;
  /** Show a step counter: [i/total] msg */
  step(i: number, total: number, msg: string): void;
  /** Stop the spinner, optionally printing a final line. */
  stop(msg?: string): void;
  /** Print a static info line (no spinner). */
  info(msg: string): void;
}

export function createProgress(): Progress {
  const isTTY = Boolean(process.stderr.isTTY);
  let timer: ReturnType<typeof setInterval> | null = null;
  let frameIndex = 0;
  let startTime = 0;
  let currentMsg = "";

  function elapsed(): string {
    const seconds = Math.floor((Date.now() - startTime) / 1000);
    return `${seconds}s`;
  }

  function render(): void {
    if (!isTTY) return;
    const frame = SPINNER_FRAMES[frameIndex % SPINNER_FRAMES.length];
    frameIndex++;
    process.stderr.write(
      `${CLEAR_LINE}${frame}  ${currentMsg} ${DIM}[${elapsed()}]${RESET}`
    );
  }

  function clearLine(): void {
    if (isTTY) {
      process.stderr.write(CLEAR_LINE);
    }
  }

  function startTimer(): void {
    stopTimer();
    startTime = Date.now();
    frameIndex = 0;
    if (isTTY) {
      render();
      timer = setInterval(render, SPINNER_INTERVAL_MS);
    }
  }

  function stopTimer(): void {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    start(msg: string): void {
      currentMsg = msg;
      if (!isTTY) {
        process.stderr.write(`  ${msg}\n`);
      }
      startTimer();
    },

    update(msg: string): void {
      currentMsg = msg;
      if (!isTTY && msg) {
        process.stderr.write(`  ${msg}\n`);
      }
    },

    step(i: number, total: number, msg: string): void {
      currentMsg = `[${i}/${total}] ${msg}`;
      if (!isTTY) {
        process.stderr.write(`  [${i}/${total}] ${msg}\n`);
        return;
      }
      if (!timer) {
        startTimer();
      }
    },

    stop(msg?: string): void {
      stopTimer();
      clearLine();
      if (msg) {
        process.stderr.write(`  ${msg}\n`);
      }
    },

    info(msg: string): void {
      stopTimer();
      clearLine();
      process.stderr.write(`  ${msg}\n`);
      // Restart if we had an active spinner
      if (currentMsg && isTTY) {
        startTimer();
      }
    },
  };
}
