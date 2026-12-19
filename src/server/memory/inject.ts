/**
 * Standing context, assembled fresh for every turn.
 *
 * Memory is ModelDock's, not a provider's and not an engine's. It is read
 * from the folder of files in `memory/store.ts` and prepended as a system block on each request, which
 * means it survives switching provider mid-conversation, applies to a brand
 * new thread with no history, and reaches any model capable of a system
 * prompt. Nothing has to be re-uploaded or re-indexed when the model changes.
 *
 * Scope is deliberately simple: global memories reach every turn, project
 * memories reach turns in their project. There is no retrieval step and no
 * embedding — at the volume a person writes by hand, sending everything is
 * both cheaper and more predictable than guessing what is relevant.
 *
 * What that does need is a ceiling. A memory is now a file anyone can write,
 * including a very long one, and all of it would otherwise be paid for on
 * every turn: each body is cut at `MAX_BODY` and the block as a whole is kept
 * under `MAX_BLOCK`.
 */

import type { Db } from "../db/index.js";
import { loadSkillIndex, renderSkillIndex } from "../skills/scan.js";
import { byPriority, listMemories, type Memory } from "./store.js";

/** Beyond this, a memory block is costing more than it is worth. */
const MAX_MEMORIES = 200;

/** What one memory may contribute. The `remember` tool already holds a body to this. */
const MAX_BODY = 2000;
const MAX_TITLE = 200;

/** What all of them together may contribute, in characters. */
const MAX_BLOCK = 24_000;

/**
 * The memories a turn in this project is told about.
 *
 * `db` is unused — memory is files now — and kept so the callers that build a
 * turn did not have to change.
 */
export async function loadMemories(_db: Db, projectId: string | null): Promise<Memory[]> {
  const inScope = listMemories({ scope: "global" });
  if (projectId) inScope.push(...listMemories({ projectId }));

  // Pinned first, then most recently touched: when the block has to be cut,
  // the things explicitly marked important survive.
  return withinBudget(inScope.sort(byPriority).slice(0, MAX_MEMORIES));
}

/**
 * Drop memories until what is left fits the block.
 *
 * Done here rather than while rendering so the Memory screen's preview, which
 * reports a count, is counting what was actually sent. The oldest unpinned go
 * first; a pinned one goes only when pinned memories alone are too much.
 */
function withinBudget(rows: Memory[]): Memory[] {
  let total = rows.reduce((sum, row) => sum + asBullet(row).length + 1, 0);
  if (total <= MAX_BLOCK) return rows;

  const dropped = new Set<Memory>();
  const oldestFirst = [...rows].sort((a, b) => a.updatedAt - b.updatedAt);

  for (const row of [
    ...oldestFirst.filter((row) => !row.pinned),
    ...oldestFirst.filter((row) => row.pinned),
  ]) {
    if (total <= MAX_BLOCK) break;
    dropped.add(row);
    total -= asBullet(row).length + 1;
  }

  return rows.filter((row) => !dropped.has(row));
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** Render memories as the system block, or null when there are none. */
export function renderMemoryBlock(rows: Memory[]): string | null {
  if (rows.length === 0) return null;

  const globals = rows.filter((row) => row.scope === "global");
  const scoped = rows.filter((row) => row.scope === "project");

  const sections: string[] = [
    "What you already know about this person and their work.",
    "This is durable context they have saved, not part of the current conversation.",
    "Use it when relevant. Do not recite it back to them or mention that you were given it.",
  ];

  if (globals.length > 0) {
    sections.push("\n## Always\n" + globals.map(asBullet).join("\n"));
  }
  if (scoped.length > 0) {
    sections.push("\n## This project\n" + scoped.map(asBullet).join("\n"));
  }

  return sections.join("\n");
}

function asBullet(row: Memory): string {
  // Continuation lines are indented so a hand-written body with headings or
  // rules of its own stays inside its bullet instead of reading as a new
  // section of the prompt.
  const body = clip(row.body.trim(), MAX_BODY).replace(/\r?\n/g, "\n  ");
  const title = clip(row.title.trim().replace(/\s+/g, " "), MAX_TITLE);
  // A title that just restates the body would read as a stutter to the model.
  if (!body || body.toLowerCase() === title.toLowerCase()) return `- ${title}`;
  return `- **${title}** — ${body}`;
}

/** The full system prompt for a turn: who the assistant is, plus what it knows. */
export async function buildSystemPrompt(
  db: Db,
  projectId: string | null,
  projectName?: string | null,
  directory?: string | null,
): Promise<string> {
  const parts = [
    "You are ModelDock, a capable assistant working inside someone's own workspace.",
    "Be direct and concrete. Skip preamble and flattery. When you are unsure, say so plainly.",
  ];

  if (projectName) {
    parts.push(`\nThe current project is "${projectName}".`);
  }

  // Stated here so there is one function that assembles a turn's standing
  // context, rather than the file-tool instructions living beside the tools
  // and drifting from them. (The Memory screen's preview renders the memory
  // block alone; what the person sees about the directory is the line in the
  // empty thread, and the Skills screen has its own preview.)
  if (directory) {
    parts.push(
      `\nYou can read files under \`${directory}\`. You cannot change them.`,
      "Paths you pass to the file tools are relative to that directory.",
    );
  }

  const block = renderMemoryBlock(await loadMemories(db, projectId));
  if (block) parts.push("\n" + block);

  // Name and description only. The body arrives via `load_skill` when one
  // turns out to be relevant — see skills/scan.ts for why.
  const skillBlock = renderSkillIndex(await loadSkillIndex(db, projectId), { withPaths: false });
  if (skillBlock) parts.push("\n" + skillBlock);

  return parts.join("\n");
}
