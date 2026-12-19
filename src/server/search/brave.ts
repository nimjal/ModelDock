/**
 * Brave Search: a hosted index, for someone who would rather hold a key than
 * run an instance.
 *
 * `GET https://api.search.brave.com/res/v1/web/search?q=…&count=N` with the key
 * in `X-Subscription-Token`; results are under `web.results`.
 *
 * The key travels in a header to one fixed host. Redirects are refused rather
 * than followed, because `fetch` only strips `Authorization` when a redirect
 * leaves the origin — a custom header like this one would go along with it.
 */

import { plainLine } from "./text.js";
import type { SearchProvider, SearchResult } from "./types.js";
import { normalizeUrl } from "./urls.js";

const ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
const TIMEOUT_MS = 10_000;

/** A sentence for a status, built from the number alone — never from the response. */
function problem(status: number): string {
  if (status === 401 || status === 403) {
    return "Brave Search rejected the API key. Check the key saved for it in Settings.";
  }
  if (status === 429) {
    return "Brave Search is rate limiting this key, or its quota is used up. Try again later.";
  }
  if (status === 400 || status === 422) return "Brave Search did not accept that query.";
  return `Brave Search answered with an error (${status}).`;
}

/**
 * The request, with every way it can fail turned into a sentence.
 *
 * Nothing from the thrown error or the response is passed on, so neither the
 * key nor anything an error page says can reach the model.
 */
async function ask(url: string, apiKey: string, signal: AbortSignal | undefined): Promise<unknown> {
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  let status = 0;

  try {
    const response = await fetch(url, {
      headers: { accept: "application/json", "x-subscription-token": apiKey },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    status = response.status;
    if (response.ok) return await response.json();
  } catch (error) {
    const name = (error as Error | null)?.name;
    if (deadline.aborted || name === "TimeoutError") {
      throw new Error("Brave Search took too long to answer.");
    }
    if (signal?.aborted || name === "AbortError") throw new Error("The search was cancelled.");
    throw new Error(
      status
        ? "Brave Search sent an answer that could not be read."
        : "Could not reach Brave Search.",
    );
  }

  throw new Error(problem(status));
}

export const brave: SearchProvider = {
  id: "brave",
  label: "Brave Search",
  needsBaseUrl: false,
  needsKey: true,
  defaultKeyEnv: "BRAVE_API_KEY",

  async search(query, { count, apiKey, signal }): Promise<SearchResult[]> {
    if (!apiKey) throw new Error("Brave Search needs an API key.");

    const url = `${ENDPOINT}?${new URLSearchParams({ q: query, count: String(count) })}`;
    const body = await ask(url, apiKey, signal);

    const items = (body as { web?: { results?: unknown } } | null)?.web?.results;
    if (!Array.isArray(items)) return [];

    const results: SearchResult[] = [];
    for (const item of items as Record<string, unknown>[]) {
      if (results.length >= count) break;
      // The same test `fetch_url` applies, so nothing is listed that could
      // not be opened.
      if (typeof item?.url !== "string" || !normalizeUrl(item.url)) continue;

      // `page_age` is a date and `age` a phrase like "2 days ago"; the date
      // still means something when the conversation is read next month.
      const published = plainLine(item.page_age, 40) || plainLine(item.age, 40);
      results.push({
        title: plainLine(item.title, 200),
        url: item.url,
        snippet: plainLine(item.description, 500),
        ...(published ? { published } : {}),
      });
    }
    return results;
  },
};
