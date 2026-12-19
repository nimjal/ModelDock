/**
 * Running one script in a throwaway container.
 *
 * `args.ts` decides what the container may do; this file does the parts that
 * touch the machine. It resolves what to mount (and that is the only way to get
 * a path in here, so the guard in `workspace.ts` cannot be skipped), writes the
 * script where the container can read it, starts the runtime, and makes sure
 * the container is gone afterwards.
 *
 * The script travels as a file for the reason `files/shell.ts` gives: nothing
 * a model wrote is ever an argument. The directory holding it is fresh per run
 * and mounted read-only, so code cannot rewrite the thing that is running it.
 *
 * Stopping is the part that differs from a host command. Killing the runtime's
 * client is not enough — under Docker the container belongs to a daemon and
 * carries on, and Podman's client forwards the signal to a shell that, being
 * pid 1, ignores it. So a run is stopped by name: `kill`, then `rm -f` in case
 * it had not started yet, and only then the client's process tree.
 */

import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "ulid";

import { type Captured, capture } from "../code/capture.js";
import { killTree, spawnCommand } from "../code/spawn.js";
import { childEnv, type Executor } from "../files/shell.js";
import { containerArgs, ENTRY_SCRIPT, type HostFacts, type Mounted, SCRIPT_MOUNT } from "./args.js";
import type { Sandbox } from "./registry.js";
import { runtimeCall } from "./runtime.js";
import { checkProjectMount, scratchDir } from "./workspace.js";

/**
 * What the run works in.
 *
 * Only the `project` side can carry `network`. A chat run names a thread and
 * nothing else, so there is no field through which it could be given network.
 */
export type Workspace =
  | { kind: "scratch"; threadId: string }
  | { kind: "project"; root: string; network: boolean };

export interface SandboxRun {
  sandbox: Sandbox;
  workspace: Workspace;
  /** Shell or Python source. Written to a file; never an argument. */
  script: string;
  interpreter?: "shell" | "python";
  timeoutMs: number;
  signal?: AbortSignal;
  /** Variable names the store knows hold credentials, kept from the runtime's client too. */
  secrets?: string[];
}

/** Long enough for a daemon to answer, short enough that a stuck one does not hold the turn. */
const STOP_TIMEOUT_MS = 10_000;

const PYTHON_FILE = "main.py";

/** This machine, as `containerArgs` needs to know it. */
export function hostFacts(): HostFacts {
  return {
    platform: process.platform,
    uid: process.getuid?.(),
    gid: process.getgid?.(),
  };
}

async function resolveMount(workspace: Workspace): Promise<Mounted> {
  return workspace.kind === "scratch"
    ? { kind: "scratch", path: await scratchDir(workspace.threadId) }
    : {
        kind: "project",
        path: await checkProjectMount(workspace.root),
        network: workspace.network,
      };
}

/**
 * Write what the container will run.
 *
 * `run.sh` is always the entry point. For Python it is a one-line wrapper that
 * this app wrote, and the model's code sits beside it in its own file.
 */
async function writeScripts(run: SandboxRun): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "modeldock-box-"));

  if (run.interpreter === "python") {
    await writeFile(join(dir, PYTHON_FILE), run.script, "utf8");
    await writeFile(
      join(dir, ENTRY_SCRIPT),
      `exec python3 ${SCRIPT_MOUNT}/${PYTHON_FILE}\n`,
      "utf8",
    );
  } else {
    await writeFile(join(dir, ENTRY_SCRIPT), run.script, "utf8");
  }
  return dir;
}

/** Ask the runtime to do something to a container by name, and never throw. */
async function byName(run: SandboxRun, verb: string[], name: string): Promise<void> {
  await runtimeCall(run.sandbox.command, [...verb, name], {
    timeoutMs: STOP_TIMEOUT_MS,
    secrets: run.secrets,
  }).catch(() => {
    // The container being gone already is the outcome this was after.
  });
}

export async function runInSandbox(run: SandboxRun): Promise<Captured> {
  // Before anything is written or started: a refused mount means no run.
  const mounted = await resolveMount(run.workspace);
  const name = `modeldock-${ulid()}`;
  const scriptDir = await writeScripts(run);

  let stopped = false;
  let closed = false;

  const stop = (child: ChildProcess) => {
    if (stopped) return;
    stopped = true;

    void (async () => {
      await byName(run, ["kill"], name);
      // A deadline can pass before the container exists, in which case there
      // was nothing to kill — but there may be something to remove a moment on.
      await byName(run, ["rm", "-f"], name);
      // Not once `close` has fired: the group id may belong to someone else by now.
      if (!closed) killTree(child);
    })();
  };

  try {
    const args = containerArgs({
      sandbox: run.sandbox,
      name,
      mounted,
      scriptDir,
      timeoutMs: run.timeoutMs,
      host: hostFacts(),
    });

    const child = spawnCommand(run.sandbox.command, args, {
      // Somewhere neutral. The container's own working directory is /workspace.
      cwd: scriptDir,
      env: childEnv(run.secrets),
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.once("close", () => {
      closed = true;
    });

    const captured = await capture(child, {
      timeoutMs: run.timeoutMs,
      signal: run.signal,
      stop,
    });

    // If it was stopped early, the client may have exited between the kill and
    // the container appearing. One more removal, awaited, so that "the tool
    // returned" always means "no container is left".
    if (stopped) await byName(run, ["rm", "-f"], name);

    return captured;
  } finally {
    await rm(scriptDir, { recursive: true, force: true }).catch(() => {
      // A stray temp directory is not worth failing a command over.
    });
  }
}

/** `run_command` for a coding thread, pointed at a container instead of the host. */
export function sandboxExecutor(sandbox: Sandbox, root: string, secrets: string[] = []): Executor {
  return ({ command, timeoutMs, signal }) =>
    runInSandbox({
      sandbox,
      // The setting is read here and nowhere else, and only for a project.
      workspace: { kind: "project", root, network: sandbox.network },
      script: command,
      timeoutMs,
      signal,
      secrets,
    });
}
