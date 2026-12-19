/**
 * Fetching the sandbox's image, as a thing someone asks for.
 *
 * Every run uses `--pull=never`, so a container never reaches a registry on
 * its own: not on the first command, not because a tag moved. That makes this
 * route the single moment the sandbox uses the network, and it happens because
 * a person pressed a button. Once it has succeeded, everything works offline.
 *
 * The image is read from the workspace row and not from the request, so the
 * only way to choose what is pulled is the setting that `checkImageName`
 * already guards — and it is checked again here, because it is about to become
 * an argument.
 */

import { Hono } from "hono";

import { db } from "../db/index.js";
import { HttpError } from "../errors.js";
import { checkImageName, DEFAULT_IMAGE } from "../sandbox/registry.js";
import { detectRuntime, forgetProbes, lastLine, runtimeCall } from "../sandbox/runtime.js";
import { workspaceRow } from "../workspace.js";

export const sandboxRoutes = new Hono();

/** A first pull of a large image on a slow line. Past this, something is stuck. */
const PULL_TIMEOUT_MS = 15 * 60_000;

/**
 * One pull at a time.
 *
 * Two pulls of the same image fight over the same layers and a double-click is
 * the likely cause, so the second caller is told rather than queued.
 */
let pulling = false;

sandboxRoutes.post("/sandbox/prepare", async (c) => {
  const row = await workspaceRow(db());

  let image: string;
  try {
    image = checkImageName(row.sandboxImage ?? DEFAULT_IMAGE);
  } catch (error) {
    throw new HttpError(400, (error as Error).message);
  }

  if (pulling) throw new HttpError(409, "An image is already being downloaded. Wait for it.");
  pulling = true;

  try {
    // Asked fresh: someone who has just installed Podman presses this next.
    forgetProbes();
    const detected = await detectRuntime();
    if (!detected.ok) throw new HttpError(400, detected.problem);

    const { runtime, command } = detected.runtime;
    const result = await runtimeCall(command, ["pull", image], { timeoutMs: PULL_TIMEOUT_MS });

    if (result.timedOut) {
      throw new HttpError(504, `Downloading ${image} took more than 15 minutes and was stopped.`);
    }
    if (result.exitCode !== 0) {
      // The runtime's own last line: "manifest unknown", "no such host" —
      // more use to someone than anything this could say on its behalf.
      throw new HttpError(502, `${runtime} could not download ${image}: ${lastLine(result)}`);
    }

    return c.json({ ok: true, runtime, image });
  } finally {
    pulling = false;
    // Whatever happened, what was known about the image is now out of date.
    forgetProbes();
  }
});
