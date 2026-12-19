/**
 * Finding a container runtime that actually works.
 *
 * "Is `podman` on PATH" is not the question. Docker's client is installed on
 * plenty of machines whose daemon is not running, and Docker Desktop can be
 * switched to Windows containers, which cannot run a Linux image at all. So a
 * runtime counts only once `<runtime> info` has answered, and the answer is
 * kept for half a minute because every chat turn asks.
 *
 * Podman is tried first: it needs no daemon and is rootless by default, which
 * is the arrangement the sandbox is designed around. Docker is accepted as the
 * fallback because it is what most people already have.
 *
 * Every call to a runtime in this app comes through `runtimeCall`, so they all
 * share one spawn path (`code/spawn.ts`), one deadline, and one environment —
 * the stripped one, since the runtime's client has no use for a model key.
 */

import { type Captured, capture } from "../code/capture.js";
import { onPath } from "../code/registry.js";
import { spawnCommand } from "../code/spawn.js";
import { childEnv } from "../files/shell.js";

export type RuntimeName = "podman" | "docker";

export interface Runtime {
  runtime: RuntimeName;
  /** The executable, resolved on PATH. */
  command: string;
  version: string;
  /** Whether containers run without root. Null where the runtime did not say. */
  rootless: boolean | null;
}

export type Detected = { ok: true; runtime: Runtime } | { ok: false; problem: string };

/** Tried in this order; see the header. */
const CANDIDATES: RuntimeName[] = ["podman", "docker"];

/** Long enough for a cold Docker Desktop, short enough not to hang a turn. */
const PROBE_TIMEOUT_MS = 8000;
const CACHE_MS = 30_000;

/** What each runtime is asked, as `version|detail` on one line. */
const INFO_FORMAT: Record<RuntimeName, string> = {
  podman: "{{.Version.Version}}|{{.Host.Security.Rootless}}",
  docker: "{{.ServerVersion}}|{{.OSType}}",
};

/**
 * Run the runtime's client and wait for it.
 *
 * `args` are always built by this app — flags, generated names, an image name
 * that passed `checkImageName` — and never text a model or a person typed.
 */
export async function runtimeCall(
  command: string,
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal; secrets?: string[] },
): Promise<Captured> {
  const child = spawnCommand(command, args, {
    env: childEnv(options.secrets),
    stdio: ["pipe", "pipe", "pipe"],
  });
  return capture(child, { timeoutMs: options.timeoutMs, signal: options.signal });
}

/** The last line of what a failed call printed, which is where the reason is. */
export function lastLine(captured: Captured): string {
  const lines = `${captured.stdout}\n${captured.stderr}`
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) ?? "it printed nothing";
}

async function probe(runtime: RuntimeName, command: string): Promise<Detected> {
  const result = await runtimeCall(command, ["info", "--format", INFO_FORMAT[runtime]], {
    timeoutMs: PROBE_TIMEOUT_MS,
  });

  if (result.timedOut) {
    return { ok: false, problem: `\`${runtime} info\` did not answer within 8 seconds.` };
  }
  if (result.exitCode !== 0) {
    const hint = runtime === "docker" ? " Is the Docker daemon running?" : "";
    return { ok: false, problem: `\`${runtime} info\` failed: ${lastLine(result)}.${hint}` };
  }

  const [version = "", detail = ""] = result.stdout.trim().split("|");

  if (runtime === "docker" && detail !== "linux") {
    return {
      ok: false,
      problem: `Docker is set to ${detail || "unknown"} containers; the sandbox needs Linux containers.`,
    };
  }

  return {
    ok: true,
    runtime: {
      runtime,
      command,
      version: version || "unknown",
      rootless: runtime === "podman" ? detail === "true" : null,
    },
  };
}

let cached: { at: number; path: string; result: Detected } | null = null;
const images = new Map<string, { at: number; present: boolean }>();

/** Drop what was learned, so the next question is answered fresh. */
export function forgetProbes(): void {
  cached = null;
  images.clear();
}

/** The first runtime that is installed and answers, or one sentence saying why none does. */
export async function detectRuntime(): Promise<Detected> {
  // Keyed on PATH as well as time: the answer is about what PATH can reach.
  const path = process.env.PATH ?? "";
  if (cached && cached.path === path && Date.now() - cached.at < CACHE_MS) return cached.result;

  let result: Detected | null = null;
  for (const runtime of CANDIDATES) {
    const command = await onPath(runtime);
    if (!command) continue;

    const probed = await probe(runtime, command);
    if (probed.ok) {
      result = probed;
      break;
    }
    // Keep the first failure: it is about the runtime that was preferred.
    result ??= probed;
  }

  result ??= {
    ok: false,
    problem: "Neither Podman nor Docker is installed — no `podman` or `docker` on PATH.",
  };

  cached = { at: Date.now(), path, result };
  return result;
}

/**
 * Whether the image is already on this machine.
 *
 * Runs use `--pull=never`, so this is the difference between a sandbox that
 * works and one that fails on its first command. Asked rather than assumed,
 * and remembered briefly for the same reason the probe is.
 */
export async function imagePresent(runtime: Runtime, image: string): Promise<boolean> {
  const key = `${runtime.command}\n${image}`;
  const known = images.get(key);
  if (known && Date.now() - known.at < CACHE_MS) return known.present;

  // Podman has a command for exactly this; Docker's nearest is an inspect
  // that fails when there is nothing to inspect.
  const args =
    runtime.runtime === "podman" ? ["image", "exists", image] : ["image", "inspect", image];
  const result = await runtimeCall(runtime.command, args, { timeoutMs: PROBE_TIMEOUT_MS });

  const present = result.exitCode === 0;
  images.set(key, { at: Date.now(), present });
  return present;
}
