/**
 * Letting the model run a command in the project.
 *
 * The most dangerous thing in this codebase, and the only honest framing is the
 * one `permissions.ts` already uses: the directory boundary governs *tools*, and
 * a shell is not a tool — it starts a process that can open anything the user
 * account can. `boundaryHolds` returns false wherever this factory is in play,
 * and the README says so in words rather than implying a guarantee that does
 * not exist. What `ask` adds is not containment but consent: the command is on
 * screen, in full, before it runs.
 *
 * Given that, the things this file *can* control, it controls tightly.
 *
 * **The command never touches argv.** `spawn.ts` promises that nothing
 * user-supplied is ever passed as an argument, because on Windows a command
 * line is re-parsed by `cmd.exe` (CVE-2024-27980) — and a shell tool's entire
 * input *is* a command line. So the command is written to a script file in a
 * fresh temp directory and only that path, which ModelDock generated, is passed
 * as an argument. The promise holds unchanged.
 *
 * Feeding the shell on stdin was the obvious alternative and it does not work
 * on Windows: `cmd.exe` reading a piped script prints its banner and echoes
 * every line into stdout before `@echo off` can take effect, and the exit
 * status of the last command is lost. A script file behaves identically on both
 * platforms, which is worth more here than saving a file write.
 *
 * **The keys are removed.** `connections.apiKeyEnv` and
 * `codingAgents.authTokenEnv` name the variables holding real credentials, and
 * a child inherits `process.env` by default — so without this, `echo
 * $ANTHROPIC_API_KEY` would work. Stripping them follows directly from the rule
 * the rest of the app already keeps: the store holds variable names, never
 * secrets, and a subprocess should not be the hole in that.
 *
 * That covers three sets, and it has to cover all three. The variables the
 * store names are passed in as `secrets`. The conventional ones someone may
 * have exported without ever telling ModelDock are in `ALWAYS_STRIP`. And every
 * key saved through the app is stripped too — those are put into `process.env`
 * at startup precisely so the rest of the app cannot tell them apart from an
 * exported one, which would make them invisible to a filter that only knew
 * about the other two.
 *
 * **`cwd` is the project root, always.** Never an input, never derived from the
 * level — the same posture as `--add-dir` never being emitted.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tool } from "ai";
import { z } from "zod";

import {
  type Captured,
  capture,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  report,
} from "../code/capture.js";
import { spawnCommand } from "../code/spawn.js";
import { savedNames } from "../keys.js";
import { PRESETS } from "../providers/catalog.js";

/**
 * Variables stripped from the child regardless of what the store names.
 *
 * The store's own `apiKeyEnv` values are passed in as `secrets`; this covers
 * the conventional ones a person may have exported without ever telling
 * ModelDock about them. Every provider on the setup screen contributes its
 * variable here, so adding a preset cannot quietly widen what a shell can read.
 */
const ALWAYS_STRIP = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "OPENROUTER_API_KEY",
  "TOGETHER_API_KEY",
  "MISTRAL_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  // The web search providers' conventional names. A search key is as much a
  // credential as a model key, and a shell has no more business reading it.
  "BRAVE_API_KEY",
  "TAVILY_API_KEY",
  ...PRESETS.map((preset) => preset.apiKeyEnv).filter((name): name is string => Boolean(name)),
];

/** One command to run, however the caller chooses to run it. */
export interface CommandRun {
  command: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

/**
 * Where a command actually runs.
 *
 * `run_command` is one tool with two possible homes: the host, which is the
 * rest of this file, and a container, which is `sandbox/run.ts`. The engine
 * picks one and hands it in, so the tool itself never decides — and so there
 * is no code path here that could quietly choose the host when a sandbox was
 * asked for.
 */
export type Executor = (run: CommandRun) => Promise<Captured>;

export interface ShellToolContext {
  /** Already resolved through `projectRoot`. */
  root: string;
  /** Cancels the whole run; a command outliving its turn would be a leak. */
  signal?: AbortSignal;
  /** Names of environment variables the store knows to hold credentials. */
  secrets?: string[];
  /** Defaults to the host. Passed when the workspace runs commands in a container. */
  executor?: Executor;
  /** Set when `executor` is a container, so the description is honest about it. */
  sandboxed?: boolean;
}

/**
 * `process.env` minus anything that would hand a model a credential.
 *
 * `keep` is for a child that is itself the client of one of those credentials
 * — an agent that authenticates with its own vendor's key. It names the few
 * variables that child may still see; everything else on the lists goes.
 */
export function childEnv(secrets: string[] = [], keep: string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const kept = new Set(keep);

  // Read from disk rather than from a cached list, so a key saved a moment ago
  // is already unreadable by the next command rather than by the next restart.
  for (const name of [...ALWAYS_STRIP, ...savedNames(), ...secrets]) {
    if (!kept.has(name)) delete env[name];
  }

  // So a script can tell, and behave differently if it wants to.
  env.MODELDOCK = "1";
  return env;
}

/**
 * Put the command in a script file and say how to run it.
 *
 * The returned `args` contain only the generated path, never the command text
 * — see the header. The directory is fresh per call, so two commands cannot
 * collide and there is nothing to clean up but one directory.
 */
async function scriptFor(command: string): Promise<{ dir: string; file: string; args: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "modeldock-run-"));
  const windows = process.platform === "win32";
  const path = join(dir, windows ? "run.cmd" : "run.sh");

  await writeFile(path, windows ? `@echo off\r\n${command}\r\n` : command, "utf8");

  return windows
    ? { dir, file: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", path] }
    : { dir, file: "/bin/sh", args: [path] };
}

/** Run the command on this machine, as this user, in the project root. */
export function hostExecutor(root: string, secrets: string[] = []): Executor {
  return async ({ command, timeoutMs, signal }) => {
    const { dir, file, args } = await scriptFor(command);

    try {
      // `args` holds a path this process generated, never the command. See
      // the header for why that distinction is load-bearing on Windows.
      const child = spawnCommand(file, args, {
        cwd: root,
        env: childEnv(secrets),
        stdio: ["pipe", "pipe", "pipe"],
      });

      return await capture(child, { timeoutMs, signal });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {
        // A stray temp directory is not worth failing a command over.
      });
    }
  };
}

const HOST_DESCRIPTION =
  "Run a shell command in the project directory. Use for builds, tests and git. " +
  "Output is truncated past 32KB, and the command is killed if it exceeds its timeout.";

/**
 * Says what is different, because the model will otherwise spend turns finding
 * out: the image is whatever the workspace chose, so `git` or a compiler may
 * simply not be there, and nothing outside the project exists.
 */
const SANDBOX_DESCRIPTION =
  "Run a shell command in the project directory, inside a container. The project is mounted " +
  "at /workspace and is the only part of this machine the command can see. Only the tools in " +
  "the container image are installed, and the network may be unavailable. " +
  "Output is truncated past 32KB, and the command is killed if it exceeds its timeout.";

export function shellTools({ root, signal, secrets = [], executor, sandboxed }: ShellToolContext) {
  const execute = executor ?? hostExecutor(root, secrets);

  return {
    run_command: tool({
      description: sandboxed ? SANDBOX_DESCRIPTION : HOST_DESCRIPTION,
      inputSchema: z.object({
        command: z.string().min(1).describe("The command line to run, as you would type it."),
        timeout_ms: z
          .number()
          .int()
          .min(1000)
          .max(MAX_TIMEOUT_MS)
          .describe("How long to allow before killing it.")
          .default(DEFAULT_TIMEOUT_MS),
      }),
      execute: async ({ command, timeout_ms }) =>
        report(await execute({ command, timeoutMs: timeout_ms, signal }), { command }),
    }),
  };
}
