/**
 * Which environment variables are credentials, as far as this store knows.
 *
 * Everything ModelDock starts — a shell command, a container runtime, a coding
 * agent — inherits this process's environment unless told otherwise, and this
 * process has every saved key in it. `childEnv` in `files/shell.ts` does the
 * stripping; this is the list of names it cannot know on its own, shared so
 * the built-in engine and the external ones strip the same things.
 */

import type { Db } from "../db/index.js";
import { codingAgents, connections } from "../db/schema.js";
import { workspaceRow } from "../workspace.js";

/**
 * The environment variables this store names as holding credentials.
 *
 * Read from the store rather than hard-coded, because the whole point of
 * `apiKeyEnv` is that someone can name their own — a deny-list of the
 * conventional names would miss exactly the person who set `WORK_ANTHROPIC_KEY`.
 * The web search key is named the same way, on the workspace row.
 */
export async function secretNames(database: Db): Promise<string[]> {
  const [conns, agents, settings] = await Promise.all([
    database.select({ env: connections.apiKeyEnv }).from(connections).all(),
    database.select({ env: codingAgents.authTokenEnv }).from(codingAgents).all(),
    workspaceRow(database),
  ]);

  return [...conns, ...agents, { env: settings.searchApiKeyEnv }]
    .map((row) => row.env)
    .filter((env): env is string => Boolean(env));
}
