/**
 * Development entry: the API only.
 *
 * Vite serves the page on 5173 and proxies `/api` here, so the browser still
 * talks to one origin. In production `cli.ts` serves both from this port.
 *
 * The sign-in link is printed for Vite's port, not this one. A cookie belongs
 * to the host it was set through, and the page lives on `localhost:5173` — a
 * link to the API's own address would sign in a browser that the page then
 * could not use.
 */

import { serve } from "@hono/node-server";

import { createApp } from "./app.js";
import { HOST, resolvePort } from "./config.js";
import { db } from "./db/index.js";
import { loadKeys } from "./keys.js";
import { cleanupAtStartup } from "./sandbox/workspace.js";
import { seedIfEmpty } from "./seed.js";
import { sessionUrl } from "./session.js";

const port = resolvePort();

// Before anything serves: saved keys become environment variables, so every
// reader downstream stays exactly as it was.
loadKeys();
await seedIfEmpty(db());
// Containers and scratch directories a killed run left behind. Not awaited.
cleanupAtStartup(db());

serve({
  fetch: createApp({ port, devOrigins: ["http://localhost:5173", "http://127.0.0.1:5173"] }).fetch,
  hostname: HOST,
  port,
});

console.log(`ModelDock API on http://${HOST}:${port} — page on http://localhost:5173`);
console.log(
  `\nOpen this link to sign this browser in:\n\n  ${sessionUrl("http://localhost:5173")}\n`,
);
