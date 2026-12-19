/**
 * The built page, and the policy it is served with.
 *
 * Two properties: a request cannot read outside the bundle, and the browser is
 * told that this page loads nothing from anywhere else — which is what stops an
 * image in a model's reply from carrying data out.
 */

import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { contentSecurityPolicy, createPageServer } from "../src/server/page.js";

const THEME = `(() => { document.documentElement.dataset.theme = "dark"; })();`;
const INDEX = `<!doctype html><html><head><script>${THEME}</script><script type="module" src="/assets/app.js"></script></head><body><div id="root"></div></body></html>`;

let page: (pathname: string) => Promise<Response>;
let base: string;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "modeldock-page-"));
  const root = join(base, "web");
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "index.html"), INDEX);
  writeFileSync(join(root, "assets", "app.js"), "console.log('app')");
  writeFileSync(join(base, "secret.txt"), "outside the bundle");
  // A sibling whose name merely starts with the root's.
  mkdirSync(join(base, "web-private"));
  writeFileSync(join(base, "web-private", "notes.txt"), "also outside");
  page = createPageServer(root);
});

describe("the policy", () => {
  it("lets images come only from the page itself or data it already holds", () => {
    const policy = contentSecurityPolicy(INDEX);
    const images = policy.split("; ").find((part) => part.startsWith("img-src"));

    expect(images).toBe("img-src 'self' data: blob:");
    expect(policy).toContain("connect-src 'self'");
    expect(policy).toContain("default-src 'self'");
    expect(policy).not.toMatch(/https?:/);
    expect(policy).not.toContain("*");
  });

  it("allows the one inline script by its hash, and no other", () => {
    const policy = contentSecurityPolicy(INDEX);
    const scripts = policy.split("; ").find((part) => part.startsWith("script-src"));

    expect(scripts).toBe(`script-src 'self' 'sha256-${hash("sha256", THEME, "base64")}'`);
    expect(scripts).not.toContain("unsafe-inline");
    expect(scripts).not.toContain("unsafe-eval");
  });

  it("refuses to be framed", () => {
    expect(contentSecurityPolicy(INDEX)).toContain("frame-ancestors 'none'");
  });
});

describe("serving", () => {
  it("sends the policy and its companions with the page and with every asset", async () => {
    for (const path of ["/", "/assets/app.js", "/some/client/route"]) {
      const response = await page(path);

      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-security-policy"), path).toContain("img-src 'self'");
      expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
      expect(response.headers.get("x-frame-options"), path).toBe("DENY");
    }
  });

  it("serves a file as what it is", async () => {
    const response = await page("/assets/app.js");
    expect(response.headers.get("content-type")).toContain("text/javascript");
    expect(await response.text()).toContain("console.log");
  });

  it("answers a path outside the bundle with the page, not the file", async () => {
    for (const path of [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/..%2fsecret.txt",
      "/assets/../../secret.txt",
      "/../web-private/notes.txt",
    ]) {
      const body = await (await page(path)).text();
      expect(body, path).toContain('<div id="root">');
      expect(body, path).not.toContain("outside");
    }
  });

  it("does not throw on a path that cannot be decoded", async () => {
    const response = await page("/%E0%A4%A");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<div id="root">');
  });
});
