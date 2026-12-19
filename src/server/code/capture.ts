/**
 * Watching one child to the end: its output, its exit, and its deadline.
 *
 * A command the model asked for can run on the host or inside a container, and
 * the two differ only in how the process is started and how it is stopped.
 * Everything after that — collecting stdout and stderr up to a cap, closing
 * stdin, the timeout, the turn being cancelled — is the same loop, and it used
 * to live inside `files/shell.ts`. It lives here so there is exactly one copy:
 * a second one would be the one whose timeout nobody tested.
 *
 * `stop` is the single thing a caller varies. On the host it is `killTree`. For
 * a container it has to reach the container by name first, because killing the
 * runtime's client process does not stop a container a daemon is running.
 */

import type { ChildProcess } from "node:child_process";

import { killTree } from "./spawn.js";

/** Enough output to be useful, not enough to blow out the context window. */
export const MAX_OUTPUT = 32 * 1024;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 600_000;

export interface CaptureOptions {
  timeoutMs: number;
  /** Cancels the whole run; a command outliving its turn would be a leak. */
  signal?: AbortSignal;
  /** How to end the child early. Defaults to killing its process tree. */
  stop?: (child: ChildProcess) => void;
}

export interface Captured {
  /** Null when the child was killed or never started. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
  /** The deadline that applied, after defaulting. Reported in the timeout message. */
  limitMs: number;
}

/** Collect a spawned child's output until it closes, is cancelled, or runs out of time. */
export async function capture(child: ChildProcess, options: CaptureOptions): Promise<Captured> {
  const started = Date.now();
  const cap = MAX_OUTPUT;
  const stopChild = options.stop ?? killTree;

  let stdout = "";
  let stderr = "";
  let truncated = false;

  const collect = (into: "out" | "err") => (buffer: Buffer) => {
    const text = buffer.toString();
    if (into === "out") {
      if (stdout.length >= cap) truncated = true;
      else stdout += text.slice(0, cap - stdout.length);
    } else {
      if (stderr.length >= cap) truncated = true;
      else stderr += text.slice(0, cap - stderr.length);
    }
  };

  child.stdout?.on("data", collect("out"));
  child.stderr?.on("data", collect("err"));
  // Closed rather than written to: a command that reads stdin should see
  // end-of-input, not hang waiting for a person who is not there.
  child.stdin?.end();

  let timedOut = false;
  // Defended rather than assumed: the tool schemas supply a default, but
  // `setTimeout(fn, undefined)` fires on the next tick rather than never, so
  // anything that reached here without validation would kill every command the
  // instant it started.
  const limitMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    stopChild(child);
  }, limitMs);

  const stop = () => stopChild(child);
  // A turn cancelled before the child was even started still has to stop it:
  // an abort that already happened never fires the event again.
  if (options.signal?.aborted) stop();
  else options.signal?.addEventListener("abort", stop, { once: true });

  try {
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("error", () => resolve(null));
      child.on("close", (code) => resolve(code));
    });

    return {
      exitCode: timedOut ? null : exitCode,
      stdout,
      stderr,
      truncated,
      timedOut,
      durationMs: Date.now() - started,
      limitMs,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
  }
}

/**
 * What the model is told about a finished command.
 *
 * One function for the host shell, the sandboxed shell and `run_code`, so the
 * model reads the same shape whichever of them ran. `echo` is whatever the
 * caller wants repeated back — the command line for a shell, the language for
 * a snippet.
 */
export function report<Echo extends Record<string, unknown>>(captured: Captured, echo: Echo) {
  const { exitCode, stdout, stderr, truncated, durationMs } = captured;

  if (captured.timedOut) {
    // Returned, not thrown: the model should see what it managed to produce
    // and decide what to do, the same as any other tool failure.
    return {
      error: `Timed out after ${Math.round(captured.limitMs / 1000)}s and was killed.`,
      stdout,
      stderr,
      exitCode: null,
      durationMs,
    };
  }

  return { ...echo, exitCode, stdout, stderr, truncated, durationMs };
}
