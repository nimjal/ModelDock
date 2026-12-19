/**
 * Turning the workspace's search settings into something that can search.
 *
 * The same shape as `imageEngine` in `workspace.ts`, for the same reason: "no
 * search configured" is the ordinary state of a fresh install, and the right
 * response is to not offer the tool rather than to offer one that fails. So
 * this returns null instead of throwing, and `searchProblem` is the separate
 * question Settings asks — why not — in a sentence.
 *
 * The key is read from the environment here and nowhere else. The row holds the
 * variable's name, as every other key in this store does.
 */

import type { Db } from "../db/index.js";
import type { Workspace } from "../db/schema.js";
import { workspaceRow } from "../workspace.js";
import { brave } from "./brave.js";
import { searxng } from "./searxng.js";
import { tavily } from "./tavily.js";
import type { SearchEngine, SearchProvider, SearchProviderId } from "./types.js";

export const PROVIDERS: Record<SearchProviderId, SearchProvider> = { searxng, brave, tavily };

/** For the Settings screen: what can be chosen, and what each choice needs. */
export const SEARCH_PROVIDER_LIST = Object.values(PROVIDERS).map((provider) => ({
  id: provider.id,
  label: provider.label,
  needsBaseUrl: provider.needsBaseUrl,
  needsKey: provider.needsKey,
  defaultKeyEnv: provider.defaultKeyEnv,
}));

export function isSearchProvider(id: unknown): id is SearchProviderId {
  return typeof id === "string" && Object.hasOwn(PROVIDERS, id);
}

type SearchSettings = Pick<Workspace, "searchProvider" | "searchBaseUrl" | "searchApiKeyEnv">;

/**
 * Why search is not available, or null when it is — or when it is simply off.
 *
 * Off is not a problem. A provider chosen with something missing is, and the
 * sentence names the missing thing.
 */
export function searchProblem(row: SearchSettings): string | null {
  if (!row.searchProvider) return null;
  if (!isSearchProvider(row.searchProvider)) {
    return `"${row.searchProvider}" is not a search provider this version knows.`;
  }

  const provider = PROVIDERS[row.searchProvider];
  if (provider.needsBaseUrl && !row.searchBaseUrl) {
    return `${provider.label} needs the address of your instance.`;
  }
  if (provider.needsKey) {
    if (!row.searchApiKeyEnv) return `${provider.label} needs an API key.`;
    if (!process.env[row.searchApiKeyEnv]) {
      return `${row.searchApiKeyEnv} is not set in this environment, so ${provider.label} cannot be used yet.`;
    }
  }
  return null;
}

/** The configured provider, ready to run — or null, and the tools are not offered. */
export async function searchEngine(db: Db): Promise<SearchEngine | null> {
  const row = await workspaceRow(db);
  if (!isSearchProvider(row.searchProvider) || searchProblem(row)) return null;

  const provider = PROVIDERS[row.searchProvider];
  return {
    provider,
    baseUrl: provider.needsBaseUrl ? row.searchBaseUrl : null,
    apiKey: provider.needsKey ? (process.env[row.searchApiKeyEnv ?? ""] ?? null) : null,
  };
}
