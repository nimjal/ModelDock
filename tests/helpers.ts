/**
 * An app whose requests are already signed in.
 *
 * `/api` refuses anything without the session secret, and that is enforced in
 * `createApp()` itself rather than switched off for tests — a suite that ran
 * with the gate open would prove nothing about the app people run. So the
 * tests do what a browser does and send the cookie; this is the one place that
 * knows how, and a test file opts in by importing `createApp` from here.
 *
 * `tests/session.test.ts` imports the real one, because being refused is what
 * it is about.
 */

import type { Hono } from "hono";

import { type AppOptions, createApp as createRealApp } from "../src/server/app.js";
import { SESSION_COOKIE, sessionToken } from "../src/server/session.js";

export function createApp(options: AppOptions): Hono {
  const app = createRealApp(options);
  const plain = app.request;

  app.request = (input, init, ...rest) => {
    const headers = new Headers(init?.headers);
    // A test that sets its own cookie means to; everything else gets the real one.
    if (!headers.has("cookie")) headers.set("cookie", `${SESSION_COOKIE}=${sessionToken()}`);
    return plain(input, { ...init, headers }, ...rest);
  };

  return app;
}
