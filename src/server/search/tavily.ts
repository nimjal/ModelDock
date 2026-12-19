/**
 * Tavily: a hosted search API built for models, as the other keyed choice.
 *
 * `POST https://api.tavily.com/search` with `{ query, max_results }` as JSON
 * and the key as a bearer token; results are under `results`.
 *
 * Only those two fields are sent. Tavily can also write an answer or return
 * whole pages, but the model here writes its own answers and `fetch_url` reads
 * pages through the outbound guard — so this asks for links and snippets, which
 * is also the cheapest request it offers. A consequence: `published_date` is
 * only reported for news searches, so `published` is usually absent.
 */

import { plainLine } from "./text.js";
import type { SearchProvider, SearchResult } from "./types.js";
import { normalizeUrl } from "./urls.js";

const ENDPOINT = "https://api.tavily.com/search";
const TIMEOUT_MS = 10_000;

/** A sentence for a status, built from the number alone — never from the response. */
function problem(status: number): string {
  if (status === 401 || status === 403) {
    return "Tavily rejected the API key. Check the key saved for it in Settings.";
  }
  if (status === 429) return "Tavily is rate limiting this key. Try again shortly.";
  // Tavily's own codes for a plan or pay-as-you-go limit being reached.
  if (status === 432 || status === 433) {
    return "This Tavily key has reached its usage limit. Raise it in the Tavily dashboard.";
  }
  if (status === 400 || status === 422) return "Tavily did not accept that query.";
  return `Tavily answered with an error (${status}).`;
}

/**
 * The request, with every way it can fail turned into a sentence.
 *
 * Nothing from the thrown error or the response is passed on, so neither the
 * key nor anything an error body says can reach the model.
 */
async function ask(
  payload: unknown,
  apiKey: string,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  let status = 0;

  try {
    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      // The key goes to this one host and nowhere a redirect points.
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    status = response.status;
    if (response.ok) return await response.json();
  } catch (error) {
    const name = (error as Error | null)?.name;
    if (deadline.aborted || name === "TimeoutError") {
      throw new Error("Tavily took too long to answer.");
    }
    if (signal?.aborted || name === "AbortError") throw new Error("The search was cancelled.");
    throw new Error(
      status ? "Tavily sent an answer that could not be read." : "Could not reach Tavily.",
    );
  }

  throw new Error(problem(status));
}

export const tavily: SearchProvider = {
  id: "tavily",
  label: "Tavily",
  needsBaseUrl: false,
  needsKey: true,
  defaultKeyEnv: "TAVILY_API_KEY",

  async search(query, { count, apiKey, signal }): Promise<SearchResult[]> {
    if (!apiKey) throw new Error("Tavily needs an API key.");

    const body = await ask({ query, max_results: count }, apiKey, signal);

    const items = (body as { results?: unknown } | null)?.results;
    if (!Array.isArray(items)) return [];

    const results: SearchResult[] = [];
    for (const item of items as Record<string, unknown>[]) {
      if (results.length >= count) break;
      // The same test `fetch_url` applies, so nothing is listed that could
      // not be opened.
      if (typeof item?.url !== "string" || !normalizeUrl(item.url)) continue;

      const published = plainLine(item.published_date, 40);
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
