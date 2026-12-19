/**
 * What travels between devices, and what stays on the machine that wrote it.
 *
 * Pure metadata, like `providers/catalog.ts` — no I/O, so the merge rules can
 * be tested without a database.
 *
 * "Does this column mean anything on another machine" is a sync question, not
 * a storage question, so the answer lives here rather than in `schema.ts`.
 * There is one file to read and one file to change. `skip` is typed against
 * the table's own row type, so renaming a column breaks the build instead of
 * silently starting to sync something machine-local.
 */

import { getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";

import { codingAgents, connections, messages, projects, threads, workspace } from "../db/schema.js";

interface Synced<T extends SQLiteTable> {
  table: T;
  /** Columns that describe *this* machine and would be wrong on another. */
  skip: readonly (keyof T["$inferSelect"] & string)[];
}

const synced = <T extends SQLiteTable>(
  table: T,
  skip: readonly (keyof T["$inferSelect"] & string)[],
): Synced<T> => ({ table, skip });

export const SYNCED = [
  /**
   * `script` is code that runs inside this process, with this machine's keys
   * and files in reach, and it is refused in both directions — `syncedColumns`
   * filters what is applied as well as what is sent. Pairing is trust in
   * another device's *data*; a script arriving by sync would be that device
   * running code here. The row still travels, because threads and the workspace
   * point at it, and on the far side it reports that it has no script until
   * someone on that machine deliberately adds one.
   *
   * `baseUrl` and `apiKeyEnv` stay put for the same kind of reason. Together
   * they say "send the value of this variable to this address", and both are
   * read on this machine with this machine's keys. A paired device able to set
   * them could point a connection at a server of its own and name any key held
   * here. So a connection that needs an address or a non-default key arrives
   * on the far side asking for one, exactly as a script does.
   */
  synced(connections, ["script", "baseUrl", "apiKeyEnv"]),

  /** `directory` is a path on the machine that set it. */
  synced(projects, ["directory"]),

  /**
   * `agentSessionId` is an engine's own session handle. Claude Code's
   * `--resume` only works where `~/.claude` holds the session, so the id is
   * meaningless on another machine — ModelDock's own transcript is complete
   * regardless, which is the point of owning the store.
   *
   * `permission` is what a coding session is allowed to do to *this* machine's
   * files and shell. It is a decision made at this keyboard; a level arriving
   * by sync would let another device grant a thread here a shell.
   */
  synced(threads, ["agentSessionId", "permission"]),

  synced(messages, []),

  /**
   * Identity only. Every other column is the result of probing *this* box:
   * an absolute path, the version found there, whether it was detected at all.
   * The row still has to travel because `threads.agentId` is a foreign key and
   * skipping the table would leave it dangling. On the far side `checkAgent`
   * reports the agent as not installed and the Code entry point hides itself,
   * which is exactly right.
   */
  synced(codingAgents, ["command", "args", "version", "baseUrl", "detected", "authTokenEnv"]),

  /**
   * The defaults travel, and per-column merging is exactly what this row wants.
   *
   * The four default settings on it are independent choices — a default model
   * and an image model have nothing to do with each other — so setting one on
   * each of two machines has to keep both. That is the ordinary merge rule
   * doing its job, and the reason this is a row with columns rather than a blob.
   *
   * Both connection ids are safe to send because `connections` syncs whole and
   * applies before this table does.
   *
   * The search and sandbox columns stay put. They describe this machine — an
   * address on its network, a container runtime it has — and they are security
   * settings besides: a paired device must not be able to switch this one's
   * sandbox off or point its searches somewhere else.
   */
  synced(workspace, [
    "searchProvider",
    "searchBaseUrl",
    "searchApiKeyEnv",
    "sandboxEnabled",
    "sandboxImage",
    "sandboxNetwork",
  ]),
] as const;

/**
 * Tables that deliberately never sync.
 *
 * `skills` is a cache of on-disk folders keyed by an absolute `path`. Syncing
 * it would put rows on the peer pointing at directories that do not exist
 * there, which `syncSkills` soft-deletes on its next scan — and the delete
 * would travel back, and the original would be re-created, forever. The folder
 * is the source of truth; `~/.modeldock/skills/` is a directory that syncs
 * perfectly well with any file tool.
 *
 * `changelog` is the log itself.
 *
 * Memory is not in either list because it is no longer a table. It is a folder
 * of files (`memory/store.ts`) and, by decision, does not travel between paired
 * devices at all: the folder can be carried by any file tool, the same answer
 * as for skills. A peer on a version that still has a `memories` table may go
 * on sending its changes; `tableFor` does not know the name, so they are
 * ignored like any other table this version has never heard of.
 */
export const NOT_SYNCED = ["skills", "changelog"] as const;

const BY_NAME: Map<string, { skip: readonly string[]; table: SQLiteTable }> = new Map(
  SYNCED.map((entry) => [
    getTableName(entry.table),
    entry as unknown as { skip: readonly string[]; table: SQLiteTable },
  ]),
);

/** Whether a write to this table should be recorded for other devices. */
export function isLogged(table: string): boolean {
  return BY_NAME.has(table);
}

/**
 * The drizzle table for a name off the wire.
 *
 * Returns undefined for anything not in `SYNCED`, which is the check that keeps
 * a peer from naming `changelog` — or a table this version has never heard of —
 * and having it written to.
 */
export function tableFor(name: string): SQLiteTable | undefined {
  return BY_NAME.get(name)?.table;
}

/**
 * Apply order within a batch.
 *
 * Foreign keys are on, so a message cannot land before its thread and a thread
 * cannot land before its project. Ordering the apply is simpler than switching
 * `foreign_keys` off, and it does not turn off a safety net to do it.
 */
export const APPLY_ORDER: readonly string[] = [
  "connections",
  "coding_agents",
  // After `connections`, both of whose ids it points at.
  "workspace",
  "projects",
  "threads",
  "messages",
];

/** The columns of `table` that may cross to another device. */
export function syncedColumns(table: string, all: readonly string[]): string[] {
  const entry = BY_NAME.get(table);
  if (!entry) return [];

  const skip = new Set<string>(entry.skip);
  return all.filter((column) => !skip.has(column));
}
