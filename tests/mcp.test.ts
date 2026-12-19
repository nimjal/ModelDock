/**
 * Memory over MCP, reading and writing the same folder the app does.
 *
 * `modeldock mcp` is a separate process from the app, and the reason the store
 * keeps no cache. What matters here is therefore less the protocol than the
 * sharing: something saved through a tool is a file the app can list, and a
 * file written any other way is something the tool can find.
 *
 * The server is driven in-process over the SDK's linked in-memory transport,
 * so there is no child process and no stdio to get wrong.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { db } from "../src/server/db/index.js";
import { projects } from "../src/server/db/schema.js";
import { put } from "../src/server/db/write.js";
import { buildMcpServer } from "../src/server/mcp/server.js";
import { createMemory, listMemories } from "../src/server/memory/store.js";

const root = () => join(process.env.MODELDOCK_HOME!, "memory");

let client: Client;
let harbor: string;

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as { type: string; text: string }[];
  return { text: first?.text ?? "", isError: result.isError === true };
}

beforeAll(async () => {
  harbor = put(db(), projects, { name: "Harbor", slug: "harbor" }).id;
  put(db(), projects, { name: "Atlas", slug: "atlas" });

  const [near, far] = InMemoryTransport.createLinkedPair();
  await buildMcpServer(db()).connect(far);
  client = new Client({ name: "test", version: "0" });
  await client.connect(near);
});

afterAll(async () => {
  await client.close();
});

beforeEach(() => {
  rmSync(root(), { recursive: true, force: true });
});

describe("add_memory", () => {
  it("writes a global memory the app can then list", async () => {
    const { text } = await call("add_memory", {
      title: "  Prefers pnpm  ",
      body: "Over npm.",
      kind: "preference",
    });

    expect(text).toBe('Saved "Prefers pnpm" to global memory.');
    expect(listMemories()).toMatchObject([
      {
        scope: "global",
        projectId: null,
        title: "Prefers pnpm",
        body: "Over npm.",
        kind: "preference",
      },
    ]);
  });

  it("files a project memory under the project it named, by slug or by name", async () => {
    await call("add_memory", { title: "Uses Postgres 16", project: "harbor" });
    await call("add_memory", { title: "Deploys from main", project: "Harbor" });

    const saved = listMemories({ projectId: harbor });
    expect(saved.map((row) => row.title).sort()).toEqual(["Deploys from main", "Uses Postgres 16"]);
    expect(listMemories({ scope: "global" })).toEqual([]);
  });

  it("refuses a project it cannot find rather than saving globally", async () => {
    const { text, isError } = await call("add_memory", { title: "Lost", project: "nowhere" });

    expect(isError).toBe(true);
    expect(text).toContain('No project matching "nowhere"');
    expect(listMemories()).toEqual([]);
  });
});

describe("search_memory", () => {
  beforeEach(() => {
    createMemory({ scope: "global", title: "Prefers pnpm", body: "Over npm.", kind: "preference" });
    createMemory({ scope: "project", projectId: harbor, title: "Harbor uses Postgres 16" });
  });

  it("finds global memory, and a project's only when that project is named", async () => {
    expect((await call("search_memory")).text).toBe(
      "- Prefers pnpm — Over npm. (preference, everywhere)",
    );

    const scoped = (await call("search_memory", { project: "harbor" })).text;
    expect(scoped).toContain("- Harbor uses Postgres 16 (fact, this project)");
    expect(scoped).toContain("Prefers pnpm");
  });

  it("matches a substring without regard to case, and says when nothing does", async () => {
    expect((await call("search_memory", { query: "PNPM" })).text).toContain("Prefers pnpm");
    expect((await call("search_memory", { query: "postgres" })).text).toBe("No memories match.");
    expect((await call("search_memory", { query: "postgres", project: "harbor" })).text).toContain(
      "Postgres 16",
    );
  });

  it("sees a file written by hand since the server started", async () => {
    mkdirSync(join(root(), "global"), { recursive: true });
    writeFileSync(join(root(), "global", "tabs.md"), "Indent with tabs, four wide.\n");

    expect((await call("search_memory", { query: "four wide" })).text).toBe(
      "- tabs — Indent with tabs, four wide. (fact, everywhere)",
    );
  });

  it("honours the limit", async () => {
    for (let n = 0; n < 5; n++) createMemory({ scope: "global", title: `Extra ${n}` });
    expect((await call("search_memory", { limit: 2 })).text.split("\n")).toHaveLength(2);
  });
});

describe("list_projects", () => {
  it("names the projects a memory can be scoped to", async () => {
    const { text } = await call("list_projects");
    expect(text).toContain("- Harbor (harbor)");
    expect(text).toContain("- Atlas (atlas)");
  });
});
