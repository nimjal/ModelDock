/**
 * Memory, as a folder of Markdown files.
 *
 * The files are the only store. A memory is something a person should be able
 * to read, write, grep, back up and version with the tools they already have,
 * and a row in SQLite is none of those. So:
 *
 *   <home>/memory/global/<id>.md
 *   <home>/memory/projects/<projectId>/<id>.md
 *
 * The id is the filename stem, and scope and project come from the path and
 * nothing else — a file cannot claim, in its own frontmatter, to belong
 * somewhere it is not.
 *
 * There is deliberately no cache. `modeldock mcp` is a second process writing
 * the same folder and an editor is a third, so anything remembered here would
 * be a guess; every read scans. At the volume a person writes by hand that is
 * a few dozen small files.
 *
 * Synchronous on purpose: the one-time export in `memory/migrate.ts` runs
 * inside a better-sqlite3 transaction, which cannot wait on a promise, and it
 * writes through the same code the app does.
 *
 * Everything in the folder may have been written by hand, so reading is
 * forgiving (see `parse`) and nothing that is not a plain file in a plain
 * directory is ever opened: a symlink in here could point anywhere on disk,
 * and its target would end up in a system prompt.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { ulid } from "ulid";

import { memoryRoot } from "../config.js";
import { asString, parseFrontmatter } from "../skills/frontmatter.js";

export type MemoryScope = "global" | "project";
export type MemoryKind = "fact" | "preference" | "instruction";

/** The same fields the database row carried, so nothing downstream had to change shape. */
export interface Memory {
  id: string;
  scope: MemoryScope;
  projectId: string | null;
  kind: MemoryKind;
  title: string;
  body: string;
  sourceThreadId: string | null;
  pinned: boolean;
  /** Epoch ms. The frontmatter's `created`, or the file's mtime without one. */
  createdAt: number;
  /** Epoch ms. The file's mtime, so an edit in any editor counts as an update. */
  updatedAt: number;
}

export interface MemoryFilter {
  /** `"global"` leaves project memory out. */
  scope?: MemoryScope;
  /** Only this project's memory — global is not included. */
  projectId?: string | null;
  /** Case-insensitive substring of the title or the body. */
  query?: string;
}

export interface MemoryInput {
  scope: MemoryScope;
  projectId?: string | null;
  kind?: string;
  title: string;
  body?: string;
  sourceThreadId?: string | null;
  pinned?: boolean;
  /** The three below exist for the export from the old table, which has to keep each row's identity and age. */
  id?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface MemoryChanges {
  title?: string;
  body?: string;
  kind?: string;
  pinned?: boolean;
}

/**
 * What an id or a project id may look like.
 *
 * Both become path segments, so this is checked before anything is joined: no
 * separators, no dots, no leading dash. A ULID fits, and so does the stem of a
 * hand-made file like `prefers-pnpm.md`.
 */
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isMemoryId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

/**
 * The most of one file that a scan will read.
 *
 * A larger file is listed with its body cut off here rather than skipped —
 * something that silently vanished from the Memory screen is harder to
 * understand than something visibly too long. Only reads are cut: an update
 * re-reads the whole file, so toggling a pin never shortens what is on disk.
 */
export const MAX_FILE_BYTES = 64 * 1024;

const KINDS: readonly MemoryKind[] = ["fact", "preference", "instruction"];
const EXT = ".md";
const TRASH = ".trash";
const FENCE = /^---\s*$/;
/** The keys this module writes. A `---` block holding none of them is prose, not frontmatter. */
const KEYS = ["title", "kind", "pinned", "source_thread", "created"];

const asKind = (value: unknown): MemoryKind =>
  KINDS.includes(value as MemoryKind) ? (value as MemoryKind) : "fact";

/** Pinned first, then most recently touched; the id settles a tie so the order is stable. */
export function byPriority(a: Memory, b: Memory): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/* ───────────────────────────── paths ───────────────────────────── */

/**
 * The memory folder, with a symlinked root resolved once.
 *
 * Pointing `~/.modeldock/memory` at a synced folder is the owner's decision
 * and is honoured. Links *inside* it are a different matter and are never
 * followed.
 */
function root(): string {
  const configured = resolve(memoryRoot());
  try {
    return realpathSync(configured);
  } catch {
    return configured;
  }
}

function scopeDir(scope: MemoryScope, projectId: string | null): string {
  return scope === "project" ? join(root(), "projects", projectId!) : join(root(), "global");
}

/**
 * The directory for a scope, if every step down to it is a real directory.
 *
 * Checked a segment at a time because a link anywhere on the way — `global`,
 * `projects`, or one project's folder — leads out of the root just as surely
 * as a linked file would.
 */
function readableDir(scope: MemoryScope, projectId: string | null): string | null {
  const base = root();
  const dir = scopeDir(scope, projectId);
  if (!within(base, dir)) return null;

  let current = base;
  for (const segment of relative(base, dir).split(sep)) {
    current = join(current, segment);
    if (!isPlainDir(current)) return null;
  }
  return dir;
}

/** A second check behind the id pattern: the path that was built really is under the root. */
function within(base: string, target: string): boolean {
  const rel = relative(base, resolve(target));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isPlainDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isPlainFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Create a directory under the root, private to this user, refusing anything that is not a real directory. */
function ensureDir(dir: string): void {
  const base = root();
  mkdirSync(base, { recursive: true, mode: 0o700 });
  if (!within(base, dir)) throw new Error(`${dir} is outside the memory folder.`);

  let current = base;
  for (const segment of relative(base, dir).split(sep)) {
    current = join(current, segment);
    try {
      mkdirSync(current, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!isPlainDir(current)) throw new Error(`${current} is not a directory.`);
  }
}

interface Location {
  scope: MemoryScope;
  projectId: string | null;
  path: string;
}

/** Project ids that have a real directory of their own. */
function projectIds(): string[] {
  const dir = join(root(), "projects");
  if (!isPlainDir(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isMemoryId(entry.name))
    .map((entry) => entry.name);
}

/** The ids of the memory files in one scope, without opening any of them. */
function idsIn(scope: MemoryScope, projectId: string | null): string[] {
  const dir = readableDir(scope, projectId);
  if (!dir) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && entry.name.endsWith(EXT))
    .map((entry) => entry.name.slice(0, -EXT.length))
    .filter(isMemoryId);
}

/**
 * Where the file for an id is, looking in global first and then each project.
 *
 * An id copied by hand into two places resolves to the global one; the list
 * still shows both.
 */
function locate(id: string): Location | null {
  if (!isMemoryId(id)) return null;
  const base = root();

  const places: { scope: MemoryScope; projectId: string | null }[] = [
    { scope: "global", projectId: null },
    ...projectIds().map((projectId) => ({ scope: "project" as const, projectId })),
  ];

  for (const place of places) {
    const dir = readableDir(place.scope, place.projectId);
    if (!dir) continue;
    const path = join(dir, id + EXT);
    if (within(base, path) && isPlainFile(path)) return { ...place, path };
  }
  return null;
}

/* ──────────────────────────── the file ──────────────────────────── */

/**
 * The title, written so the frontmatter parser hands back exactly this string.
 *
 * Always double-quoted and always one line. The parser strips one layer of
 * quotes and does nothing else, which is enough to protect `[x]`, a colon or a
 * leading `#` — but a title holding a quote, a backslash or a line break needs
 * escaping here and unescaping in `parse`.
 */
function quote(title: string): string {
  const escaped = title
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
  return `"${escaped}"`;
}

/** One pass, so an escaped backslash followed by an `n` is not mistaken for a line break. */
function unescapeTitle(value: string): string {
  return value.replace(/\\(.)/g, (_, char: string) =>
    char === "n" ? "\n" : char === "r" ? "\r" : char,
  );
}

function serialize(memory: Omit<Memory, "id" | "scope" | "projectId" | "updatedAt">): string {
  const lines = [
    "---",
    `title: ${quote(memory.title)}`,
    `kind: ${memory.kind}`,
    `pinned: ${memory.pinned ? "true" : "false"}`,
  ];
  if (memory.sourceThreadId) lines.push(`source_thread: ${memory.sourceThreadId}`);
  lines.push(`created: ${new Date(memory.createdAt).toISOString()}`, "---", "");
  if (memory.body) lines.push(memory.body);
  return `${lines.join("\n")}\n`;
}

/**
 * Read a file someone may have written by hand.
 *
 * Nothing here rejects. A file with no frontmatter, an unclosed fence, or a
 * `---` block that is really a horizontal rule is all body and takes its title
 * from its name; an unknown `kind` is a fact. A memory that disappeared
 * because of a typo in a header would be worse than one with a default in it.
 */
function parse(
  text: string,
  stem: string,
): Omit<Memory, "id" | "scope" | "projectId" | "updatedAt" | "createdAt"> & {
  created: number | null;
} {
  const source = text.replace(/^\uFEFF/, "");
  const lines = source.split(/\r?\n/);
  const close = FENCE.test(lines[0] ?? "") ? lines.findIndex((l, i) => i > 0 && FENCE.test(l)) : -1;

  const parsed = close > 0 ? parseFrontmatter(source) : null;
  if (!parsed || !KEYS.some((key) => key in parsed.data)) {
    return {
      title: stem,
      body: source.trim(),
      kind: "fact",
      pinned: false,
      sourceThreadId: null,
      created: null,
    };
  }

  const { data, body } = parsed;

  // The parser has already removed the quotes, so whether the title was
  // written quoted — and therefore escaped — has to be read off the raw line.
  // A hand-typed `title: C:\notes` must keep its backslash.
  const header = lines.slice(1, close);
  const quoted = header.some((line) => /^\s*title:\s*".*"\s*$/.test(line));
  const rawTitle = asString(data.title);
  const title = (quoted ? unescapeTitle(rawTitle) : rawTitle).trim();

  const thread = asString(data.source_thread);
  const created = Date.parse(asString(data.created));

  return {
    title: title || stem,
    body,
    kind: asKind(asString(data.kind).toLowerCase()),
    pinned: asString(data.pinned).toLowerCase() === "true",
    sourceThreadId: isMemoryId(thread) ? thread : null,
    created: Number.isNaN(created) ? null : created,
  };
}

/** The file's text, up to `limit` bytes of it. */
function readText(path: string, limit: number | null): string {
  if (limit === null) return readFileSync(path, "utf8");

  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(limit);
    const read = readSync(fd, buffer, 0, limit, 0);
    // A cut can land in the middle of a character; the half that is left
    // decodes to U+FFFD, which is not something the person wrote.
    return buffer
      .subarray(0, read)
      .toString("utf8")
      .replace(/\uFFFD+$/, "");
  } finally {
    closeSync(fd);
  }
}

function read(at: Location, id: string, limit: number | null = MAX_FILE_BYTES): Memory | null {
  try {
    const info = lstatSync(at.path);
    if (!info.isFile()) return null;

    const { created, ...fields } = parse(readText(at.path, limit), id);
    const updatedAt = Math.round(info.mtimeMs);

    return {
      id,
      scope: at.scope,
      projectId: at.projectId,
      ...fields,
      createdAt: created ?? updatedAt,
      updatedAt,
    };
  } catch {
    // Deleted or made unreadable between the listing and the read. Another
    // process shares this folder, so that is ordinary rather than exceptional.
    return null;
  }
}

/**
 * Put a file in place whole, or not at all.
 *
 * Written beside its destination and renamed over it, so a reader in another
 * process sees the old file or the new one and never half of either. The
 * temporary name starts with a dot, which the scan ignores.
 */
function write(at: Location, id: string, text: string, mtime?: number): void {
  const dir = join(at.path, "..");
  ensureDir(dir);

  const temp = join(dir, `.${id}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    // Before the rename, so the file never exists under its real name with the wrong age.
    if (mtime !== undefined) utimesSync(temp, new Date(mtime), new Date(mtime));
    renameSync(temp, at.path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/* ───────────────────────────── the API ───────────────────────────── */

/** Every memory the filter admits, pinned first and then most recently updated. */
export function listMemories(filter: MemoryFilter = {}): Memory[] {
  const places: { scope: MemoryScope; projectId: string | null }[] = [];

  if (filter.projectId) {
    // Asking for one project and for global scope at once matches nothing,
    // which is what the same two conditions did as SQL.
    if (filter.scope !== "global" && isMemoryId(filter.projectId)) {
      places.push({ scope: "project", projectId: filter.projectId });
    }
  } else {
    if (filter.scope !== "project") places.push({ scope: "global", projectId: null });
    if (filter.scope !== "global") {
      for (const projectId of projectIds()) places.push({ scope: "project", projectId });
    }
  }

  const needle = filter.query?.trim().toLowerCase();
  const found: Memory[] = [];

  for (const place of places) {
    const dir = scopeDir(place.scope, place.projectId);
    for (const id of idsIn(place.scope, place.projectId)) {
      const memory = read({ ...place, path: join(dir, id + EXT) }, id);
      if (!memory) continue;
      if (
        needle &&
        !memory.title.toLowerCase().includes(needle) &&
        !memory.body.toLowerCase().includes(needle)
      ) {
        continue;
      }
      found.push(memory);
    }
  }

  return found.sort(byPriority);
}

/** One memory by id, whichever scope it is in. Null for an unknown or malformed id. */
export function findMemory(id: string): Memory | null {
  const at = locate(id);
  return at ? read(at, id) : null;
}

/** Whether a regular file holds this id. A directory or a link in its place does not count. */
export function hasMemory(id: string): boolean {
  return locate(id) !== null;
}

export function createMemory(input: MemoryInput): Memory {
  const scope: MemoryScope = input.scope === "project" ? "project" : "global";
  const projectId = scope === "project" ? (input.projectId ?? null) : null;
  if (scope === "project" && !isMemoryId(projectId)) {
    throw new Error("A project memory needs a valid project id.");
  }

  const id = input.id ?? ulid();
  if (!isMemoryId(id)) throw new Error("Not a valid memory id.");

  const at: Location = { scope, projectId, path: join(scopeDir(scope, projectId), id + EXT) };
  const now = Date.now();

  const text = serialize({
    title: input.title,
    body: (input.body ?? "").trim(),
    kind: asKind(input.kind),
    pinned: input.pinned ?? false,
    // Anything that is not shaped like an id is dropped rather than written:
    // a line break in it would otherwise be a way to add frontmatter keys.
    sourceThreadId: isMemoryId(input.sourceThreadId) ? input.sourceThreadId : null,
    createdAt: input.createdAt ?? now,
  });

  write(at, id, text, input.updatedAt);

  const saved = read(at, id);
  if (!saved) throw new Error(`Could not read back memory ${id}.`);
  return saved;
}

/**
 * Change the supplied fields of a memory and leave the rest as the file has them.
 *
 * The file is read again here, in full, immediately before it is rewritten:
 * it may have been edited in an editor since the caller last looked, and the
 * only fields this should overwrite are the ones it was asked to. Two writers
 * changing the same field still race, and the later one wins.
 */
export function updateMemory(id: string, changes: MemoryChanges): Memory | null {
  const at = locate(id);
  if (!at) return null;

  const current = read(at, id, null);
  if (!current) return null;

  const text = serialize({
    title: changes.title !== undefined ? changes.title : current.title,
    body: changes.body !== undefined ? changes.body.trim() : current.body,
    // A kind this module does not know leaves the old one alone, rather than
    // quietly resetting it to the default.
    kind: KINDS.includes(changes.kind as MemoryKind) ? (changes.kind as MemoryKind) : current.kind,
    pinned: changes.pinned !== undefined ? changes.pinned : current.pinned,
    sourceThreadId: current.sourceThreadId,
    createdAt: current.createdAt,
  });

  write(at, id, text);
  return read(at, id);
}

/**
 * Take a memory out of use by moving it to `.trash`.
 *
 * Moved rather than unlinked because this is now the only copy: the table kept
 * a deleted row, and the folder should be no less forgiving. Nothing empties
 * the trash — it is the owner's to clear.
 */
export function removeMemory(id: string): boolean {
  const at = locate(id);
  if (!at) return false;

  const trash = join(root(), TRASH);
  ensureDir(trash);

  let target = join(trash, `${id}-${Date.now()}${EXT}`);
  // Two deletes of the same id in one millisecond only happen in a test, but
  // a rename would silently replace the first.
  if (isPlainFile(target)) {
    target = join(trash, `${id}-${Date.now()}-${randomBytes(3).toString("hex")}${EXT}`);
  }

  try {
    renameSync(at.path, target);
    return true;
  } catch (error) {
    // Someone else removed it first; the outcome the caller wanted still holds
    // for them, and for this caller it was simply not there.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** How many memories each project has, for the sidebar. Counts names; opens nothing. */
export function countByProject(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const projectId of projectIds()) {
    const total = idsIn("project", projectId).length;
    if (total > 0) counts.set(projectId, total);
  }
  return counts;
}

/** How many memories there are in every scope together. */
export function countMemories(): number {
  let total = idsIn("global", null).length;
  for (const count of countByProject().values()) total += count;
  return total;
}
