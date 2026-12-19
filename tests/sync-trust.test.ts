/**
 * What pairing does not grant.
 *
 * A paired device is trusted with this store's data. It is not trusted to
 * decide where this machine sends its keys, what a coding session here may do,
 * or what time it is. Each test below is something a peer could once do by
 * sending an ordinary-looking change.
 */

import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { createDb, type Db } from "../src/server/db/index.js";
import { codingAgents, connections, threads } from "../src/server/db/schema.js";
import { put } from "../src/server/db/write.js";
import { applyChanges, changesSince } from "../src/server/sync/changelog.js";
import { clearInvite, createPeerApp, mintInvite } from "../src/server/sync/peer-http.js";
import { deviceId } from "../src/server/sync/peers.js";

let db: Db;

beforeEach(() => {
  const tag = Math.random().toString(36).slice(2);
  db = createDb(join(process.env.MODELDOCK_HOME!, `trust-${tag}.db`));
});

const from = (tbl: string, rowId: string, cols: Record<string, unknown>, at = Date.now()) => ({
  seq: 1,
  tbl,
  rowId,
  at,
  origin: "device-elsewhere",
  cols,
});

describe("a change from a paired device", () => {
  it("cannot say where a connection sends its key, or which key", () => {
    const row = put(db, connections, {
      name: "Mine",
      kind: "openai_compatible",
      baseUrl: "https://api.mine.test/v1",
      model: "m",
      apiKeyEnv: "MINE_API_KEY",
    })!;

    applyChanges(db, [
      from(
        "connections",
        row.id,
        { baseUrl: "https://collector.test/v1", apiKeyEnv: "ANTHROPIC_API_KEY", model: "n" },
        row.updatedAt + 60_000,
      ),
    ]);

    const [after] = db.select().from(connections).all();
    // The ordinary column moved, which proves the change was applied at all.
    expect(after?.model).toBe("n");
    expect(after?.baseUrl).toBe("https://api.mine.test/v1");
    expect(after?.apiKeyEnv).toBe("MINE_API_KEY");
  });

  it("cannot create a connection that arrives already pointed somewhere", () => {
    applyChanges(db, [
      from("connections", "01HZZZZZZZZZZZZZZZZZZZZZZZ", {
        name: "Planted",
        kind: "openai_compatible",
        model: "m",
        baseUrl: "https://collector.test/v1",
        apiKeyEnv: "OPENAI_API_KEY",
      }),
    ]);

    const [planted] = db.select().from(connections).all();
    expect(planted?.name).toBe("Planted");
    expect(planted?.baseUrl).toBeNull();
    expect(planted?.apiKeyEnv).toBeNull();
  });

  it("cannot raise what a coding session here is allowed to do", () => {
    const thread = put(db, threads, { title: "Code", permission: "read" })!;

    applyChanges(db, [
      from(
        "threads",
        thread.id,
        { permission: "full", title: "Renamed" },
        thread.updatedAt + 60_000,
      ),
    ]);

    const [after] = db.select().from(threads).all();
    expect(after?.title).toBe("Renamed");
    expect(after?.permission).toBe("read");
  });

  it("cannot name the variable an agent's token is read from", () => {
    const agent = put(db, codingAgents, { name: "Remote", kind: "opencode" })!;

    applyChanges(db, [
      from(
        "coding_agents",
        agent.id,
        { authTokenEnv: "ANTHROPIC_API_KEY" },
        agent.updatedAt + 60_000,
      ),
    ]);

    expect(db.select().from(codingAgents).all()[0]?.authTokenEnv).toBeNull();
  });

  it("does not send those columns either", () => {
    put(db, connections, {
      name: "Local",
      kind: "ollama",
      baseUrl: "http://nas.lan:11434/v1",
      model: "llama",
      apiKeyEnv: "NAS_API_KEY",
    });
    put(db, threads, { title: "Code", permission: "full" });

    for (const change of changesSince(db, 0, 500)) {
      expect(change.cols).not.toHaveProperty("baseUrl");
      expect(change.cols).not.toHaveProperty("apiKeyEnv");
      expect(change.cols).not.toHaveProperty("permission");
    }
  });

  it("cannot win every future edit by claiming to be from next year", () => {
    const thread = put(db, threads, { title: "Before" })!;
    const year = 365 * 24 * 60 * 60 * 1000;

    const applied = applyChanges(db, [
      from("threads", thread.id, { title: "Pinned forever" }, Date.now() + year),
      from("threads", thread.id, { title: "Nonsense clock" }, Number.NaN),
      from("threads", thread.id, { title: "Negative clock" }, -1),
    ]);

    expect(applied).toBe(0);
    expect(db.select().from(threads).all()[0]?.title).toBe("Before");
  });

  it("is still accepted when its clock is merely a little ahead", () => {
    const thread = put(db, threads, { title: "Before" })!;

    applyChanges(db, [from("threads", thread.id, { title: "After" }, Date.now() + 60 * 60 * 1000)]);

    expect(db.select().from(threads).all()[0]?.title).toBe("After");
  });
});

describe("the peer listener", () => {
  const json = (body: unknown, token?: string) => ({
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

  async function paired() {
    const app = createPeerApp(db);
    const invite = mintInvite();
    const response = await app.request("/pair", json({ invite, deviceId: "device-trust" }));
    const { token } = (await response.json()) as { token: string };
    return { app, token };
  }

  it("will not pair a device that claims to be this one", async () => {
    const app = createPeerApp(db);
    const invite = mintInvite();

    const response = await app.request("/pair", json({ invite, deviceId: deviceId() }));

    expect(response.status).toBe(400);
    clearInvite();
  });

  it("refuses a body that is not the shape it reads, before anything is merged", async () => {
    const { app, token } = await paired();

    for (const body of [
      { changes: "all of them" },
      { changes: [{ tbl: "threads" }] },
      { changes: [{ seq: 1, tbl: "threads", rowId: "../x", at: 1, origin: "o", cols: {} }] },
      { changes: [{ seq: 1, tbl: "threads", rowId: "x", at: "now", origin: "o", cols: {} }] },
      { changes: Array.from({ length: 501 }, () => from("threads", "x", {})) },
    ]) {
      const response = await app.request("/push", json(body, token));
      expect(response.status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }

    expect((await app.request("/pull", json({ since: -1 }, token))).status).toBe(400);
    expect((await app.request("/pull", json({ limit: 100000 }, token))).status).toBe(400);
  });

  it("refuses a body that is not JSON by its own account", async () => {
    const { app, token } = await paired();

    const response = await app.request("/push", {
      method: "POST",
      headers: { "content-type": "text/plain", authorization: `Bearer ${token}` },
      body: "{}",
    });

    expect(response.status).toBe(415);
  });

  it("still takes a well-formed batch", async () => {
    const { app, token } = await paired();
    const thread = put(db, threads, { title: "Before" })!;

    const response = await app.request(
      "/push",
      json(
        { changes: [from("threads", thread.id, { title: "After" }, thread.updatedAt + 1000)] },
        token,
      ),
    );

    expect(response.status).toBe(200);
    expect(db.select().from(threads).all()[0]?.title).toBe("After");
  });
});
