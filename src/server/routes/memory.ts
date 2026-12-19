/**
 * Memory as a first-class surface.
 *
 * These are the same files the MCP server exposes and the same files
 * `buildSystemPrompt` injects, so what someone sees on the Memory screen is
 * exactly what the model is being told — no hidden second store, and no way
 * for the two to drift. They are also the same files the person can open in an
 * editor, which is why nothing here assumes it was the last to write one.
 */

import { Hono } from "hono";

import { db } from "../db/index.js";
import { HttpError } from "../errors.js";
import { loadMemories, renderMemoryBlock } from "../memory/inject.js";
import {
  createMemory,
  isMemoryId,
  listMemories,
  removeMemory,
  updateMemory,
  type MemoryChanges,
} from "../memory/store.js";

export const memoryRoutes = new Hono();

memoryRoutes.get("/memories", async (c) => {
  const scope = c.req.query("scope");
  const projectId = c.req.query("projectId");
  const query = c.req.query("q");

  return c.json({
    memories: listMemories({
      scope: scope === "global" ? "global" : undefined,
      projectId: projectId || undefined,
      query,
    }),
  });
});

/**
 * Exactly what the model will be told for a given scope.
 *
 * Being able to read the assembled block is the difference between memory you
 * trust and memory you hope is working.
 */
memoryRoutes.get("/memories/preview", async (c) => {
  const projectId = c.req.query("projectId") || null;
  const rows = await loadMemories(db(), projectId);
  return c.json({ block: renderMemoryBlock(rows), count: rows.length });
});

memoryRoutes.post("/memories", async (c) => {
  const body = await c.req.json<{
    title?: string;
    body?: string;
    scope?: "global" | "project";
    projectId?: string | null;
    kind?: "fact" | "preference" | "instruction";
    sourceThreadId?: string | null;
    pinned?: boolean;
  }>();

  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title) throw new HttpError(400, "A memory needs a title.");

  const scope = body.scope === "project" && body.projectId ? "project" : "global";
  // The project id becomes a directory name, so it is refused here with a
  // reason rather than surfacing as a failed write.
  if (scope === "project" && !isMemoryId(body.projectId)) {
    throw new HttpError(400, "That is not a project id.");
  }

  const memory = createMemory({
    scope,
    projectId: scope === "project" ? body.projectId : null,
    kind: body.kind,
    title,
    body: typeof body.body === "string" ? body.body : "",
    sourceThreadId: body.sourceThreadId ?? null,
    pinned: body.pinned === true,
  });

  return c.json({ memory }, 201);
});

memoryRoutes.patch("/memories/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{
    title?: string;
    body?: string;
    kind?: "fact" | "preference" | "instruction";
    pinned?: boolean;
  }>();

  const changes: MemoryChanges = {};
  if (typeof body.title === "string") changes.title = body.title.trim();
  if (typeof body.body === "string") changes.body = body.body.trim();
  if (typeof body.kind === "string") changes.kind = body.kind;
  if (typeof body.pinned === "boolean") changes.pinned = body.pinned;

  const memory = updateMemory(id, changes);
  if (!memory) throw new HttpError(404, `No memory ${id}`);

  return c.json({ memory });
});

memoryRoutes.delete("/memories/:id", async (c) => {
  const id = c.req.param("id");
  if (!removeMemory(id)) throw new HttpError(404, `No memory ${id}`);
  return c.json({ ok: true });
});
