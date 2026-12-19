/**
 * The gate on `/api`, tested from outside it.
 *
 * Every other suite gets its app from `tests/helpers.ts`, which signs each
 * request in. This one uses the real `createApp` on purpose: what is asserted
 * here is what a caller *without* the secret gets, and that the checks which
 * need no secret still run for a caller who has it.
 */

import { statSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { createApp } from "../src/server/app.js";
import { sessionTokenPath } from "../src/server/config.js";
import { gatewayToken } from "../src/server/gateway/token.js";
import { SESSION_COOKIE, sessionToken } from "../src/server/session.js";

const app = createApp({ port: 8765 });
const BASE = "http://127.0.0.1:8765";
const HOST = { host: "127.0.0.1:8765" };

const cookie = (value: string) => ({ ...HOST, cookie: `${SESSION_COOKIE}=${value}` });
const get = (path: string, headers: Record<string, string> = HOST) =>
  app.request(`${BASE}${path}`, { headers });

describe("the session secret", () => {
  it("is 32 random bytes, and the same ones every time it is asked for", () => {
    expect(Buffer.from(sessionToken(), "base64url")).toHaveLength(32);
    expect(sessionToken()).toBe(sessionToken());
  });

  // Windows has no mode bits to assert on; the profile directory protects it.
  it.skipIf(process.platform === "win32")("is kept in a file only this account can read", () => {
    sessionToken();
    expect(statSync(sessionTokenPath()).mode & 0o777).toBe(0o600);
  });
});

describe("a request under /api", () => {
  it("is refused without a cookie, and told what to do about it", async () => {
    const response = await get("/api/health");

    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/open the link it prints/);
  });

  it("is refused with the wrong cookie", async () => {
    const response = await get("/api/health", cookie("A".repeat(43)));
    expect(response.status).toBe(401);
  });

  it("is answered with the right cookie", async () => {
    const response = await get("/api/health", cookie(sessionToken()));
    expect(response.status).toBe(200);
  });

  it("is answered with the secret as a Bearer token", async () => {
    const response = await get("/api/health", {
      ...HOST,
      authorization: `Bearer ${sessionToken()}`,
    });
    expect(response.status).toBe(200);
  });

  it("is refused when the browser says another site sent it, even signed in", async () => {
    const response = await get("/api/health", {
      ...cookie(sessionToken()),
      "sec-fetch-site": "cross-site",
    });
    expect(response.status).toBe(403);
  });

  it("is refused when it carries a body that is not JSON", async () => {
    const response = await app.request(`${BASE}/api/projects`, {
      method: "POST",
      headers: { ...cookie(sessionToken()), "content-type": "text/plain" },
      body: JSON.stringify({ name: "Smuggled" }),
    });
    expect(response.status).toBe(415);
  });

  it("is refused before its body is looked at, so signing in comes first", async () => {
    const response = await app.request(`${BASE}/api/projects`, {
      method: "POST",
      headers: { ...HOST, "content-type": "text/plain" },
      body: "anything",
    });
    expect(response.status).toBe(401);
  });
});

describe("the exchange", () => {
  it("trades the right secret for a cookie the page cannot read, and goes home", async () => {
    const response = await get(`/api/session/${sessionToken()}`);

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");

    const set = response.headers.get("set-cookie") ?? "";
    expect(set).toContain(`${SESSION_COOKIE}=${sessionToken()}`);
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/SameSite=Strict/i);
    expect(set).toMatch(/Path=\//i);
    expect(set).toMatch(/Max-Age=\d+/i);
    // http on loopback: a Secure cookie would never be sent back.
    expect(set).not.toMatch(/Secure/i);

    expect(await response.text()).not.toContain(sessionToken());
  });

  it("refuses a wrong secret, sets nothing, and does not repeat it", async () => {
    const wrong = "B".repeat(43);
    const response = await get(`/api/session/${wrong}`);

    expect(response.status).toBe(401);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await response.text()).not.toContain(wrong);
  });

  it("does not repeat a secret sent with the wrong method either", async () => {
    const response = await app.request(`${BASE}/api/session/${sessionToken()}`, {
      method: "DELETE",
      headers: cookie(sessionToken()),
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await response.text()).not.toContain(sessionToken());
  });
});

/**
 * Two secrets for two kinds of caller, and neither opens the other's door: the
 * gateway's token lives in other programs' config files, so it must not be
 * worth anything on `/api`.
 */
describe("the gateway", () => {
  it("still answers to its own token, with no session at all", async () => {
    const response = await get("/v1/models", {
      ...HOST,
      authorization: `Bearer ${gatewayToken()}`,
    });
    expect(response.status).toBe(200);
  });

  it("is not opened by the session cookie", async () => {
    const response = await get("/v1/models", cookie(sessionToken()));
    expect(response.status).toBe(401);
  });

  it("has a token that is worth nothing on /api", async () => {
    const response = await get("/api/health", {
      ...HOST,
      authorization: `Bearer ${gatewayToken()}`,
    });
    expect(response.status).toBe(401);
  });
});
