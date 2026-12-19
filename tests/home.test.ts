/**
 * The home directory is private.
 *
 * Conversations, memory and keys all live in it. The secret files were always
 * written 0600; the directory and the database were left to the umask, which on
 * most machines means any other account could read every conversation.
 */

import { chmodSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { databasePath, ensureHome, modeldockHome } from "../src/server/config.js";
import { closeDb, db } from "../src/server/db/index.js";
import { sessionToken } from "../src/server/session.js";

const mode = (path: string) => statSync(path).mode & 0o777;

// Windows has no such bits; the profile directory does this job there.
describe.skipIf(process.platform === "win32")("permissions on the home directory", () => {
  it("tightens a directory that already exists and is open to others", () => {
    chmodSync(modeldockHome(), 0o755);

    ensureHome();

    expect(mode(modeldockHome())).toBe(0o700);
  });

  it("is applied by whatever writes there first, not only by the database", () => {
    chmodSync(modeldockHome(), 0o755);

    sessionToken();

    expect(mode(modeldockHome())).toBe(0o700);
  });

  it("keeps the database, and the files SQLite puts beside it, to this account", () => {
    db().run("CREATE TABLE IF NOT EXISTS home_test (id INTEGER)");
    db().run("INSERT INTO home_test VALUES (1)");

    expect(mode(databasePath())).toBe(0o600);
    for (const suffix of ["-wal", "-shm"]) {
      const path = `${databasePath()}${suffix}`;
      try {
        expect(mode(path), suffix).toBe(0o600);
      } catch (error) {
        if ((error as { code?: string }).code !== "ENOENT") throw error;
      }
    }

    closeDb();
  });
});
