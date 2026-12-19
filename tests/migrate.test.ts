/**
 * Upgrading a database that already has someone's work in it.
 *
 * `migrate.ts` warns that `ADD COLUMN` is not idempotent and leans entirely on
 * `user_version` to run each step exactly once — but nothing ever tested a
 * database arriving from an older version, which is the only situation that
 * warning is about. Every other test in this suite starts from an empty file
 * and so only ever exercises the newest schema.
 *
 * These tests build a database at each historical version, put rows in it, and
 * then open it the way the app does.
 */

import Database from "better-sqlite3";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createDb } from "../src/server/db/index.js";
import { MIGRATIONS, runMigrations } from "../src/server/db/migrate.js";
import { findMemory, listMemories } from "../src/server/memory/store.js";

const scratch = () => join(mkdtempSync(join(tmpdir(), "modeldock-migrate-")), "store.db");

/** A database as it stood after `version` migrations, and no further. */
function at(version: number): string {
  const file = scratch();
  const sqlite = new Database(file);

  for (let step = 0; step < version; step++) sqlite.exec(MIGRATIONS[step]!);
  sqlite.pragma(`user_version = ${version}`);
  sqlite.close();

  return file;
}

const columns = (db: ReturnType<typeof createDb>, table: string) =>
  (db.all(`PRAGMA table_info(${table})`) as { name: string }[]).map((row) => row.name);

const version = (db: ReturnType<typeof createDb>) =>
  (db.get("PRAGMA user_version") as { user_version: number }).user_version;

describe("upgrading an existing database", () => {
  it("carries rows forward from the first release", () => {
    const file = at(1);

    const before = new Database(file);
    before.exec(`
      INSERT INTO connections (id, name, kind, model) VALUES ('c1', 'Anthropic', 'anthropic', 'm');
      INSERT INTO threads (id, connection_id, title) VALUES ('t1', 'c1', 'Kept');
      INSERT INTO messages (id, thread_id, role, parts) VALUES ('m1', 't1', 'user', '[]');
    `);
    before.close();

    const db = createDb(file);

    expect(version(db)).toBe(MIGRATIONS.length);
    expect(db.all("SELECT title FROM threads")).toEqual([{ title: "Kept" }]);
    expect(db.all("SELECT id FROM messages")).toEqual([{ id: "m1" }]);

    // The columns each later step added.
    expect(columns(db, "threads")).toEqual(
      expect.arrayContaining(["agent_id", "agent_session_id", "permission"]),
    );
    expect(columns(db, "projects")).toContain("default_agent_id");
    expect(columns(db, "changelog")).toEqual(
      expect.arrayContaining(["seq", "tbl", "row_id", "at", "origin", "cols"]),
    );
  });

  /**
   * The only test here whose cost grows with the project. It builds a database
   * at every historical version and migrates each one the whole way, so adding
   * a migration adds both another database and another step to every earlier
   * one. Twelve file opens today; more with every schema change.
   *
   * Hence a timeout of its own rather than the suite default. This is the test
   * that first ran out of budget on a CI runner — at 7.5s against 5s — and the
   * number here is chosen to stay true for a good many more migrations rather
   * than to sit just above today's measurement.
   */
  it("upgrades from every intermediate version", () => {
    for (let from = 0; from < MIGRATIONS.length; from++) {
      const db = createDb(at(from));
      // Named so a failure says which starting version broke, rather than
      // pointing at a loop body that ran six times.
      expect(version(db), `upgrading from user_version ${from}`).toBe(MIGRATIONS.length);
      expect(columns(db, "changelog"), `upgrading from user_version ${from}`).toContain("seq");
    }
  }, 60_000);

  it("is a no-op the second time, so `ADD COLUMN` never runs twice", () => {
    const file = at(1);

    expect(version(createDb(file))).toBe(MIGRATIONS.length);
    // The second open is the one that used to fail, permanently, if a step had
    // half-applied.
    expect(() => createDb(file)).not.toThrow();
    expect(version(createDb(file))).toBe(MIGRATIONS.length);
  });

  it("drops the settings table that could never be synced", () => {
    const db = createDb(at(1));

    const tables = (
      db.all("SELECT name FROM sqlite_master WHERE type = 'table'") as { name: string }[]
    ).map((row) => row.name);

    expect(tables).not.toContain("settings");
  });
});

describe("a step that fails", () => {
  it("leaves the version where it was, so the step can be retried", () => {
    const file = at(1);
    const sqlite = new Database(file);

    // Stand in for a step whose second statement throws. The point is that the
    // first statement must not survive it — otherwise the retry replays an
    // `ADD COLUMN` against a column that already exists and fails forever.
    const step = sqlite.transaction(() => {
      sqlite.exec("ALTER TABLE threads ADD COLUMN doomed TEXT;");
      sqlite.exec("THIS IS NOT SQL;");
    });

    expect(() => step()).toThrow();

    const names = (sqlite.pragma("table_info(threads)") as { name: string }[]).map((r) => r.name);
    expect(names).not.toContain("doomed");
    expect(sqlite.pragma("user_version", { simple: true })).toBe(1);
    sqlite.close();
  });
});

/**
 * The one step that moves data out of the database rather than around in it.
 *
 * Everything else in `MIGRATIONS` is SQL, and SQL in a transaction either
 * happened or did not. This step writes files first and drops a table second,
 * so the interesting cases are the ones in between: what is on disk, what is
 * still in the database, and whether trying again is safe.
 */
describe("moving memory out of the database", () => {
  /** The step that drops the table; a database one short of it still has the rows. */
  const STEP = MIGRATIONS.findIndex((sql) => sql.includes("DROP TABLE IF EXISTS memories"));

  const T0 = Date.UTC(2025, 2, 1, 12, 0, 0);
  const DAY = 86_400_000;

  let home: string;
  let previous: string | undefined;

  // A home of its own for each case, so a file one test leaves behind cannot
  // be the reason another passes.
  beforeEach(() => {
    previous = process.env.MODELDOCK_HOME;
    home = mkdtempSync(join(tmpdir(), "modeldock-memory-export-"));
    process.env.MODELDOCK_HOME = home;
  });

  afterEach(() => {
    process.env.MODELDOCK_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });

  const globalFile = (id: string) => join(home, "memory", "global", `${id}.md`);
  const projectFile = (id: string) => join(home, "memory", "projects", "01PROJECT", `${id}.md`);
  const backups = () =>
    existsSync(join(home, "backups")) ? readdirSync(join(home, "backups")).sort() : [];

  /** A store as the last release left it: memories of every kind, and a log that mentions them. */
  function populated(file = scratch()): string {
    const sqlite = new Database(file);
    for (let step = 0; step < STEP; step++) sqlite.exec(MIGRATIONS[step]!);
    sqlite.pragma(`user_version = ${STEP}`);

    sqlite.exec(`
      INSERT INTO projects (id, name, slug) VALUES ('01PROJECT', 'Harbor', 'harbor');
      INSERT INTO threads (id, title) VALUES ('01THREAD', 'Where it was learned');
    `);

    const add = sqlite.prepare(`
      INSERT INTO memories
        (id, scope, project_id, kind, title, body, source_thread_id, pinned, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    add.run(
      "01GLOBAL",
      "global",
      null,
      "preference",
      'Says "pnpm": always',
      "Never npm.\n\nNor yarn.",
      "01THREAD",
      1,
      T0,
      T0 + DAY,
      null,
    );
    add.run(
      "01PLAIN",
      "global",
      null,
      "fact",
      "Ships on Fridays",
      "",
      null,
      0,
      T0 + 2 * DAY,
      T0 + 2 * DAY + 353,
      null,
    );
    add.run(
      "01PROJ",
      "project",
      "01PROJECT",
      "instruction",
      "Harbor uses Postgres 16",
      "Not MySQL.",
      null,
      0,
      T0,
      T0 + 3 * DAY,
      null,
    );
    add.run(
      "01DELETED",
      "global",
      null,
      "fact",
      "Deleted long ago",
      "Should stay gone.",
      null,
      0,
      T0,
      T0 + DAY,
      T0 + 2 * DAY,
    );
    add.run(
      "01DELPROJ",
      "project",
      "01PROJECT",
      "fact",
      "Deleted in a project",
      "",
      null,
      0,
      T0,
      T0,
      T0 + DAY,
    );

    const log = sqlite.prepare(
      "INSERT INTO changelog (tbl, row_id, at, origin, cols) VALUES (?, ?, ?, 'device-a', '[\"title\"]')",
    );
    log.run("memories", "01GLOBAL", T0);
    log.run("threads", "01THREAD", T0);
    log.run("memories", "01DELETED", T0 + DAY);
    log.run("memories", "01PROJ", T0 + 3 * DAY);

    sqlite.close();
    return file;
  }

  const tableNames = (sqlite: Database.Database) =>
    (sqlite.prepare("SELECT name FROM sqlite_master").all() as { name: string }[]).map(
      (row) => row.name,
    );

  it("has its hook attached to the step that drops the table", async () => {
    const { BEFORE } = await import("../src/server/db/migrate.js");
    expect(STEP).toBeGreaterThan(0);
    expect(Object.keys(BEFORE)).toEqual([String(STEP)]);
  });

  it("writes a file per live memory, with its content and its age", () => {
    const db = createDb(populated());

    expect(readFileSync(globalFile("01GLOBAL"), "utf8")).toBe(
      [
        "---",
        'title: "Says \\"pnpm\\": always"',
        "kind: preference",
        "pinned: true",
        "source_thread: 01THREAD",
        `created: ${new Date(T0).toISOString()}`,
        "---",
        "",
        "Never npm.",
        "",
        "Nor yarn.",
        "",
      ].join("\n"),
    );

    expect(findMemory("01GLOBAL")).toEqual({
      id: "01GLOBAL",
      scope: "global",
      projectId: null,
      kind: "preference",
      title: 'Says "pnpm": always',
      body: "Never npm.\n\nNor yarn.",
      sourceThreadId: "01THREAD",
      pinned: true,
      createdAt: T0,
      updatedAt: T0 + DAY,
    });
    expect(findMemory("01PROJ")).toMatchObject({
      scope: "project",
      projectId: "01PROJECT",
      kind: "instruction",
      title: "Harbor uses Postgres 16",
      body: "Not MySQL.",
      updatedAt: T0 + 3 * DAY,
    });
    expect(existsSync(projectFile("01PROJ"))).toBe(true);
    // Real timestamps are not whole seconds, and the file keeps the milliseconds.
    expect(Math.round(statSync(globalFile("01PLAIN")).mtimeMs)).toBe(T0 + 2 * DAY + 353);
    expect(findMemory("01PLAIN")?.updatedAt).toBe(T0 + 2 * DAY + 353);

    // The order the Memory screen showed is the order it still shows.
    expect(listMemories().map((row) => row.id)).toEqual(["01GLOBAL", "01PROJ", "01PLAIN"]);

    expect(version(db)).toBe(MIGRATIONS.length);
  });

  it("does not bring a deleted memory back, but keeps it in the backup", () => {
    createDb(populated());

    expect(findMemory("01DELETED")).toBeNull();
    expect(findMemory("01DELPROJ")).toBeNull();
    expect(existsSync(join(home, "memory", ".trash"))).toBe(false);

    const [name, ...rest] = backups();
    expect(rest).toEqual([]);
    expect(name).toMatch(/^memories-.*\.json$/);

    const rows = JSON.parse(readFileSync(join(home, "backups", name!), "utf8")) as {
      id: string;
      deleted_at: number | null;
      body: string;
    }[];
    expect(rows.map((row) => row.id).sort()).toEqual(
      ["01DELETED", "01DELPROJ", "01GLOBAL", "01PLAIN", "01PROJ"].sort(),
    );
    expect(rows.find((row) => row.id === "01DELETED")).toMatchObject({
      title: "Deleted long ago",
      body: "Should stay gone.",
      deleted_at: T0 + 2 * DAY,
    });
    expect(rows.find((row) => row.id === "01GLOBAL")).toMatchObject({
      scope: "global",
      kind: "preference",
      source_thread_id: "01THREAD",
      pinned: 1,
      created_at: T0,
      updated_at: T0 + DAY,
    });

    if (process.platform !== "win32") {
      expect(statSync(join(home, "backups")).mode & 0o777).toBe(0o700);
      expect(statSync(join(home, "backups", name!)).mode & 0o777).toBe(0o600);
    }
  });

  it("drops the table, its indexes and its changelog rows, and nothing else", () => {
    const file = populated();
    createDb(file);

    const sqlite = new Database(file);
    const names = tableNames(sqlite);
    expect(names).not.toContain("memories");
    expect(names).not.toContain("memories_scope_idx");
    expect(names).not.toContain("memories_live_idx");

    expect(sqlite.prepare("SELECT tbl, row_id FROM changelog").all()).toEqual([
      { tbl: "threads", row_id: "01THREAD" },
    ]);
    // What the memories pointed at is untouched.
    expect(sqlite.prepare("SELECT id FROM threads").all()).toEqual([{ id: "01THREAD" }]);
    expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
    sqlite.close();
  });

  it("does nothing the second time the database is opened", () => {
    const file = populated();
    createDb(file);

    // An edit made after the move must not be undone by a later open.
    writeFileSync(globalFile("01PLAIN"), "Rewritten since.\n");
    const before = backups();

    const db = createDb(file);

    expect(version(db)).toBe(MIGRATIONS.length);
    expect(backups()).toEqual(before);
    expect(readFileSync(globalFile("01PLAIN"), "utf8")).toBe("Rewritten since.\n");
    expect(listMemories()).toHaveLength(3);
  });

  it("never replaces a file that is already there for an id", () => {
    mkdirSync(join(home, "memory", "global"), { recursive: true });
    writeFileSync(globalFile("01GLOBAL"), "My own words, written first.\n");

    createDb(populated());

    expect(readFileSync(globalFile("01GLOBAL"), "utf8")).toBe("My own words, written first.\n");
    // The others were still written, and the row is still in the backup.
    expect(findMemory("01PLAIN")?.title).toBe("Ships on Fridays");
    expect(readFileSync(join(home, "backups", backups()[0]!), "utf8")).toContain("Never npm.");
  });

  it("leaves the table exactly as it was when a file cannot be written, and succeeds on retry", () => {
    const file = populated();

    // A directory where 01PROJ's file has to go: the rename cannot land.
    mkdirSync(projectFile("01PROJ"), { recursive: true });

    const sqlite = new Database(file);
    expect(() => runMigrations(sqlite)).toThrow();

    expect(sqlite.pragma("user_version", { simple: true })).toBe(STEP);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM memories").get()).toEqual({ n: 5 });
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM changelog WHERE tbl = 'memories'").get(),
    ).toEqual({ n: 3 });
    expect(tableNames(sqlite)).toContain("memories_scope_idx");
    // Even the failed attempt left a copy of everything.
    expect(backups()).toHaveLength(1);
    // And no half-written temporary file where the scanner or a person would trip on it.
    expect(readdirSync(join(home, "memory", "projects", "01PROJECT"))).toEqual(["01PROJ.md"]);

    // The files that did get written are edited before the retry...
    writeFileSync(globalFile("01PLAIN"), "Edited between attempts.\n");
    rmSync(projectFile("01PROJ"), { recursive: true });

    // ...which neither clobbers them nor trips over them.
    expect(() => runMigrations(sqlite)).not.toThrow();

    expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
    expect(tableNames(sqlite)).not.toContain("memories");
    expect(readFileSync(globalFile("01PLAIN"), "utf8")).toBe("Edited between attempts.\n");
    expect(findMemory("01PROJ")?.body).toBe("Not MySQL.");
    sqlite.close();
  });

  it("throws rather than dropping the table when a file is missing for a reason it cannot see", () => {
    const file = populated();
    // A file where the `global` directory belongs: nothing can be created under it.
    mkdirSync(join(home, "memory"), { recursive: true });
    writeFileSync(join(home, "memory", "global"), "in the way");

    const sqlite = new Database(file);
    expect(() => runMigrations(sqlite)).toThrow();
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM memories").get()).toEqual({ n: 5 });
    expect(sqlite.pragma("user_version", { simple: true })).toBe(STEP);
    sqlite.close();
  });

  it("touches no disk at all when there is nothing to move", () => {
    const sqlite = new Database(":memory:");
    for (let step = 0; step < STEP; step++) sqlite.exec(MIGRATIONS[step]!);
    sqlite.pragma(`user_version = ${STEP}`);

    runMigrations(sqlite);

    expect(tableNames(sqlite)).not.toContain("memories");
    expect(existsSync(join(home, "memory"))).toBe(false);
    expect(existsSync(join(home, "backups"))).toBe(false);
    sqlite.close();
  });

  it("works for a database that is only in memory", () => {
    const sqlite = new Database(":memory:");
    for (let step = 0; step < STEP; step++) sqlite.exec(MIGRATIONS[step]!);
    sqlite.pragma(`user_version = ${STEP}`);
    sqlite.exec(
      "INSERT INTO memories (id, scope, title, body) VALUES ('01ONLY', 'global', 'In memory', 'Only.')",
    );

    runMigrations(sqlite);

    expect(findMemory("01ONLY")).toMatchObject({ title: "In memory", body: "Only." });
    expect(backups()).toHaveLength(1);
    sqlite.close();
  });

  it("does not let an id that cannot be a filename stop the database opening", () => {
    const file = populated();
    const sqlite = new Database(file);
    // Only something misbehaving on the other end of a sync could have written these.
    sqlite.exec(`
      INSERT INTO memories (id, scope, title, body) VALUES ('../../escape', 'global', 'Traversal', 'x');
      INSERT INTO memories (id, scope, title, body) VALUES ('01ORPHAN', 'project', 'No project', 'y');
    `);

    expect(() => runMigrations(sqlite)).not.toThrow();
    sqlite.close();

    expect(listMemories()).toHaveLength(3);
    expect(existsSync(join(home, "escape.md"))).toBe(false);
    expect(existsSync(join(home, "..", "escape.md"))).toBe(false);
    const saved = readFileSync(join(home, "backups", backups()[0]!), "utf8");
    expect(saved).toContain("../../escape");
    expect(saved).toContain("01ORPHAN");
  });
});
