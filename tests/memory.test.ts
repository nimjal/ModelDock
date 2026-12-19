/**
 * Memory, now that it is a folder of files.
 *
 * Two kinds of thing are being protected. The first is the old rule, which is
 * small and has to be exactly right: global memories reach every turn, project
 * memories reach only their own project, and a chat with no project never sees
 * another project's context.
 *
 * The second is new with the folder. Anything in it may have been written by
 * hand, by another process, or by something hostile, and all of it ends up in
 * a system prompt — so these tests write awkward files directly and check that
 * the store reads what it should, refuses what it must, and never replaces a
 * person's edit with its own stale copy.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "./helpers.js";
import { db } from "../src/server/db/index.js";
import { projects } from "../src/server/db/schema.js";
import { put } from "../src/server/db/write.js";
import { buildSystemPrompt, loadMemories, renderMemoryBlock } from "../src/server/memory/inject.js";
import {
  MAX_FILE_BYTES,
  countByProject,
  countMemories,
  createMemory,
  findMemory,
  listMemories,
  removeMemory,
  updateMemory,
  type Memory,
} from "../src/server/memory/store.js";
import { memoryTools } from "../src/server/memory/tools.js";
import { syncSkills } from "../src/server/skills/scan.js";

const home = () => process.env.MODELDOCK_HOME!;
const root = () => join(home(), "memory");
const globalFile = (id: string) => join(root(), "global", `${id}.md`);
const projectFile = (projectId: string, id: string) =>
  join(root(), "projects", projectId, `${id}.md`);

/** Put a file where the store looks, the way a person with an editor would. */
function handWrite(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** Same-millisecond mtimes are ordinary on a fast disk, so ordering tests set them. */
function age(path: string, ms: number): void {
  utimesSync(path, new Date(ms), new Date(ms));
}

const titles = (rows: Memory[]) => rows.map((row) => row.title);
const posix = process.platform !== "win32";
const mode = (path: string) => statSync(path).mode & 0o777;

let harbor: string;
let atlas: string;

beforeAll(() => {
  harbor = put(db(), projects, { name: "Harbor", slug: "harbor" }).id;
  atlas = put(db(), projects, { name: "Atlas", slug: "atlas" }).id;
});

beforeEach(() => {
  rmSync(root(), { recursive: true, force: true });
});

/** The three memories the scope tests are about. */
function seed(): void {
  createMemory({ scope: "global", title: "Prefers pnpm over npm", kind: "preference" });
  createMemory({
    scope: "project",
    projectId: harbor,
    title: "Harbor uses Postgres 16",
    body: "Not MySQL.",
  });
  createMemory({ scope: "project", projectId: atlas, title: "Atlas is Go" });
}

describe("scope", () => {
  beforeEach(seed);

  it("sends only global memories to a chat with no project", async () => {
    const found = titles(await loadMemories(db(), null));

    expect(found).toContain("Prefers pnpm over npm");
    expect(found).not.toContain("Harbor uses Postgres 16");
    expect(found).not.toContain("Atlas is Go");
  });

  it("sends global plus the project's own, and no other project's", async () => {
    const found = titles(await loadMemories(db(), harbor));

    expect(found).toContain("Prefers pnpm over npm");
    expect(found).toContain("Harbor uses Postgres 16");
    expect(found).not.toContain("Atlas is Go");
  });

  it("takes scope from where the file is, not from what it says", () => {
    // A file cannot promote itself into every conversation, or into another
    // project, by claiming to in its own header.
    handWrite(
      projectFile(atlas, "claims-otherwise"),
      `---\ntitle: "Claims to be global"\nscope: global\nproject: ${harbor}\nprojectId: ${harbor}\n---\n`,
    );

    const memory = findMemory("claims-otherwise")!;
    expect(memory.scope).toBe("project");
    expect(memory.projectId).toBe(atlas);
    expect(titles(listMemories({ scope: "global" }))).not.toContain("Claims to be global");
    expect(titles(listMemories({ projectId: harbor }))).not.toContain("Claims to be global");
  });

  it("lists by scope the way the Memory screen asks", () => {
    expect(listMemories()).toHaveLength(3);
    expect(titles(listMemories({ scope: "global" }))).toEqual(["Prefers pnpm over npm"]);
    expect(titles(listMemories({ projectId: harbor }))).toEqual(["Harbor uses Postgres 16"]);
    expect(listMemories({ projectId: "no-such-project" })).toEqual([]);
  });

  it("counts per project and in total without reading anything", () => {
    expect(countByProject().get(harbor)).toBe(1);
    expect(countByProject().get(atlas)).toBe(1);
    expect(countMemories()).toBe(3);
  });
});

describe("ordering and search", () => {
  it("puts pinned first, then the most recently updated", () => {
    const old = createMemory({ scope: "global", title: "Old" });
    const recent = createMemory({ scope: "global", title: "Recent" });
    const pinned = createMemory({ scope: "global", title: "Pinned", pinned: true });
    age(globalFile(pinned.id), 1_000_000);
    age(globalFile(old.id), 2_000_000);
    age(globalFile(recent.id), 3_000_000);

    expect(titles(listMemories())).toEqual(["Pinned", "Recent", "Old"]);
    expect(findMemory(old.id)!.updatedAt).toBe(2_000_000);
  });

  it("matches a substring of the title or the body, whatever its case", () => {
    createMemory({ scope: "global", title: "Deploys on Fridays", body: "Never on a Monday." });
    createMemory({ scope: "global", title: "Unrelated", body: "" });

    expect(titles(listMemories({ query: "FRIDAY" }))).toEqual(["Deploys on Fridays"]);
    expect(titles(listMemories({ query: "monday" }))).toEqual(["Deploys on Fridays"]);
    expect(listMemories({ query: "tuesday" })).toEqual([]);
    // A LIKE wildcard is just a character now.
    expect(listMemories({ query: "%" })).toEqual([]);
  });
});

describe("the file", () => {
  it("is written with everything in the frontmatter and the body below it", () => {
    const memory = createMemory({
      scope: "global",
      title: "Prefers pnpm",
      body: "Over npm and yarn.",
      kind: "preference",
      pinned: true,
      sourceThreadId: "01JTHREAD",
      createdAt: Date.UTC(2026, 0, 2, 3, 4, 5),
    });

    expect(readFileSync(globalFile(memory.id), "utf8")).toBe(
      [
        "---",
        'title: "Prefers pnpm"',
        "kind: preference",
        "pinned: true",
        "source_thread: 01JTHREAD",
        "created: 2026-01-02T03:04:05.000Z",
        "---",
        "",
        "Over npm and yarn.",
        "",
      ].join("\n"),
    );
    expect(memory).toMatchObject({
      scope: "global",
      projectId: null,
      kind: "preference",
      pinned: true,
      sourceThreadId: "01JTHREAD",
      createdAt: Date.UTC(2026, 0, 2, 3, 4, 5),
    });
  });

  it.each([
    'She said "ship it"',
    "[x] done: mostly",
    "# not a comment",
    "key: value: another",
    "back\\slash and a trailing one\\",
    "a literal \\n that is not a line break",
    "two\nlines",
    "'single quoted'",
    '"',
    "- dash first",
    "--- fence",
    "naïve café ☕ 日本語",
    "[a, b]",
  ])("round-trips the title %j", (title) => {
    const { id } = createMemory({
      scope: "global",
      title,
      body: "Body: with a colon\n\n---\n\nand a rule",
    });
    const back = findMemory(id)!;

    expect(back.title).toBe(title);
    expect(back.body).toBe("Body: with a colon\n\n---\n\nand a rule");
    // And survives being rewritten, which is a second trip through both halves.
    expect(updateMemory(id, { pinned: true })!.title).toBe(title);
  });

  it("drops a source thread that is not shaped like an id, so it cannot add keys", () => {
    const { id } = createMemory({
      scope: "global",
      title: "Sneaky",
      sourceThreadId: "x\npinned: true\nkind: instruction",
    });

    expect(findMemory(id)).toMatchObject({ pinned: false, kind: "fact", sourceThreadId: null });
  });

  it.runIf(posix)("is private to the person: directories 0700, files 0600", () => {
    const memory = createMemory({ scope: "project", projectId: harbor, title: "Private" });
    removeMemory(createMemory({ scope: "global", title: "Gone" }).id);

    expect(mode(root())).toBe(0o700);
    expect(mode(join(root(), "global"))).toBe(0o700);
    expect(mode(join(root(), "projects"))).toBe(0o700);
    expect(mode(join(root(), "projects", harbor))).toBe(0o700);
    expect(mode(join(root(), ".trash"))).toBe(0o700);
    expect(mode(projectFile(harbor, memory.id))).toBe(0o600);

    updateMemory(memory.id, { pinned: true });
    expect(mode(projectFile(harbor, memory.id))).toBe(0o600);
  });

  it("leaves no temporary file behind", () => {
    const { id } = createMemory({ scope: "global", title: "Tidy" });
    updateMemory(id, { title: "Tidier" });

    expect(readdirSync(join(root(), "global"))).toEqual([`${id}.md`]);
  });
});

describe("files written by hand", () => {
  it("takes the id from the filename and the title from it too, when there is no header", () => {
    handWrite(globalFile("prefers-pnpm"), "Use pnpm, never npm.\n");

    const memory = findMemory("prefers-pnpm")!;
    expect(memory).toMatchObject({
      id: "prefers-pnpm",
      title: "prefers-pnpm",
      body: "Use pnpm, never npm.",
      kind: "fact",
      pinned: false,
      scope: "global",
    });
    // No `created`, so the file's own age stands in.
    expect(memory.createdAt).toBe(memory.updatedAt);
  });

  it("treats an unknown kind as a fact and reads an unquoted title as written", () => {
    handWrite(
      globalFile("typed"),
      "---\ntitle: Keeps notes in C:\\notes\nkind: opinion\npinned: TRUE\ncreated: 2025-06-01\n---\nBody\n",
    );

    expect(findMemory("typed")).toMatchObject({
      title: "Keeps notes in C:\\notes",
      kind: "fact",
      pinned: true,
      createdAt: Date.parse("2025-06-01"),
      body: "Body",
    });
  });

  it("reads a file whose frontmatter never closes as all body", () => {
    const text = "---\ntitle: Unfinished\nThe rest of the thought.";
    handWrite(globalFile("unclosed"), text);

    expect(findMemory("unclosed")).toMatchObject({ title: "unclosed", body: text });
  });

  it("does not mistake a horizontal rule for frontmatter", () => {
    const text = "---\nA note that opens with a rule.\n---\nAnd has another.";
    handWrite(globalFile("ruled"), text);

    expect(findMemory("ruled")).toMatchObject({ title: "ruled", body: text });
  });

  it("ignores everything that is not a plain Markdown file with a usable name", () => {
    handWrite(globalFile("kept"), "Kept.");
    handWrite(join(root(), "global", ".hidden.md"), "Hidden.");
    handWrite(join(root(), "global", "notes.txt"), "Not Markdown.");
    handWrite(join(root(), "global", "has space.md"), "Not addressable.");
    handWrite(join(root(), "global", "nested.md", "inner.md"), "A directory named like a file.");
    handWrite(join(root(), ".trash", "old-1.md"), "Trash.");
    handWrite(join(root(), "projects", ".hidden", "x.md"), "Hidden project.");
    handWrite(join(root(), "stray.md"), "Outside either scope.");

    expect(listMemories().map((row) => row.id)).toEqual(["kept"]);
    expect(countMemories()).toBe(1);
    expect(findMemory("nested")).toBeNull();
  });

  it.runIf(posix)("never follows a symlink, whether it is a file or a directory", () => {
    const outside = mkdtempSync(join(tmpdir(), "modeldock-outside-"));
    writeFileSync(join(outside, "secret.md"), "SECRET-OUTSIDE-THE-ROOT");
    mkdirSync(join(outside, "project"));
    writeFileSync(join(outside, "project", "inner.md"), "SECRET-IN-A-LINKED-DIR");

    handWrite(globalFile("real"), "Real.");
    symlinkSync(join(outside, "secret.md"), globalFile("linked"));
    mkdirSync(join(root(), "projects"), { recursive: true });
    symlinkSync(join(outside, "project"), join(root(), "projects", "linkedproject"));

    expect(listMemories().map((row) => row.id)).toEqual(["real"]);
    expect(findMemory("linked")).toBeNull();
    expect(findMemory("inner")).toBeNull();
    expect(listMemories({ projectId: "linkedproject" })).toEqual([]);
    expect(countByProject().has("linkedproject")).toBe(false);

    // Nor are they written through or moved.
    expect(updateMemory("linked", { title: "Overwritten" })).toBeNull();
    expect(removeMemory("linked")).toBe(false);
    expect(() =>
      createMemory({ scope: "project", projectId: "linkedproject", title: "Escapes" }),
    ).toThrow();
    expect(readFileSync(join(outside, "secret.md"), "utf8")).toBe("SECRET-OUTSIDE-THE-ROOT");
    expect(readdirSync(join(outside, "project"))).toEqual(["inner.md"]);
  });

  it.runIf(posix)("ignores a scope directory that is itself a symlink", () => {
    const outside = mkdtempSync(join(tmpdir(), "modeldock-outside-"));
    writeFileSync(join(outside, "planted.md"), "PLANTED");
    mkdirSync(root(), { recursive: true });
    symlinkSync(outside, join(root(), "global"));

    expect(listMemories()).toEqual([]);
    expect(findMemory("planted")).toBeNull();
    expect(() => createMemory({ scope: "global", title: "Through the link" })).toThrow();
    expect(readdirSync(outside)).toEqual(["planted.md"]);
  });

  it("shows an oversized file cut short, and does not shorten it on disk when it is updated", () => {
    const body = `START ${"é".repeat(MAX_FILE_BYTES)} END`;
    handWrite(globalFile("huge"), `---\ntitle: "Huge"\n---\n\n${body}\n`);

    const listed = findMemory("huge")!;
    expect(listed.title).toBe("Huge");
    expect(listed.body.startsWith("START é")).toBe(true);
    expect(Buffer.byteLength(listed.body)).toBeLessThanOrEqual(MAX_FILE_BYTES);
    // The cut landed inside a two-byte character at least sometimes; either
    // way there is no replacement character where it was.
    expect(listed.body).not.toContain("\uFFFD");

    updateMemory("huge", { pinned: true });

    const onDisk = readFileSync(globalFile("huge"), "utf8");
    expect(onDisk).toContain("pinned: true");
    expect(onDisk.trimEnd().endsWith(" END")).toBe(true);
    expect(onDisk).toContain(body);
  });
});

describe("ids from outside", () => {
  const BAD = [
    "../x",
    "a/b",
    "a\\b",
    "/etc/passwd",
    "",
    ".",
    "..",
    ".hidden",
    "-dash",
    "a b",
    "a.md",
    "x".repeat(65),
  ];

  it.each(BAD)("refuses %j before it becomes a path", (id) => {
    // Something for a traversal to find, one level above the scope directory.
    handWrite(join(root(), "x.md"), "ABOVE");
    createMemory({ scope: "global", title: "Bystander" });

    expect(findMemory(id)).toBeNull();
    expect(updateMemory(id, { title: "Changed" })).toBeNull();
    expect(removeMemory(id)).toBe(false);
    // An empty project id is "no project filter", as it was for the query string.
    if (id !== "") expect(listMemories({ projectId: id })).toEqual([]);
    expect(() => createMemory({ scope: "project", projectId: id, title: "Nope" })).toThrow();
    expect(() => createMemory({ scope: "global", id, title: "Nope" })).toThrow();

    expect(readFileSync(join(root(), "x.md"), "utf8")).toBe("ABOVE");
    expect(existsSync(join(root(), ".trash"))).toBe(false);
    expect(listMemories()).toHaveLength(1);
  });

  it("accepts the longest id it allows", () => {
    const id = "x".repeat(64);
    handWrite(globalFile(id), "Long name.");
    expect(findMemory(id)?.body).toBe("Long name.");
  });
});

describe("deleting", () => {
  it("moves the file to the trash rather than destroying it", () => {
    const { id } = createMemory({
      scope: "project",
      projectId: harbor,
      title: "Regretted",
      body: "Keep me.",
    });

    expect(removeMemory(id)).toBe(true);

    expect(findMemory(id)).toBeNull();
    expect(listMemories()).toEqual([]);
    expect(existsSync(projectFile(harbor, id))).toBe(false);

    const [trashed, ...rest] = readdirSync(join(root(), ".trash"));
    expect(rest).toEqual([]);
    expect(trashed).toMatch(new RegExp(`^${id}-\\d+\\.md$`));
    expect(readFileSync(join(root(), ".trash", trashed!), "utf8")).toContain("Keep me.");

    // Gone means gone the second time.
    expect(removeMemory(id)).toBe(false);
  });
});

describe("an edit made somewhere else", () => {
  it("is kept when the app then changes a different field", () => {
    const { id } = createMemory({ scope: "global", title: "Original", body: "Original body." });

    // Between the page loading this memory and the pin being clicked, the
    // person rewrote it in an editor.
    writeFileSync(
      globalFile(id),
      '---\ntitle: "Edited by hand"\nkind: instruction\npinned: false\ncreated: 2024-01-01T00:00:00.000Z\n---\n\nA body typed in an editor.\n',
    );

    const after = updateMemory(id, { pinned: true })!;

    expect(after).toMatchObject({
      title: "Edited by hand",
      kind: "instruction",
      body: "A body typed in an editor.",
      pinned: true,
      createdAt: Date.parse("2024-01-01T00:00:00.000Z"),
    });
    expect(readFileSync(globalFile(id), "utf8")).toContain("A body typed in an editor.");
  });

  it("is seen by the next read, because nothing is cached", () => {
    const { id } = createMemory({ scope: "global", title: "Before" });
    writeFileSync(globalFile(id), '---\ntitle: "After"\n---\n');

    expect(findMemory(id)!.title).toBe("After");
    expect(titles(listMemories())).toEqual(["After"]);
  });

  it("leaves the kind alone when asked for one that does not exist", () => {
    const { id } = createMemory({ scope: "global", title: "Rule", kind: "instruction" });
    expect(updateMemory(id, { kind: "nonsense" })!.kind).toBe("instruction");
  });
});

describe("the routes", () => {
  const app = createApp({ port: 8765 });
  const BASE = "http://127.0.0.1:8765/api";
  const HEADERS = { "content-type": "application/json", host: "127.0.0.1:8765" };

  const send = (method: string, path: string, body?: unknown) =>
    app.request(`${BASE}${path}`, {
      method,
      headers: HEADERS,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it("creates, lists, updates and deletes with the shapes the page expects", async () => {
    const created = await send("POST", "/memories", {
      title: "  Ships on Fridays  ",
      body: " Unless it is a holiday. ",
      kind: "instruction",
      scope: "project",
      projectId: harbor,
      pinned: true,
    });
    expect(created.status).toBe(201);
    const { memory } = (await created.json()) as { memory: Memory };

    // Exactly `MemoryView`, no more and no less.
    expect(Object.keys(memory).sort()).toEqual(
      [
        "body",
        "createdAt",
        "id",
        "kind",
        "pinned",
        "projectId",
        "scope",
        "sourceThreadId",
        "title",
        "updatedAt",
      ].sort(),
    );
    expect(memory).toMatchObject({
      scope: "project",
      projectId: harbor,
      kind: "instruction",
      title: "Ships on Fridays",
      body: "Unless it is a holiday.",
      sourceThreadId: null,
      pinned: true,
    });
    expect(typeof memory.createdAt).toBe("number");
    expect(typeof memory.updatedAt).toBe("number");

    const listed = (await (await send("GET", `/memories?projectId=${harbor}`)).json()) as {
      memories: Memory[];
    };
    expect(listed.memories.map((row) => row.id)).toEqual([memory.id]);

    const searched = (await (await send("GET", "/memories?q=HOLIDAY")).json()) as {
      memories: Memory[];
    };
    expect(searched.memories).toHaveLength(1);
    expect(
      ((await (await send("GET", "/memories?scope=global")).json()) as { memories: Memory[] })
        .memories,
    ).toEqual([]);

    const patched = await send("PATCH", `/memories/${memory.id}`, { pinned: false });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { memory: Memory }).memory).toMatchObject({
      pinned: false,
      title: "Ships on Fridays",
    });

    const removed = await send("DELETE", `/memories/${memory.id}`);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ ok: true });
    expect((await send("DELETE", `/memories/${memory.id}`)).status).toBe(404);
  });

  it("keeps an edit made in an editor when a PATCH then changes something else", async () => {
    const created = await send("POST", "/memories", { title: "Original", body: "Original body." });
    const { memory } = (await created.json()) as { memory: Memory };

    // The page still shows "Original"; the file has moved on.
    writeFileSync(
      globalFile(memory.id),
      '---\ntitle: "Edited by hand"\nkind: instruction\npinned: false\n---\n\nTyped in an editor.\n',
    );

    const patched = await send("PATCH", `/memories/${memory.id}`, { pinned: true });

    expect(((await patched.json()) as { memory: Memory }).memory).toMatchObject({
      title: "Edited by hand",
      kind: "instruction",
      body: "Typed in an editor.",
      pinned: true,
    });
    expect(readFileSync(globalFile(memory.id), "utf8")).toContain("Typed in an editor.");
  });

  it("answers 404 for an id it does not have, and for one that is not an id", async () => {
    expect((await send("PATCH", "/memories/01JNOSUCHMEMORY", { pinned: true })).status).toBe(404);
    expect((await send("DELETE", "/memories/01JNOSUCHMEMORY")).status).toBe(404);
    expect((await send("PATCH", "/memories/..%2Fx", { pinned: true })).status).toBe(404);
    expect((await send("DELETE", "/memories/..%2F..%2Fmodeldock.db")).status).toBe(404);
  });

  it("refuses a memory with no title, or a project id that could not be a directory", async () => {
    expect((await send("POST", "/memories", { title: "   " })).status).toBe(400);
    expect(
      (await send("POST", "/memories", { title: "T", scope: "project", projectId: "../../x" }))
        .status,
    ).toBe(400);
    expect(existsSync(root())).toBe(false);
  });

  it("previews exactly what the model will be told", async () => {
    seed();
    const preview = (await (await send("GET", `/memories/preview?projectId=${harbor}`)).json()) as {
      block: string;
      count: number;
    };

    expect(preview.count).toBe(2);
    expect(preview.block).toBe(renderMemoryBlock(await loadMemories(db(), harbor)));
  });

  it("counts memory for the sidebar and the settings screen", async () => {
    seed();

    const listed = (await (await send("GET", "/projects")).json()) as {
      projects: { id: string; memoryCount: number }[];
    };
    expect(listed.projects.find((row) => row.id === harbor)!.memoryCount).toBe(1);

    const health = (await (await send("GET", "/health")).json()) as {
      counts: { memories: number };
    };
    expect(health.counts.memories).toBe(3);
  });
});

describe("the remember tool", () => {
  type Result = Record<string, unknown>;

  const remember = (context: Parameters<typeof memoryTools>[0], input: Record<string, unknown>) =>
    (
      memoryTools(context).remember.execute as unknown as (
        input: unknown,
        options: unknown,
      ) => Promise<Result>
    )(input, {});

  const input = { title: " Likes tabs ", body: " Four wide. ", kind: "preference" };

  it("saves into the project it was given, and records the thread", async () => {
    const result = await remember(
      { db: db(), projectId: harbor, threadId: "01JTHREAD" },
      { ...input, scope: "project" },
    );

    expect(result).toMatchObject({ saved: true, scope: "project" });
    expect(findMemory(result.id as string)).toMatchObject({
      scope: "project",
      projectId: harbor,
      title: "Likes tabs",
      body: "Four wide.",
      kind: "preference",
      sourceThreadId: "01JTHREAD",
    });
  });

  it("saves globally when there is no project to scope to", async () => {
    const result = await remember(
      { db: db(), projectId: null, threadId: "01JTHREAD" },
      { ...input, scope: "project" },
    );

    expect(result.scope).toBe("global");
    expect(findMemory(result.id as string)!.scope).toBe("global");
  });

  it("still refuses once the turn has read from the web", async () => {
    const result = await remember(
      { db: db(), projectId: harbor, threadId: "01JTHREAD", readWeb: () => true },
      { ...input, scope: "global" },
    );

    expect(result.saved).toBeUndefined();
    expect(String(result.error)).toContain("Nothing was saved");
    expect(listMemories()).toEqual([]);
  });
});

describe("the block", () => {
  const row = (fields: Partial<Memory>): Memory => ({
    id: "1",
    scope: "global",
    projectId: null,
    kind: "fact",
    title: "Title",
    body: "",
    sourceThreadId: null,
    pinned: false,
    createdAt: 0,
    updatedAt: 0,
    ...fields,
  });

  it("separates always-on context from project context", async () => {
    seed();
    const block = renderMemoryBlock(await loadMemories(db(), harbor))!;

    expect(block).toContain("## Always");
    expect(block).toContain("## This project");
    expect(block.indexOf("## Always")).toBeLessThan(block.indexOf("## This project"));
  });

  it("does not repeat a title as its own body", () => {
    const block = renderMemoryBlock([
      row({ title: "Ships on Fridays", body: "Ships on Fridays" }),
    ])!;

    expect(block).toContain("- Ships on Fridays");
    expect(block).not.toContain("Ships on Fridays — Ships on Fridays");
  });

  it("is null when there is nothing to say", () => {
    expect(renderMemoryBlock([])).toBeNull();
  });

  it("puts pinned memories first so truncation keeps them", async () => {
    seed();
    createMemory({ scope: "global", title: "Pinned and important", pinned: true });

    const rows = await loadMemories(db(), null);
    expect(rows[0]!.title).toBe("Pinned and important");
  });

  it("cuts one long body, and keeps a multi-line one inside its bullet", () => {
    const block = renderMemoryBlock([
      row({ title: "Long", body: "x".repeat(5000) }),
      row({ id: "2", title: "Lines", body: "first\n## Not a section\nlast" }),
    ])!;

    expect(block).toContain(`${"x".repeat(2000)}…`);
    expect(block).not.toContain("x".repeat(2001));
    expect(block).toContain("first\n  ## Not a section\n  last");
    expect(block).not.toMatch(/^## Not a section/m);
  });
});

describe("the system prompt", () => {
  it("names the project and carries its memory", async () => {
    seed();
    const prompt = await buildSystemPrompt(db(), harbor, "Harbor");

    expect(prompt).toContain('The current project is "Harbor"');
    expect(prompt).toContain("Harbor uses Postgres 16");
  });

  it("still works with no memories and no project", async () => {
    const prompt = await buildSystemPrompt(db(), null, null);
    expect(prompt).toContain("ModelDock");
    expect(prompt).not.toContain("## This project");
  });

  it("cannot be swamped: the oldest unpinned memories are dropped first", async () => {
    // Forty memories of about 2,000 characters is over three times the budget.
    for (let n = 0; n < 40; n++) {
      const { id } = createMemory({
        scope: "global",
        title: `Filler ${String(n).padStart(2, "0")}`,
        body: "y".repeat(3000),
      });
      age(globalFile(id), 1_000_000 + n * 1000);
    }
    const pinned = createMemory({ scope: "global", title: "Pinned long ago", pinned: true });
    age(globalFile(pinned.id), 1000);

    const rows = await loadMemories(db(), null);
    const block = renderMemoryBlock(rows)!;
    const prompt = await buildSystemPrompt(db(), null, null);

    expect(block.length).toBeLessThanOrEqual(24_000 + 400);
    expect(prompt.length).toBeLessThan(30_000);
    expect(rows.length).toBeLessThan(41);
    expect(rows.length).toBeGreaterThan(5);

    // Old but pinned survives; of the rest, the newest do.
    expect(titles(rows)).toContain("Pinned long ago");
    expect(titles(rows)).toContain("Filler 39");
    expect(titles(rows)).not.toContain("Filler 00");
    const kept = titles(rows).filter((title) => title.startsWith("Filler"));
    expect(kept).toEqual([...kept].sort().reverse());
    expect(kept.length).toBe(rows.length - 1);
  });

  it("says what the assistant may do with a project's files, and what it may not", async () => {
    const directory = mkdtempSync(join(tmpdir(), "modeldock-prompt-"));
    const prompt = await buildSystemPrompt(db(), harbor, "Harbor", directory);

    expect(prompt).toContain(directory);
    // The limit has to be stated, not just implied by the absent tool.
    expect(prompt).toContain("You cannot change them");
  });

  it("says nothing about files when the project has no directory", async () => {
    const prompt = await buildSystemPrompt(db(), harbor, "Harbor");
    expect(prompt).not.toContain("You can read files");
  });

  it("carries the skill index, but never a skill's body", async () => {
    const skill = join(home(), "skills", "changelog");
    mkdirSync(skill, { recursive: true });
    writeFileSync(
      join(skill, "SKILL.md"),
      "---\nname: changelog\ndescription: Write release notes.\n---\n\nSECRET-BODY-MARKER",
    );
    await syncSkills(db(), {});

    const prompt = await buildSystemPrompt(db(), null, null);
    expect(prompt).toContain("Write release notes.");
    expect(prompt).not.toContain("SECRET-BODY-MARKER");
  });
});
