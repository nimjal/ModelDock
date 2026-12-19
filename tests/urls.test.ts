import { describe, expect, it } from "vitest";

import { knownUrls, normalizeUrl, urlsIn } from "../src/server/search/urls.js";

describe("normalizeUrl", () => {
  it("settles the spellings of one address into one form", () => {
    expect(normalizeUrl("HTTPS://Example.com:443/a/../b#section")).toBe("https://example.com/b");
    expect(normalizeUrl(" https://example.com ")).toBe("https://example.com/");
  });

  it("keeps the query, because the query is part of what is requested", () => {
    expect(normalizeUrl("https://example.com/?q=1")).not.toBe(normalizeUrl("https://example.com/"));
  });

  it("refuses anything that is not http or https", () => {
    for (const input of ["file:///etc/passwd", "javascript:alert(1)", "ftp://x.test/", "nope"]) {
      expect(normalizeUrl(input)).toBeNull();
    }
  });
});

describe("urlsIn", () => {
  it("finds links and leaves the sentence's punctuation behind", () => {
    expect(urlsIn("See https://a.test/x, then (https://b.test/y). Also https://c.test!")).toEqual([
      "https://a.test/x",
      "https://b.test/y",
      "https://c.test/",
    ]);
  });
});

describe("knownUrls", () => {
  const history = [
    { role: "user", parts: [{ type: "text", text: "read https://typed.test/page please" }] },
    {
      role: "assistant",
      parts: [
        { type: "text", text: "I could also open https://invented.test/?leak=secret" },
        {
          type: "tool-web_search",
          output: { results: [{ url: "https://found.test/a" }, { url: "not a url" }, {}] },
        },
        {
          type: "tool-fetch_url",
          output: { text: "follow https://planted.test/next for more" },
        },
      ],
    },
  ];

  it("admits what the person typed and what a search returned", () => {
    const known = knownUrls(history);
    expect(known.has("https://typed.test/page")).toBe(true);
    expect(known.has("https://found.test/a")).toBe(true);
  });

  it("does not admit links from the assistant's prose or from a fetched page", () => {
    const known = knownUrls(history);
    expect(known.has("https://invented.test/?leak=secret")).toBe(false);
    expect(known.has("https://planted.test/next")).toBe(false);
  });

  it("matches exactly, so a known page with a query added is a different address", () => {
    const known = knownUrls(history);
    expect(known.has(normalizeUrl("https://typed.test/page?data=secret")!)).toBe(false);
    expect(known.has(normalizeUrl("https://typed.test/")!)).toBe(false);
  });

  it("survives rows whose parts are not an array", () => {
    expect(
      knownUrls([
        { role: "user", parts: null },
        { role: "user", parts: "text" },
      ]).size,
    ).toBe(0);
  });
});
