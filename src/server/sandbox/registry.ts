/**
 * Whether there is a sandbox, and if not, why not.
 *
 * The workspace row says what someone asked for; this turns it into what can
 * actually happen on this machine right now. Three answers, and the difference
 * between the last two is the reason the module exists: a sandbox that is
 * switched on but cannot run is reported with a sentence, never treated as
 * switched off. Every caller — the chat route, the coding engine, the settings
 * screen, the doctor — asks here, so they cannot disagree.
 */

import type { Db } from "../db/index.js";
import { workspaceRow } from "../workspace.js";
import { detectRuntime, imagePresent, type Runtime } from "./runtime.js";

export const DEFAULT_IMAGE = "docker.io/library/python:3.13-slim";

/** A container runtime and image that have been checked and can run a command. */
export interface Sandbox {
  runtime: "podman" | "docker";
  /** The runtime's executable, resolved on PATH. */
  command: string;
  image: string;
  /** Whether a coding thread's container may reach the network. Chat never may. */
  network: boolean;
}

/**
 * `unavailable` is its own state, and not a kind of `off`. Someone who asked
 * for a sandbox and cannot have one must be told so — running their command on
 * the host instead would be the opposite of what they asked for.
 */
export type SandboxMode =
  | { state: "off" }
  | { state: "ready"; sandbox: Sandbox }
  | { state: "unavailable"; problem: string };

/** Everything a status line needs, whether or not the sandbox is switched on. */
export interface SandboxStatus {
  enabled: boolean;
  /** Null when no working runtime was found. */
  runtime: Runtime | null;
  /** The image that would be used: the workspace's, or the default. */
  image: string;
  /** Whether that image is on this machine. False when there is no runtime to ask. */
  present: boolean;
  network: boolean;
  /** Why it cannot run. Null when it can — including when it is merely off. */
  problem: string | null;
}

/** An image reference safe to hand to a container runtime as one argument. */
export function checkImageName(name: string): string {
  const trimmed = name.trim();
  if (!/^[a-z0-9][a-z0-9._/:@-]{0,254}$/.test(trimmed)) {
    throw new Error(
      `"${trimmed}" is not an image name — lowercase letters, digits and . _ / : @ - only.`,
    );
  }
  return trimmed;
}

/**
 * Look at the machine and say what is there.
 *
 * Answers even when the sandbox is off, so the doctor can say "Podman 5 is
 * installed and the image is ready" to someone deciding whether to turn it on.
 */
export async function sandboxStatus(db: Db): Promise<SandboxStatus> {
  const row = await workspaceRow(db);
  const base = {
    enabled: row.sandboxEnabled,
    image: row.sandboxImage ?? DEFAULT_IMAGE,
    network: row.sandboxNetwork,
  };

  let image: string;
  try {
    // Checked again on the way out of the store, not only on the way in: a
    // synced or hand-edited row is not something to put on a command line.
    image = checkImageName(base.image);
  } catch (error) {
    return { ...base, runtime: null, present: false, problem: (error as Error).message };
  }

  const detected = await detectRuntime();
  if (!detected.ok) {
    return { ...base, image, runtime: null, present: false, problem: detected.problem };
  }

  const present = await imagePresent(detected.runtime, image);
  return {
    ...base,
    image,
    runtime: detected.runtime,
    present,
    problem: present
      ? null
      : `The image ${image} has not been downloaded yet. Press Prepare in Settings, or run ` +
        `\`${detected.runtime.runtime} pull ${image}\`.`,
  };
}

export async function sandboxMode(db: Db): Promise<SandboxMode> {
  // Read first and alone: with the setting off, nothing is probed or spawned.
  const row = await workspaceRow(db);
  if (!row.sandboxEnabled) return { state: "off" };

  const status = await sandboxStatus(db);
  if (!status.runtime || status.problem) {
    return { state: "unavailable", problem: status.problem ?? "No container runtime was found." };
  }

  return {
    state: "ready",
    sandbox: {
      runtime: status.runtime.runtime,
      command: status.runtime.command,
      image: status.image,
      network: status.network,
    },
  };
}
