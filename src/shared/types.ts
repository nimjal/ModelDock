/**
 * The few names the server and the page must spell the same way.
 *
 * Types only, and no imports from `src/server` or `src/web`: nothing here
 * survives into either bundle, so both sides can read it without one build
 * reaching into the other's code. Each side re-exports these under the name it
 * already used.
 *
 * Adding a member here does not add it at run time. The server's own lists —
 * `LEVELS` and `isPermissionLevel`, `AGENTS`, the `enum`s in `db/schema.ts` —
 * have to be changed by hand alongside it.
 */

/** How much a coding agent may do in a run. See `server/code/permissions.ts`. */
export type PermissionLevel = "read" | "edit" | "full" | "ask";

/** The coding agents ModelDock can drive. See `server/code/catalog.ts`. */
export type AgentKind = "opencode" | "claude_code" | "builtin";
