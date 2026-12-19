/**
 * Moving memory out of the database, once.
 *
 * Memory used to be rows in a `memories` table and is now a folder of files
 * (`store.ts`). The step in `db/migrate.ts` that drops the table calls this
 * first, inside the same transaction, because after the drop the files are the
 * only copy there is. Everything here is arranged around that:
 *
 *   - Every row, deleted ones included, is first written to a JSON file under
 *     `backups/`. Whatever the rest of this does or fails to do, the original
 *     data is on disk in a form that needs no ModelDock to read.
 *   - It throws rather than continuing past a row it could not write. The
 *     transaction rolls back, the table is still there, and the next open
 *     tries again.
 *   - A file that already exists for an id is left alone. That makes the retry
 *     safe, and it means a file the person has since edited is never replaced
 *     by the older row it came from.
 *
 * Raw SQL through the better-sqlite3 handle, not drizzle: `schema.ts` no
 * longer describes this table, and this is the last code that will ever read it.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type BetterSqlite3 from "better-sqlite3";

import { backupsPath } from "../config.js";
import { createMemory, hasMemory, isMemoryId } from "./store.js";

interface Row {
  id: string;
  scope: string;
  project_id: string | null;
  kind: string;
  title: string;
  body: string;
  source_thread_id: string | null;
  pinned: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

function backUp(rows: Row[]): string {
  const dir = backupsPath();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The directory may predate this and be more open than it should be for
  // what is about to go in it.
  if (process.platform !== "win32") chmodSync(dir, 0o700);

  // Colons are not allowed in a Windows filename.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(dir, `memories-${stamp}.json`);
  writeFileSync(file, `${JSON.stringify(rows, null, 2)}\n`, { mode: 0o600 });
  return file;
}

export function exportMemories(sqlite: BetterSqlite3.Database): void {
  // Checked before touching the filesystem: nearly every open of nearly every
  // database — a new install, each test's `:memory:` store — ends here.
  const exists = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories'")
    .get();
  if (!exists) return;

  const rows = sqlite.prepare("SELECT * FROM memories ORDER BY created_at, id").all() as Row[];
  if (rows.length === 0) return;

  const backup = backUp(rows);

  const expected: string[] = [];
  const unplaced: string[] = [];

  for (const row of rows) {
    // Deleted memories stay deleted. They are in the backup and nowhere else.
    if (row.deleted_at !== null) continue;

    const scope = row.scope === "project" ? "project" : "global";

    // Ids are path segments now. One that could not be a filename can only
    // have arrived by sync from something misbehaving, and it must not be able
    // to stop the database opening — so it stays in the backup, and says so.
    if (!isMemoryId(row.id) || (scope === "project" && !isMemoryId(row.project_id))) {
      unplaced.push(row.id);
      continue;
    }

    expected.push(row.id);
    if (hasMemory(row.id)) continue;

    createMemory({
      id: row.id,
      scope,
      projectId: scope === "project" ? row.project_id : null,
      kind: row.kind,
      title: row.title,
      body: row.body,
      sourceThreadId: row.source_thread_id,
      pinned: row.pinned === 1,
      createdAt: row.created_at,
      // The file's mtime is its `updatedAt`, so ordering survives the move.
      updatedAt: row.updated_at,
    });
  }

  // The table is dropped as soon as this returns, so "probably wrote them" is
  // not good enough.
  const missing = expected.filter((id) => !hasMemory(id));
  if (missing.length > 0) {
    throw new Error(
      `Memory export stopped: no file was written for ${missing.join(", ")}. Nothing was removed from the database; the rows are also in ${backup}.`,
    );
  }

  if (unplaced.length > 0) {
    // stderr, because under `modeldock mcp` stdout is the protocol channel.
    console.error(
      `modeldock: ${unplaced.length} memories had ids that cannot be filenames and were not turned into files. They are kept in ${backup}.`,
    );
  }
}
