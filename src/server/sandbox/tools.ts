/**
 * `run_code`: letting a model in an ordinary chat compute something.
 *
 * A chat has no project and no shell, and this does not give it one. It gives
 * it a container with no network, a read-only system, and one directory of its
 * own — enough to do arithmetic properly, parse a pasted file, or check that
 * the code it is about to show actually runs.
 *
 * There is no approval step, and that is a decision rather than an omission.
 * Coding threads ask before `run_command` because that command runs as the
 * person, on their machine. Here the container is the control: the code cannot
 * reach the network, the host's files, or the host's environment, so there is
 * nothing for a person to weigh before each call. Which is also why this tool
 * exists only while the sandbox is `ready` — the chat route never offers it
 * otherwise, and there is no host fallback to offer.
 *
 * Network is not an option this file can express. The workspace is named as
 * `scratch`, which has no network field, and `sandbox.network` — a setting for
 * coding threads — is deliberately never read here.
 */

import { tool } from "ai";
import { z } from "zod";

import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, report } from "../code/capture.js";
import type { Sandbox } from "./registry.js";
import { runInSandbox } from "./run.js";

export interface CodeToolContext {
  sandbox: Sandbox;
  threadId: string;
  /** Cancels a run whose turn was stopped. */
  signal?: AbortSignal;
}

export function codeTools({ sandbox, threadId, signal }: CodeToolContext) {
  return {
    run_code: tool({
      description:
        "Run Python or shell code in an isolated container and get its output. " +
        "The environment is offline: there is no network, so nothing can be downloaded or " +
        "installed — assume only the Python standard library. " +
        "The working directory is /workspace; files written there persist for later calls in " +
        "this conversation, and everything else is read-only apart from /tmp. " +
        "Print what you want to see. Output is truncated past 32KB, and the code is killed if " +
        "it exceeds its timeout.",
      inputSchema: z.object({
        language: z.enum(["python", "shell"]).describe("`python` runs python3; `shell` runs sh."),
        code: z.string().min(1).describe("The complete source to run."),
        timeout_ms: z
          .number()
          .int()
          .min(1000)
          .max(MAX_TIMEOUT_MS)
          .describe("How long to allow before killing it.")
          .default(DEFAULT_TIMEOUT_MS),
      }),
      execute: async ({ language, code, timeout_ms }, options) => {
        const captured = await runInSandbox({
          sandbox,
          workspace: { kind: "scratch", threadId },
          script: code,
          interpreter: language,
          timeoutMs: timeout_ms,
          // The SDK's own signal follows the turn being stopped, which is what
          // the chat route relies on; an explicit one takes precedence.
          signal: signal ?? options?.abortSignal,
        });
        return report(captured, { language });
      },
    }),
  };
}
