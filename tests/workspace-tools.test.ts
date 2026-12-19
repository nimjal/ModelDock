import { describe, expect, it } from "vitest";

import { createApp } from "./helpers.js";

// `app.request` has no wire to carry a Host header, so each call sends the one
// a browser would — the same arrangement as `tests/api.test.ts`.
const HEADERS = { "content-type": "application/json", host: "127.0.0.1:8765" };

const read = (app: ReturnType<typeof createApp>) =>
  app.request("/api/workspace", { headers: HEADERS });

const patch = (app: ReturnType<typeof createApp>, body: unknown) =>
  app.request("/api/workspace", { method: "PATCH", headers: HEADERS, body: JSON.stringify(body) });

describe("workspace: search and sandbox settings", () => {
  it("starts with both tools off and nothing wrong", async () => {
    const view = await (await read(createApp({ port: 8765 }))).json();

    expect(view.search).toMatchObject({ provider: null, active: false, problem: null });
    expect(view.search.providers.map((p: { id: string }) => p.id)).toEqual([
      "searxng",
      "brave",
      "tavily",
    ]);
    expect(view.sandbox).toMatchObject({ enabled: false, network: false, state: "off" });
  });

  it("explains a provider that is chosen but missing what it needs", async () => {
    const app = createApp({ port: 8765 });

    const bare = await (await patch(app, { searchProvider: "searxng" })).json();
    expect(bare.search.active).toBe(false);
    expect(bare.search.problem).toMatch(/address/);

    const set = await (await patch(app, { searchBaseUrl: "http://localhost:8888/?x=1#y" })).json();
    expect(set.search.baseUrl).toBe("http://localhost:8888");
    expect(set.search).toMatchObject({ active: true, problem: null });

    const keyed = await (
      await patch(app, { searchProvider: "brave", searchApiKeyEnv: "BRAVE_TEST_UNSET_KEY" })
    ).json();
    expect(keyed.search.active).toBe(false);
    expect(keyed.search.problem).toMatch(/BRAVE_TEST_UNSET_KEY is not set/);

    const off = await (await patch(app, { searchProvider: null })).json();
    expect(off.search).toMatchObject({ provider: null, active: false, problem: null });
  });

  it("refuses values that are not what the setting is", async () => {
    const app = createApp({ port: 8765 });

    for (const body of [
      { searchProvider: "bing" },
      { searchBaseUrl: "file:///etc/passwd" },
      { searchBaseUrl: "http://user:pass@host/" },
      { searchApiKeyEnv: "NODE_OPTIONS" },
      { searchApiKeyEnv: "not a name" },
      { sandboxEnabled: "false" },
      { sandboxNetwork: 1 },
      { sandboxImage: "python; rm -rf /" },
      { sandboxImage: "--privileged" },
    ]) {
      const response = await patch(app, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("stores an image name and clears it again", async () => {
    const app = createApp({ port: 8765 });

    const set = await (
      await patch(app, { sandboxImage: " docker.io/library/node:24-slim " })
    ).json();
    expect(set.sandbox.image).toBe("docker.io/library/node:24-slim");

    const cleared = await (await patch(app, { sandboxImage: null })).json();
    expect(cleared.sandbox.image).toBeNull();
  });
});
