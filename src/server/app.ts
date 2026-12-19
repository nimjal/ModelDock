/**
 * The HTTP surface.
 *
 * ModelDock binds to loopback, and two different callers have to be kept out
 * of it.
 *
 * The first is a page on the open internet, which the browser's own rules are
 * meant to stop. Exact-match checks make that reliable rather than hopeful: a
 * request must claim a Host this server could have produced, a mutating
 * request must not carry another site's Origin, and nothing under `/api` may
 * say — through `Sec-Fetch-Site` — that another site sent it. A domain that
 * resolves to 127.0.0.1 cannot forge the first, a cross-site write always
 * carries the second, and every current browser sends the third.
 *
 * The second is another program on this machine, which is happy to send any
 * header it likes. Nothing above stops it, so `/api` also requires the session
 * secret — see `session.ts`. The order below is deliberate: the cheap checks
 * that need no secret run first, then the one route that hands out the
 * cookie, then the gate, and only then anything that reads a body.
 */

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { setCookie } from "hono/cookie";

import { setServingPort } from "./config.js";
import { errorResponse } from "./errors.js";
import { gatewayRoutes } from "./gateway/routes.js";
import { chatRoutes } from "./routes/chat.js";
import { codeRoutes } from "./routes/code.js";
import { connectionRoutes } from "./routes/connections.js";
import { healthRoutes } from "./routes/health.js";
import { keyRoutes } from "./routes/keys.js";
import { handoffRoutes } from "./routes/handoff.js";
import { memoryRoutes } from "./routes/memory.js";
import { skillRoutes } from "./routes/skills.js";
import { syncRoutes } from "./routes/sync.js";
import { projectRoutes } from "./routes/projects.js";
import { sandboxRoutes } from "./routes/sandbox.js";
import { scriptRoutes } from "./routes/scripts.js";
import { SESSION_COOKIE, hasSession, isSessionToken, sessionToken } from "./session.js";
import { threadRoutes } from "./routes/threads.js";
import { workspaceRoutes } from "./routes/workspace.js";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const WITH_BODY = new Set(["POST", "PUT", "PATCH"]);

/** Generous because a message can carry images inline; finite because it is a socket. */
const MAX_BODY_BYTES = 25 * 1024 * 1024;

/** A year. Signing in again is one click on a printed link, but nobody should have to weekly. */
const SESSION_MAX_AGE = 60 * 60 * 24 * 365;

/** One sentence for every way of not being signed in, and it never names what was offered. */
const SIGNED_OUT =
  "This browser is not signed in to ModelDock. Run `modeldock` and open the link it prints.";

export interface AppOptions {
  port: number;
  /** Origins Vite serves the page from in development. */
  devOrigins?: string[];
}

export function createApp({ port, devOrigins = [] }: AppOptions): Hono {
  const app = new Hono();

  // The handoff writes an absolute URL into another program's config, and this
  // is the only place that knows the real port — `--port` never reaches the
  // environment. See `servingPort()`.
  setServingPort(port);

  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    ...devOrigins,
  ]);

  app.use("*", async (c, next) => {
    const host = c.req.header("host") ?? "";
    if (!allowedHosts.has(host)) {
      return c.json({ error: `Unexpected Host header "${host}"` }, 403);
    }

    if (MUTATING.has(c.req.method)) {
      const origin = c.req.header("origin");
      // Absent Origin means the request did not come from another site's
      // page, which is the only thing this check is defending against.
      if (origin && !allowedOrigins.has(origin)) {
        return c.json({ error: `Cross-origin request from "${origin}"` }, 403);
      }
    }

    await next();
  });

  app.use("/api/*", async (c, next) => {
    // On every method, not only writes: a cross-site GET cannot read the
    // answer, but it can still make the server do the work, and browsers that
    // send this header leave no doubt about where a request came from. Absent
    // means an old browser or not a browser, and `none` is a typed or opened
    // link — which is exactly how the sign-in link arrives.
    const site = c.req.header("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") {
      return c.json(
        {
          error:
            "Cross-site request refused. If you followed a link to get here, paste it into the address bar instead.",
        },
        403,
      );
    }
    await next();
  });

  // The one route under `/api` that works without the cookie, because it is
  // where the cookie comes from. The secret travels in the path so the link
  // `modeldock` prints is the whole sign-in; the redirect then takes it out of
  // the address bar. No `Secure`: this is http on loopback and the flag would
  // stop the browser from ever sending the cookie back.
  app.get("/api/session/:secret", (c) => {
    if (!isSessionToken(c.req.param("secret"))) return c.json({ error: SIGNED_OUT }, 401);

    setCookie(c, SESSION_COOKIE, sessionToken(), {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: SESSION_MAX_AGE,
    });
    c.header("cache-control", "no-store");
    return c.redirect("/", 302);
  });
  // Any other method on that path stops here, so a secret in a URL can never
  // reach the catch-all below, which repeats the path it was asked for.
  app.all("/api/session/*", (c) => c.json({ error: "No such route" }, 404));

  app.use("/api/*", async (c, next) => {
    if (!hasSession(c)) return c.json({ error: SIGNED_OUT }, 401);
    await next();
  });

  app.use("/api/*", async (c, next) => {
    if (WITH_BODY.has(c.req.method)) {
      // Every route here reads JSON, and JSON is the one body type another
      // site's page cannot send without a preflight — so this is a second line
      // behind the Origin check as well as an honest answer. Judged from the
      // headers alone: a body with no type at all is refused too.
      const type = (c.req.header("content-type") ?? "").split(";", 1).join("").trim().toLowerCase();
      const hasBody =
        c.req.header("transfer-encoding") !== undefined ||
        Number(c.req.header("content-length") ?? 0) > 0;

      if (type ? type !== "application/json" : hasBody) {
        return c.json({ error: "Content-Type must be application/json." }, 415);
      }
    }
    await next();
  });

  app.use(
    "/api/*",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      // The default throws something `errorResponse` would report as a 500.
      onError: (c) => c.json({ error: "The request body is larger than 25 MB." }, 413),
    }),
  );

  app.onError(errorResponse);

  app.route("/api", healthRoutes);
  app.route("/api", connectionRoutes);
  // Runs the script it is sent, which is safe for the same reasons as
  // everything else here: loopback only, never from another site's page, and
  // only for a caller holding the session secret.
  app.route("/api", scriptRoutes);
  // Loopback-only, Origin-checked and behind the session like everything else
  // here, which is what lets this one be the single route allowed to accept a
  // credential.
  app.route("/api", keyRoutes);
  app.route("/api", workspaceRoutes);
  app.route("/api", sandboxRoutes);
  // Writes into another program's config file, so it is Origin-checked,
  // loopback-only and behind the session like everything else here — and
  // shows a diff before it does.
  app.route("/api", handoffRoutes);
  app.route("/api", projectRoutes);
  app.route("/api", threadRoutes);
  app.route("/api", memoryRoutes);
  app.route("/api", skillRoutes);
  app.route("/api", codeRoutes);
  app.route("/api", chatRoutes);
  // Outbound only. The inbound half is a separate listener on its own port —
  // mounting it here would put every route above on the network.
  app.route("/api", syncRoutes);

  app.all("/api/*", (c) => c.json({ error: `No route ${c.req.path}` }, 404));

  /**
   * The gateway, deliberately outside `/api`.
   *
   * `/api` is ModelDock's own surface, spoken by its own page. `/v1` is two
   * other vendors' surfaces, spoken by whatever someone already has installed —
   * and both of those vendors fix the path, so there is no choice about it
   * anyway: Claude Code appends `/v1/messages` to whatever base URL it is given.
   *
   * It keeps the Host and Origin checks, which still do useful work: a page on
   * the open internet cannot reach it. It does not take the session cookie —
   * the callers here are other programs, not this browser — and asks for its
   * own token instead, one that is meant to be pasted into their config files.
   * See `gateway/token.ts`.
   */
  app.route("/v1", gatewayRoutes);

  return app;
}
