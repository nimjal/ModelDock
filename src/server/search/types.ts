/**
 * What a search provider is, as far as the rest of the app can tell.
 *
 * Three services with three request shapes sit behind this, and none of that
 * difference is allowed out: a provider takes a query and returns titles, links
 * and snippets. Which one answers is a setting, and adding a fourth is one more
 * file that satisfies this interface.
 */

export type SearchProviderId = "searxng" | "brave" | "tavily";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  /** When the page says it was published, if the provider reports it. */
  published?: string;
}

export interface SearchOptions {
  /** How many results to ask for. */
  count: number;
  /** The instance to ask, for a provider that is self-hosted. */
  baseUrl: string | null;
  /** The key's value, read from the environment by the caller. */
  apiKey: string | null;
  signal?: AbortSignal;
}

export interface SearchProvider {
  id: SearchProviderId;
  label: string;
  /** Self-hosted: there is no one address, so the person supplies theirs. */
  needsBaseUrl: boolean;
  needsKey: boolean;
  /** The variable name the provider's own documentation uses, as a suggestion. */
  defaultKeyEnv: string | null;
  search(query: string, options: SearchOptions): Promise<SearchResult[]>;
}

/** A provider with everything it needs to run. */
export interface SearchEngine {
  provider: SearchProvider;
  baseUrl: string | null;
  apiKey: string | null;
}
