/**
 * Reading a request body, once, the same way everywhere.
 *
 * Routes have each called `c.req.json<{...}>()` and trusted the annotation,
 * which is a cast rather than a check: a body of the wrong shape reaches the
 * handler typed as the right one, and malformed JSON escapes as a
 * `SyntaxError` that `errorResponse` reports as a 500 — a bug in the server —
 * when it is the caller's mistake. This is the one place that turns both into
 * a 400 with a sentence in it.
 *
 * Nothing calls it yet. The helper and its tests land first so that moving the
 * routes over is a change to each route and nothing else.
 *
 * The Content-Type is required rather than sniffed. A page on another site can
 * send `text/plain` without a preflight but not `application/json`, so insisting
 * on it is a second line behind the Origin check in `app.ts` as well as the
 * honest answer to a body this server was never going to understand.
 */

import type { Context } from "hono";
import type { z } from "zod";

import { HttpError } from "../errors.js";

/** The media type alone: parameters such as `; charset=utf-8` say nothing about the shape. */
function mediaType(header: string | undefined): string {
  return (header ?? "").split(";", 1).join("").trim().toLowerCase();
}

export async function readBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  if (mediaType(c.req.header("content-type")) !== "application/json") {
    throw new HttpError(415, "Content-Type must be application/json.");
  }

  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, "The request body is not valid JSON.");
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    // Only the first issue: one named field is something a caller can act on,
    // and a list of every failure reads like a stack trace.
    const issue = parsed.error.issues[0];
    const field = issue?.path.length ? issue.path.join(".") : "body";
    throw new HttpError(400, `Invalid "${field}": ${issue?.message ?? "Invalid input"}`);
  }

  return parsed.data;
}
