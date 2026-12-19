/**
 * The one way a route is meant to read its body.
 *
 * `readBody` exists so that a caller's mistake is answered as a caller's
 * mistake. Each case here is a request that, read with a bare `c.req.json()`,
 * either reached a handler typed as something it was not or surfaced as a 500
 * — so what is asserted is the status and the sentence, through the same
 * `errorResponse` the real app uses, not just what the helper throws.
 */

import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { errorResponse } from "../src/server/errors.js";
import { readBody } from "../src/server/routes/body.js";

const schema = z.object({ name: z.string(), count: z.number().optional() });

// Mounted under `/api` on purpose: `errorResponse` answers `/v1` in the vendor
// envelope, and it is the page's bare `{ error }` string these routes will use.
const app = new Hono();
app.onError(errorResponse);
app.post("/api/echo", async (c) => c.json({ body: await readBody(c, schema) }));

async function post(body: string, contentType?: string): Promise<Response> {
  return await app.request("/api/echo", {
    method: "POST",
    headers: contentType ? { "content-type": contentType } : {},
    body,
  });
}

describe("readBody", () => {
  it("returns the parsed value for a valid body", async () => {
    const response = await post(JSON.stringify({ name: "desk", count: 2 }), "application/json");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ body: { name: "desk", count: 2 } });
  });

  it("accepts a content type that carries a charset", async () => {
    const response = await post(
      JSON.stringify({ name: "desk" }),
      "application/json; charset=utf-8",
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ body: { name: "desk" } });
  });

  it("refuses a body that is not declared as JSON", async () => {
    const response = await post(JSON.stringify({ name: "desk" }), "text/plain");

    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({ error: expect.stringContaining("application/json") });
  });

  it("refuses a media type that merely starts with application/json", async () => {
    const response = await post(JSON.stringify({ name: "desk" }), "application/jsonx");

    expect(response.status).toBe(415);
  });

  it("reports malformed JSON as the caller's mistake, not a server error", async () => {
    const response = await post('{"name": ', "application/json");

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.stringContaining("JSON") });
  });

  it("names the field when the shape is wrong", async () => {
    const response = await post(JSON.stringify({ name: 42 }), "application/json");

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.stringContaining('"name"') });
  });
});
