/**
 * What a container is allowed to see of this machine's disk, and tidying up.
 *
 * A container gets exactly one writable directory. For a chat thread it is a
 * scratch directory this module owns, `<home>/sandbox/<threadId>/`, so files a
 * model writes in one call are still there in the next and vanish with the
 * thread. For a coding thread it is the project.
 *
 * The rule that matters is about the ModelDock home. It holds the saved keys,
 * the session secret and the approval secret, so a container that could read
 * it would undo the point of having a container. A project directory that is
 * the home, is inside it, or contains it is therefore refused — compared on
 * real paths, because a symlink is the easy way around a string comparison.
 * The scratch root is the one deliberate exception: it lives inside the home
 * so that it is backed up and deleted with everything else, it holds nothing
 * but scratch directories, and only an exact `<root>/<id>` is ever mounted.
 *
 * Cleanup is here too because it is the same knowledge: which directories and
 * which containers are ours.
 */

import { chmod, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isNull } from "drizzle-orm";

import { modeldockHome } from "../config.js";
import type { Db } from "../db/index.js";
import { threads } from "../db/schema.js";
import { LABEL } from "./args.js";
import { detectRuntime, runtimeCall } from "./runtime.js";

/**
 * What a thread id may look like before it becomes part of a path.
 *
 * Ids are ULIDs, but the check is about the filesystem and not about ULIDs:
 * no separator, no dot, nothing that could name a parent or a sibling.
 */
const THREAD_ID = /^[0-9A-Za-z]{1,64}$/;

const CLEANUP_TIMEOUT_MS = 15_000;

export function scratchRoot(): string {
  return join(modeldockHome(), "sandbox");
}

function checkThreadId(threadId: string): string {
  if (typeof threadId !== "string" || !THREAD_ID.test(threadId)) {
    throw new Error("That is not a thread id, so it has no sandbox workspace.");
  }
  return threadId;
}

/** The real path if the thing exists, the absolute one if it does not yet. */
async function real(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** True when `inner` is `outer` or somewhere beneath it. */
function within(outer: string, inner: string): boolean {
  const hop = relative(outer, inner);
  return hop === "" || (!hop.startsWith("..") && !isAbsolute(hop));
}

/**
 * A chat thread's own directory, created on first use.
 *
 * 0700 on both levels: what a model wrote for one person is not for another
 * account on the machine to read. The real path is returned and checked to be
 * exactly `<root>/<id>`, so a scratch directory that has been replaced by a
 * symlink to somewhere else is refused rather than mounted.
 */
export async function scratchDir(threadId: string): Promise<string> {
  const id = checkThreadId(threadId);
  const root = scratchRoot();
  const dir = join(root, id);

  await mkdir(dir, { recursive: true, mode: 0o700 });
  // `mode` is subject to the umask and is ignored for a directory that already
  // existed, so it is set outright.
  await chmod(root, 0o700);
  await chmod(dir, 0o700);

  const actual = await realpath(dir);
  if (actual !== join(await realpath(root), id)) {
    throw new Error("The sandbox workspace for this thread is not where it should be.");
  }
  return actual;
}

/** Delete a thread's scratch directory. Missing is fine; that is the goal. */
export async function removeScratch(threadId: string): Promise<void> {
  const id = checkThreadId(threadId);
  await rm(join(scratchRoot(), id), { recursive: true, force: true });
}

/**
 * A project directory that is safe to hand to a container, as a real path.
 *
 * See the header: anything that would put the ModelDock home inside the
 * container is refused, in either direction.
 */
export async function checkProjectMount(root: string): Promise<string> {
  const project = await real(root);
  const home = await real(modeldockHome());

  if (within(home, project) || within(project, home)) {
    throw new Error(
      `The sandbox will not mount ${project}: it is, contains, or is inside ModelDock's own ` +
        `directory (${home}), where saved keys are kept. Point the project somewhere else.`,
    );
  }
  return project;
}

/** Force-remove every container this app started. Nothing to remove is success. */
async function removeContainers(): Promise<void> {
  const detected = await detectRuntime();
  if (!detected.ok) return;
  const { command } = detected.runtime;

  const listed = await runtimeCall(command, ["ps", "-aq", "--filter", `label=${LABEL}`], {
    timeoutMs: CLEANUP_TIMEOUT_MS,
  });
  // Only what looks like an id goes back onto a command line.
  const ids = listed.stdout.split(/\s+/).filter((id) => /^[0-9a-f]{6,64}$/.test(id));
  if (listed.exitCode !== 0 || ids.length === 0) return;

  await runtimeCall(command, ["rm", "-f", ...ids], { timeoutMs: CLEANUP_TIMEOUT_MS });
}

/** Delete scratch directories whose thread is gone. */
async function removeOrphans(live: Set<string>): Promise<void> {
  const entries = await readdir(scratchRoot(), { withFileTypes: true }).catch(() => []);

  for (const entry of entries) {
    // Only direct children shaped like an id: anything else in there was not
    // put there by this module, and is not this module's to delete.
    if (!entry.isDirectory() || !THREAD_ID.test(entry.name) || live.has(entry.name)) continue;
    await rm(join(scratchRoot(), entry.name), { recursive: true, force: true });
  }
}

/**
 * Remove what a previous run left behind.
 *
 * A container outlives the process that started it if that process was killed
 * rather than stopped, and a scratch directory outlives a thread deleted on
 * another device. Each half is independent, so one failing does not skip the
 * other.
 */
export async function cleanupSandbox(liveThreadIds: Iterable<string>): Promise<void> {
  await Promise.allSettled([removeContainers(), removeOrphans(new Set(liveThreadIds))]);
}

/**
 * `cleanupSandbox`, started and forgotten.
 *
 * For the two entry points that serve. Not awaited and never throwing: a
 * missing runtime or a slow daemon must not delay or prevent startup, and
 * there is nothing useful to tell anyone if tidying up did not work.
 */
export function cleanupAtStartup(db: Db): void {
  void (async () => {
    try {
      const rows = await db
        .select({ id: threads.id })
        .from(threads)
        .where(isNull(threads.deletedAt));
      await cleanupSandbox(rows.map((row) => row.id));
    } catch {
      // Best effort; see above.
    }
  })();
}
