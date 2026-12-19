/**
 * The three search providers, and the function that decides whether one is
 * configured.
 *
 * Nothing here touches the network: global `fetch` is replaced, so each test
 * states exactly what the provider's API is expected to be sent and hands back
 * the kind of answer that API gives. The properties that matter beyond "it
 * maps the fields" are that a failure is a readable sentence, and that the
 * sentence never contains the key.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { db } from "../src/server/db/index.js";
import { workspace } from "../src/server/db/schema.js";
import { patch } from "../src/server/db/write.js";
import { brave } from "../src/server/search/brave.js";
import { searchEngine } from "../src/server/search/registry.js";
import { searxng } from "../src/server/search/searxng.js";
import { tavily } from "../src/server/search/tavily.js";
import type { SearchProvider } from "../src/server/search/types.js";
import { workspaceRow } from "../src/server/workspace.js";

const KEY = "sk-secret-value-123";

interface Call {
  url: string;
  init: RequestInit;
}

/** Replace `fetch` with one canned answer, and record what it was asked. */
function stub(answer: (call: Call) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const call = { url: String(input), init };
    calls.push(call);
    return answer(call);
  });
  return calls;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const header = (call: Call, name: string) => new Headers(call.init.headers).get(name);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("searxng", () => {
  const options = { count: 5, baseUrl: "http://localhost:8888", apiKey: null };

  it("asks the instance for JSON and maps what comes back", async () => {
    const calls = stub(() =>
      json({
        results: [
          {
            title: "Node.js <b>releases</b>",
            url: "https://nodejs.org/en/about/releases",
            content: "LTS &amp; current&nbsp;lines &#8212; <em>updated</em>",
            publishedDate: "2026-10-01T00:00:00",
          },
          { title: "No date", url: "https://example.com/a", content: "plain", publishedDate: null },
        ],
      }),
    );

    const results = await searxng.search("node lts & more", options);

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe("http://localhost:8888/search");
    expect(url.searchParams.get("q")).toBe("node lts & more");
    expect(url.searchParams.get("format")).toBe("json");
    expect(calls[0]!.init.method ?? "GET").toBe("GET");
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);

    expect(results).toEqual([
      {
        title: "Node.js releases",
        url: "https://nodejs.org/en/about/releases",
        snippet: "LTS & current lines — updated",
        published: "2026-10-01T00:00:00",
      },
      { title: "No date", url: "https://example.com/a", snippet: "plain" },
    ]);
  });

  it("keeps the path of an instance served under one", async () => {
    const calls = stub(() => json({ results: [] }));
    await searxng.search("q", { ...options, baseUrl: "https://home.example/searx/" });
    expect(calls[0]!.url.startsWith("https://home.example/searx/search?")).toBe(true);
  });

  it("cuts the list to the count, since the API has no such parameter", async () => {
    stub(() =>
      json({
        results: Array.from({ length: 20 }, (_, i) => ({
          title: `r${i}`,
          url: `https://example.com/${i}`,
          content: "",
        })),
      }),
    );
    expect(await searxng.search("q", { ...options, count: 3 })).toHaveLength(3);
  });

  it("drops results that are not http(s) links, and caps long fields", async () => {
    stub(() =>
      json({
        results: [
          { title: "js", url: "javascript:alert(1)", content: "x" },
          { title: "file", url: "file:///etc/passwd", content: "x" },
          { title: "none", content: "x" },
          null,
          { title: "t".repeat(500), url: "https://example.com/long", content: "s".repeat(2000) },
        ],
      }),
    );

    const results = await searxng.search("q", options);
    expect(results).toHaveLength(1);
    expect(results[0]!.title).toHaveLength(200);
    expect(results[0]!.snippet).toHaveLength(500);
  });

  it("explains a 403 as the JSON format being switched off", async () => {
    stub(() => new Response("<html>Forbidden</html>", { status: 403 }));
    await expect(searxng.search("q", options)).rejects.toThrow(/json.*settings\.yml/s);
  });

  it("explains a 200 that is not JSON, a 429 and an unreachable instance", async () => {
    stub(() => new Response("<html>login</html>", { status: 200 }));
    await expect(searxng.search("q", options)).rejects.toThrow(
      /did not answer with SearXNG's JSON/,
    );

    stub(() => new Response("", { status: 429 }));
    await expect(searxng.search("q", options)).rejects.toThrow(/rate limiting/);

    stub(() => {
      throw new TypeError("fetch failed: connect ECONNREFUSED http://localhost:8888/search?q=q");
    });
    const error = await searxng.search("q", options).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/Could not reach your SearXNG instance/);
    expect((error as Error).message).not.toContain("localhost");
  });

  it("reports a timeout and a cancelled turn", async () => {
    stub(() => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    await expect(searxng.search("q", options)).rejects.toThrow(/took too long/);

    const controller = new AbortController();
    controller.abort();
    const calls = stub(({ init }) => {
      // What real `fetch` does with a signal that has already fired.
      if (init.signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
      return json({ results: [] });
    });
    await expect(searxng.search("q", { ...options, signal: controller.signal })).rejects.toThrow(
      /cancelled/,
    );
    expect(calls[0]!.init.signal?.aborted).toBe(true);
  });

  it("refuses to run without an address", async () => {
    await expect(searxng.search("q", { ...options, baseUrl: null })).rejects.toThrow(/address/);
  });
});

describe("brave", () => {
  const options = { count: 4, baseUrl: null, apiKey: KEY };

  it("sends the key as X-Subscription-Token and maps web.results", async () => {
    const calls = stub(() =>
      json({
        web: {
          results: [
            {
              title: "Hono &ndash; <strong>web</strong> framework",
              url: "https://hono.dev/",
              description: "Fast, <strong>lightweight</strong>, built on Web Standards.",
              age: "3 days ago",
              page_age: "2026-11-11T09:00:00",
            },
            { title: "Old", url: "https://example.com/old", description: "d", age: "May 2, 2024" },
            { title: "Bare", url: "https://example.com/bare", description: "d" },
          ],
        },
      }),
    );

    const results = await brave.search("hono framework", options);

    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://api.search.brave.com/res/v1/web/search");
    expect(url.searchParams.get("q")).toBe("hono framework");
    expect(url.searchParams.get("count")).toBe("4");
    expect(calls[0]!.url).not.toContain(KEY);
    expect(calls[0]!.init.method ?? "GET").toBe("GET");
    expect(header(calls[0]!, "x-subscription-token")).toBe(KEY);
    // A redirect would carry this header with it to another host.
    expect(calls[0]!.init.redirect).toBe("error");

    expect(results).toEqual([
      {
        title: "Hono – web framework",
        url: "https://hono.dev/",
        snippet: "Fast, lightweight, built on Web Standards.",
        published: "2026-11-11T09:00:00",
      },
      { title: "Old", url: "https://example.com/old", snippet: "d", published: "May 2, 2024" },
      { title: "Bare", url: "https://example.com/bare", snippet: "d" },
    ]);
  });

  it("returns nothing when the answer has no web results", async () => {
    stub(() => json({ type: "search", query: {} }));
    expect(await brave.search("q", options)).toEqual([]);
  });

  it("refuses to run without a key", async () => {
    await expect(brave.search("q", { ...options, apiKey: null })).rejects.toThrow(/API key/);
  });
});

describe("tavily", () => {
  const options = { count: 3, baseUrl: null, apiKey: KEY };

  it("posts the query as JSON with a bearer token and maps results", async () => {
    const calls = stub(() =>
      json({
        query: "vitest mocking",
        results: [
          {
            title: "Mocking | Vitest",
            url: "https://vitest.dev/guide/mocking",
            content: "How to mock   modules\nand timers.",
            score: 0.93,
            published_date: "Mon, 02 Nov 2026 10:00:00 GMT",
          },
          { title: "Other", url: "https://example.com/x", content: "c", score: 0.5 },
        ],
      }),
    );

    const results = await tavily.search("vitest mocking", options);

    expect(calls[0]!.url).toBe("https://api.tavily.com/search");
    expect(calls[0]!.init.method).toBe("POST");
    expect(header(calls[0]!, "authorization")).toBe(`Bearer ${KEY}`);
    expect(header(calls[0]!, "content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      query: "vitest mocking",
      max_results: 3,
    });
    expect(calls[0]!.init.redirect).toBe("error");

    expect(results).toEqual([
      {
        title: "Mocking | Vitest",
        url: "https://vitest.dev/guide/mocking",
        snippet: "How to mock modules and timers.",
        published: "Mon, 02 Nov 2026 10:00:00 GMT",
      },
      { title: "Other", url: "https://example.com/x", snippet: "c" },
    ]);
  });

  it("names a used-up plan as that", async () => {
    stub(() => json({ detail: { error: "limit" } }, 432));
    await expect(tavily.search("q", options)).rejects.toThrow(/usage limit/);
  });
});

describe.each<[string, SearchProvider]>([
  ["brave", brave],
  ["tavily", tavily],
])("%s: failures", (_name, provider) => {
  const options = { count: 5, baseUrl: null, apiKey: KEY };

  /** The message of the failure, which must never repeat the key. */
  async function failure(): Promise<string> {
    const error = await provider.search("q", options).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).not.toContain(KEY);
    expect(message).not.toMatch(/https?:\/\//);
    return message;
  }

  it.each([
    [401, /rejected the API key/],
    [403, /rejected the API key/],
    [429, /rate limiting/],
    [500, /answered with an error \(500\)/],
  ])("turns a %i into a sentence", async (status, pattern) => {
    // An error body that repeats the key back, as a careless API might.
    stub(() => json({ error: `bad token ${KEY}`, detail: { error: `invalid ${KEY}` } }, status));
    expect(await failure()).toMatch(pattern);
  });

  it("does not pass on a network error's own message", async () => {
    stub(() => {
      throw new TypeError(`fetch failed for https://api.example/?key=${KEY}`);
    });
    expect(await failure()).toMatch(/Could not reach/);
  });

  it("reports a timeout", async () => {
    stub(() => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    expect(await failure()).toMatch(/took too long/);
  });

  it("reports a cancelled turn, and hands the caller's signal to fetch", async () => {
    const controller = new AbortController();
    controller.abort();

    const calls = stub(({ init }) => {
      // What real `fetch` does with a signal that has already fired.
      if (init.signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
      return json({});
    });

    await expect(provider.search("q", { ...options, signal: controller.signal })).rejects.toThrow(
      /cancelled/,
    );
    expect(calls[0]!.init.signal?.aborted).toBe(true);
  });

  it("reports a 200 whose body is not JSON", async () => {
    stub(() => new Response("<html>", { status: 200 }));
    expect(await failure()).toMatch(/could not be read/);
  });
});

describe("searchEngine", () => {
  const ENV = "MODELDOCK_TEST_SEARCH_KEY";

  /** Write the three settings straight to the workspace row. */
  async function configure(settings: {
    searchProvider: string | null;
    searchBaseUrl?: string | null;
    searchApiKeyEnv?: string | null;
  }): Promise<void> {
    const row = await workspaceRow(db());
    patch(db(), workspace, row.id, {
      searchBaseUrl: null,
      searchApiKeyEnv: null,
      ...settings,
    });
  }

  afterEach(async () => {
    delete process.env[ENV];
    await configure({ searchProvider: null });
  });

  it("is null on a fresh install", async () => {
    expect(await searchEngine(db())).toBeNull();
  });

  it("is null for SearXNG until it has an address", async () => {
    await configure({ searchProvider: "searxng" });
    expect(await searchEngine(db())).toBeNull();

    await configure({ searchProvider: "searxng", searchBaseUrl: "http://localhost:8888" });
    const engine = await searchEngine(db());
    expect(engine).toMatchObject({ baseUrl: "http://localhost:8888", apiKey: null });
    expect(engine!.provider).toBe(searxng);
  });

  it("is null for a keyed provider until the variable is named and set", async () => {
    await configure({ searchProvider: "brave" });
    expect(await searchEngine(db())).toBeNull();

    await configure({ searchProvider: "brave", searchApiKeyEnv: ENV });
    expect(await searchEngine(db())).toBeNull();

    process.env[ENV] = KEY;
    const engine = await searchEngine(db());
    expect(engine).toMatchObject({ baseUrl: null, apiKey: KEY });
    expect(engine!.provider).toBe(brave);

    delete process.env[ENV];
    expect(await searchEngine(db())).toBeNull();
  });

  it("is null for a provider this version does not know", async () => {
    await configure({ searchProvider: "bing", searchBaseUrl: "http://localhost:1" });
    expect(await searchEngine(db())).toBeNull();
  });
});
