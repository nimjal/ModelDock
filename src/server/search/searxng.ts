/**
 * SearXNG: a metasearch engine the person runs themselves.
 *
 * It is the first choice here because it needs no account and no key — only
 * the address of an instance, which is usually on this machine or the same
 * network. That is why this request is a plain `fetch` and does not go through
 * the outbound guard: the guard exists to keep a *model-chosen* address away
 * from localhost, and this address was typed into Settings by the person, for
 * whom localhost is the point.
 *
 * The API is `GET {instance}/search?q=…&format=json`. Two things about it are
 * worth knowing: an instance answers 403 unless `json` is listed under
 * `search.formats` in its settings.yml (the default lists only `html`), and
 * there is no parameter for how many results to return, so the list is cut
 * here.
 */

import { plainLine } from "./text.js";
import type { SearchProvider, SearchResult } from "./types.js";
import { normalizeUrl } from "./urls.js";

const TIMEOUT_MS = 10_000;

/** A sentence for a status, built from the number alone — never from the response. */
function problem(status: number): string {
  if (status === 403) {
    return "Your SearXNG instance refused the request (403). It has to allow JSON results: add `json` to `search.formats` in its settings.yml and restart it.";
  }
  if (status === 429) return "Your SearXNG instance is rate limiting requests. Try again shortly.";
  if (status === 404) {
    return "Nothing answered at /search on that address. Check the SearXNG address in Settings.";
  }
  return `Your SearXNG instance answered with an error (${status}).`;
}

/**
 * The request, with every way it can fail turned into a sentence.
 *
 * Nothing from the thrown error or the response is passed on: a `fetch`
 * failure can carry the address, and an error page can carry anything.
 */
async function ask(url: string, signal: AbortSignal | undefined): Promise<unknown> {
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  let status = 0;

  try {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    status = response.status;
    if (response.ok) return await response.json();
  } catch (error) {
    const name = (error as Error | null)?.name;
    if (deadline.aborted || name === "TimeoutError") {
      throw new Error("Your SearXNG instance took too long to answer.");
    }
    if (signal?.aborted || name === "AbortError") throw new Error("The search was cancelled.");
    // A status means the instance answered and the body was not JSON — what
    // a login page or a proxy in front of it sends.
    throw new Error(
      status
        ? "That address did not answer with SearXNG's JSON. Check it in Settings."
        : "Could not reach your SearXNG instance. Check its address in Settings.",
    );
  }

  throw new Error(problem(status));
}

export const searxng: SearchProvider = {
  id: "searxng",
  label: "SearXNG",
  needsBaseUrl: true,
  needsKey: false,
  defaultKeyEnv: null,

  async search(query, { count, baseUrl, signal }): Promise<SearchResult[]> {
    if (!baseUrl) throw new Error("SearXNG needs the address of your instance.");

    // Appended rather than resolved with `new URL("/search", base)`, which
    // would discard the path of an instance served under one.
    const url = `${baseUrl.replace(/\/+$/, "")}/search?${new URLSearchParams({ q: query, format: "json" })}`;
    const body = await ask(url, signal);

    const items = (body as { results?: unknown } | null)?.results;
    if (!Array.isArray(items)) return [];

    const results: SearchResult[] = [];
    for (const item of items as Record<string, unknown>[]) {
      if (results.length >= count) break;
      // The same test `fetch_url` applies, so nothing is listed that could
      // not be opened.
      if (typeof item?.url !== "string" || !normalizeUrl(item.url)) continue;

      const published = plainLine(item.publishedDate, 40);
      results.push({
        title: plainLine(item.title, 200),
        url: item.url,
        snippet: plainLine(item.content, 500),
        ...(published ? { published } : {}),
      });
    }
    return results;
  },
};
