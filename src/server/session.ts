/**
 * The secret that says "this caller was let in by the person who started
 * ModelDock".
 *
 * The Host and Origin checks in `app.ts` keep other *sites* out, but they
 * cannot tell one local process from another: anything running as this user —
 * a postinstall script, a browser extension's native host — can send
 * `Host: 127.0.0.1:8765` and read every thread and memory. So `/api` asks for
 * a secret only two parties hold: this file, readable by this account alone,
 * and the browser that opened the link `modeldock` printed.
 *
 * The same arrangement Jupyter uses. The link carries the secret once, the
 * exchange route trades it for an HttpOnly cookie, and the page itself never
 * sees it — which is why the page files can be served to anyone.
 *
 * The file handling and the comparison follow `gateway/token.ts` on purpose.
 * They are kept as two files rather than one shared helper because the two
 * secrets are handed to different parties and must never be interchangeable:
 * the gateway's is pasted into other programs' config files, this one is not.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";

import type { Context } from "hono";
import { getCookie } from "hono/cookie";

import { ensureHome, sessionTokenPath } from "./config.js";

export const SESSION_COOKIE = "modeldock_session";

/** What 32 random bytes look like in base64url — safe in a path and a cookie. */
const SHAPE = /^[A-Za-z0-9_-]{43}$/;

let cached: string | null = null;

/**
 * The secret, minting one on first use.
 *
 * A file that exists but does not hold a full-length secret is replaced rather
 * than trusted: a truncated or hand-edited one would otherwise become a
 * guessable credential without anything saying so.
 */
export function sessionToken(): string {
  if (cached) return cached;

  const path = sessionTokenPath();

  try {
    const existing = readFileSync(path, "utf8").trim();
    if (SHAPE.test(existing)) {
      cached = existing;
      return existing;
    }
  } catch {
    /* absent or unreadable: mint a new one below */
  }

  const minted = randomBytes(32).toString("base64url");

  ensureHome();
  writeFileSync(path, `${minted}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    // Re-applied because `mode` only takes effect on creation, and a no-op on
    // Windows where the profile directory does the protecting instead.
    chmodSync(path, 0o600);
  } catch {
    /* not fatal — still only readable by this account */
  }

  cached = minted;
  return minted;
}

/**
 * Whether an offered value is the secret, in constant time.
 *
 * `timingSafeEqual` throws on a length mismatch, so the lengths are compared
 * first; the length of a base64url'd 32 bytes is not a secret.
 */
export function isSessionToken(offered: string | undefined): boolean {
  if (!offered) return false;

  const a = Buffer.from(offered);
  const b = Buffer.from(sessionToken());
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Whether a request carried the secret.
 *
 * The cookie is what a browser sends. The Bearer spelling is for the person's
 * own scripts and for `curl`, which have the file and no cookie jar.
 */
export function hasSession(c: Context): boolean {
  if (isSessionToken(getCookie(c, SESSION_COOKIE))) return true;

  const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization")?.trim() ?? "");
  return isSessionToken(bearer?.[1]?.trim());
}

/**
 * The link that signs a browser in.
 *
 * `origin` is wherever the *page* is reached, not necessarily where the API
 * listens: a cookie belongs to the host it was set through, so in development
 * the link has to go through Vite's port to be of any use to the page there.
 */
export function sessionUrl(origin: string): string {
  return `${origin}/api/session/${sessionToken()}`;
}
