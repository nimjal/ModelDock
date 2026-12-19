/**
 * The outbound-request guard.
 *
 * The claim under test is that a model asking for a URL cannot reach this
 * computer or the network it sits on — not by spelling the address oddly, not
 * through DNS, and not through a redirect from somewhere that was allowed.
 *
 * Nothing here touches the real network. The resolver is stubbed, and the
 * server is a local one reached through the `lookup` option, which maps a
 * made-up public-looking name onto it. That option is the one deliberate way
 * round the address check, so the tests that prove the check use the real
 * `guardedLookup` instead.
 */

import dns from "node:dns";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  assertPublicUrl,
  BlockedUrlError,
  GuardedGetError,
  guardedGet,
  guardedLookup,
  isPublicAddress,
  resolveRedirect,
} from "../src/server/net/guard.js";

/** Make `dns.lookup` answer with `addresses`, in the `all: true` shape the guard asks for. */
function stubDns(...addresses: string[]) {
  return vi.spyOn(dns, "lookup").mockImplementation(((
    _hostname: string,
    _options: unknown,
    callback: (error: null, found: dns.LookupAddress[]) => void,
  ) => {
    callback(
      null,
      addresses.map((address) => ({ address, family: net.isIP(address) })),
    );
  }) as never);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isPublicAddress", () => {
  it.each([
    // One or two addresses from every blocked range, edges included.
    "0.0.0.0",
    "0.255.255.255",
    "10.0.0.1",
    "10.255.255.255",
    "100.64.0.1",
    "100.127.255.255",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.1",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.19.255.255",
    "198.51.100.7",
    "203.0.113.7",
    "224.0.0.1",
    "239.255.255.255",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::127.0.0.1",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "fe80::1%eth0",
    "febf::1",
    "ff02::1",
    "64:ff9b::7f00:1",
    "64:ff9b:1::7f00:1",
    "100::1",
    "2002:7f00:1::",
    "2001::1",
    "2001:db8::1",
    // IPv4-mapped, in both spellings. No rule names these: `BlockList`
    // applies the IPv4 rules to them, and this is what pins that.
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:10.0.0.1",
    "::ffff:192.168.1.1",
    "::ffff:a9fe:a9fe",
    // Not addresses at all.
    "",
    "localhost",
    "example.com",
    "1.2.3",
    "[::1]",
  ])("refuses %s", (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each([
    "1.1.1.1",
    "8.8.8.8",
    "93.184.216.34",
    // Just outside a blocked range on either side.
    "9.255.255.255",
    "11.0.0.0",
    "100.63.255.255",
    "100.128.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "192.167.255.255",
    "198.17.255.255",
    "198.20.0.0",
    "223.255.255.255",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "2001:1::1",
    "::ffff:8.8.8.8",
  ])("allows %s", (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });
});

describe("assertPublicUrl", () => {
  it.each([
    // Every way of writing 127.0.0.1 that `new URL()` accepts.
    "http://127.0.0.1:8765/api/keys",
    "http://0x7f.1/",
    "http://0x7f000001/",
    "http://2130706433/",
    "http://017700000001/",
    "http://127.1/",
    "http://0/",
    "http://[::1]:8765/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[::127.0.0.1]/",
    "http://[fd00::1]/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://localhost:8765/",
    "http://LOCALHOST/",
    "http://localhost./",
    "http://foo.localhost/",
    "http://foo.localhost./",
    // Credentials, with an otherwise fine host.
    "http://user:pass@example.com/",
    "http://user@example.com/",
    "file:///etc/passwd",
    "ftp://example.com/file",
    "javascript:alert(1)",
    "data:text/plain,hi",
    "not a url",
    "",
  ])("refuses %s", (url) => {
    expect(() => assertPublicUrl(url)).toThrow(BlockedUrlError);
  });

  it("confirms new URL() normalises the odd IPv4 forms, which the literal check relies on", () => {
    for (const host of ["0x7f.1", "2130706433", "127.1", "017700000001"]) {
      expect(new URL(`http://${host}/`).hostname).toBe("127.0.0.1");
    }
    expect(new URL("http://[::ffff:127.0.0.1]/").hostname).toBe("[::ffff:7f00:1]");
  });

  it.each([
    "http://example.com/",
    "https://example.com:8443/path?q=1",
    "http://8.8.8.8/",
    "https://[2606:4700:4700::1111]/",
    // A name that merely contains the word is not the reserved one.
    "http://localhost.example.com/",
    "http://notlocalhost/",
  ])("allows %s", (url) => {
    expect(assertPublicUrl(url).href).toBe(new URL(url).href);
  });

  it("accepts a URL object as well as a string", () => {
    expect(assertPublicUrl(new URL("https://example.com/a")).href).toBe("https://example.com/a");
    expect(() => assertPublicUrl(new URL("http://127.0.0.1/"))).toThrow(BlockedUrlError);
  });

  it("names the host and nothing else in its message", () => {
    const message = (url: string): string => {
      try {
        assertPublicUrl(url);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("expected a refusal");
    };

    for (const text of [
      message("http://127.0.0.1:8765/api/keys?token=hunter2"),
      message("http://alice:hunter2@example.com/private?token=hunter2"),
      message("http://localhost/private?token=hunter2"),
    ]) {
      expect(text).not.toContain("hunter2");
      expect(text).not.toContain("private");
      expect(text).not.toContain("api/keys");
    }
  });
});

describe("resolveRedirect", () => {
  const from = new URL("https://example.com/a/b");

  it("resolves a relative Location against the page that sent it", () => {
    expect(resolveRedirect(from, "../c").href).toBe("https://example.com/c");
    expect(resolveRedirect(from, "https://other.example/x").href).toBe("https://other.example/x");
  });

  it("refuses a downgrade from https to http, but not the upgrade", () => {
    expect(() => resolveRedirect(from, "http://example.com/a")).toThrow(BlockedUrlError);
    expect(resolveRedirect(new URL("http://example.com/"), "https://example.com/").protocol).toBe(
      "https:",
    );
  });

  it.each([
    "http://127.0.0.1:8765/",
    "//localhost/",
    "https://[::1]/",
    "file:///etc/passwd",
    "https://u:p@example.com/",
  ])("refuses a redirect to %s", (location) => {
    expect(() => resolveRedirect(from, location)).toThrow(BlockedUrlError);
  });
});

describe("guardedLookup", () => {
  type Answer = { error: Error | null; address: string | dns.LookupAddress[]; family?: number };

  function resolve(options: dns.LookupOptions): Promise<Answer> {
    return new Promise((done) => {
      guardedLookup("name.test", options, (error, address, family) =>
        done({ error, address, family }),
      );
    });
  }

  it("refuses a name when any one of its addresses is private", async () => {
    const lookup = stubDns("93.184.216.34", "10.0.0.5", "2606:4700:4700::1111");

    const { error } = await resolve({ all: true });

    // If the stub had missed, this would have been a real DNS query.
    expect(lookup).toHaveBeenCalledOnce();
    expect(error).toBeInstanceOf(BlockedUrlError);
    expect(error?.message).toContain("name.test");
    expect(error?.message).not.toContain("10.0.0.5");
  });

  it.each(["127.0.0.1", "::1", "::ffff:127.0.0.1", "169.254.169.254", "fe80::1%eth0"])(
    "refuses a name that resolves to %s",
    async (address) => {
      stubDns(address);
      expect((await resolve({ all: true })).error).toBeInstanceOf(BlockedUrlError);
      expect((await resolve({})).error).toBeInstanceOf(BlockedUrlError);
    },
  );

  it("refuses a name that resolves to nothing", async () => {
    stubDns();
    expect((await resolve({ all: true })).error).toBeInstanceOf(BlockedUrlError);
  });

  it("hands back exactly the checked addresses, in the shape Node asked for", async () => {
    const lookup = stubDns("93.184.216.34", "2606:4700:4700::1111");

    // With autoSelectFamily, the default, Node passes `all: true`.
    expect(await resolve({ all: true, hints: 32 })).toEqual({
      error: null,
      address: [
        { address: "93.184.216.34", family: 4 },
        { address: "2606:4700:4700::1111", family: 6 },
      ],
      family: undefined,
    });

    // Without it, Node wants a single address and its family.
    expect(await resolve({ family: 4 })).toEqual({
      error: null,
      address: "93.184.216.34",
      family: 4,
    });

    // Either way the resolver itself is asked for everything, so nothing
    // goes unchecked.
    expect(lookup.mock.calls.map((call) => call[1])).toEqual([
      { family: undefined, hints: 32, all: true },
      { family: 4, hints: undefined, all: true },
    ]);
  });

  it("refuses localhost through the real resolver", async () => {
    // The one test that does not stub `dns.lookup`: it proves the arguments
    // the guard passes are ones this Node accepts. `localhost` is answered by
    // the machine itself, so nothing leaves it.
    const answer = await new Promise<Error | null>((done) => {
      guardedLookup("localhost", { all: true, hints: 32 }, (error) => done(error));
    });
    expect(answer).toBeInstanceOf(BlockedUrlError);
  });

  it("passes a resolver failure through", async () => {
    const failure = Object.assign(new Error("getaddrinfo ENOTFOUND name.test"), {
      code: "ENOTFOUND",
    });
    vi.spyOn(dns, "lookup").mockImplementation(((
      _hostname: string,
      _options: unknown,
      callback: (error: Error) => void,
    ) => callback(failure)) as never);

    expect((await resolve({ all: true })).error).toBe(failure);
  });
});

describe("guardedGet", () => {
  let server: http.Server;
  let port: number;
  /** Paths the server was actually asked for, to prove a refused request never left. */
  let hits: string[] = [];
  let headers: http.IncomingHttpHeaders = {};

  /** Stands in for DNS: every name is the local test server. Answers both callback shapes. */
  const toLocal: net.LookupFunction = (_hostname, options, callback) => {
    if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
    else callback(null, "127.0.0.1", 4);
  };

  const at = (path: string): string => `http://public.test:${port}${path}`;

  async function failure(run: Promise<unknown>): Promise<GuardedGetError> {
    const error = await run.then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(GuardedGetError);
    return error as GuardedGetError;
  }

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = req.url ?? "/";
      hits.push(path);
      headers = req.headers;

      const redirect = (location: string): void => {
        res.writeHead(302, { location }).end();
      };

      if (path === "/ok") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("hello");
      } else if (path === "/missing") {
        res.writeHead(404, { "content-type": "text/plain" }).end("nope");
      } else if (path === "/a") {
        redirect("/b");
      } else if (path === "/b") {
        redirect(at("/ok"));
      } else if (path === "/to-loopback") {
        redirect(`http://127.0.0.1:${port}/ok`);
      } else if (path === "/to-localhost") {
        redirect(`http://localhost:${port}/ok`);
      } else if (path === "/to-file") {
        redirect("file:///etc/passwd");
      } else if (path === "/loop") {
        redirect("/loop");
      } else if (path === "/big") {
        res.writeHead(200, { "content-type": "text/plain" }).end("x".repeat(5000));
      } else if (path === "/gzip") {
        res
          .writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" })
          .end(gzipSync("squeezed"));
      } else if (path === "/deflate") {
        res
          .writeHead(200, { "content-type": "text/plain", "content-encoding": "deflate" })
          .end(deflateSync("squeezed"));
      } else if (path === "/br") {
        res
          .writeHead(200, { "content-type": "text/plain", "content-encoding": "br" })
          .end(brotliCompressSync("squeezed"));
      } else if (path === "/bomb") {
        // A megabyte of zeros is about a kilobyte on the wire.
        res
          .writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" })
          .end(gzipSync(Buffer.alloc(1024 * 1024)));
      } else if (path === "/bad-gzip") {
        res
          .writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" })
          .end("this is not gzip");
      } else if (path === "/odd-encoding") {
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "zstd" }).end("???");
      } else if (path === "/drip") {
        // Never idle, never finished: an idle timeout would not catch this.
        res.writeHead(200, { "content-type": "text/plain" });
        const timer = setInterval(() => res.write("."), 20);
        res.on("close", () => clearInterval(timer));
      } else if (path === "/hang") {
        // Headers, one chunk, then nothing.
        res.writeHead(200, { "content-type": "image/png" });
        res.write("partial");
      } else if (path === "/cut") {
        res.writeHead(200, { "content-type": "text/plain", "content-length": "100" });
        res.write("partial");
        setTimeout(() => res.destroy(), 20);
      } else {
        res.writeHead(500).end();
      }
    });

    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(() => {
    hits = [];
  });

  afterAll(async () => {
    // Several routes leave a response open on purpose.
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  it("returns a normal response", async () => {
    const response = await guardedGet(at("/ok"), { lookup: toLocal });

    expect(response).toEqual({
      url: at("/ok"),
      status: 200,
      contentType: "text/plain; charset=utf-8",
      body: Buffer.from("hello"),
    });
  });

  it("sends a plain request: its own user agent, no cookies, no credentials", async () => {
    await guardedGet(at("/ok"), { lookup: toLocal });

    expect(headers["user-agent"]).toBe("modeldock");
    expect(headers["accept-encoding"]).toBe("gzip, deflate, br");
    expect(headers.cookie).toBeUndefined();
    expect(headers.authorization).toBeUndefined();
  });

  it("returns an error status rather than throwing", async () => {
    const response = await guardedGet(at("/missing"), { lookup: toLocal });

    expect(response.status).toBe(404);
    expect(response.body.toString()).toBe("nope");
  });

  it("follows a redirect chain and reports where it ended", async () => {
    const response = await guardedGet(at("/a"), { lookup: toLocal });

    expect(response.url).toBe(at("/ok"));
    expect(response.body.toString()).toBe("hello");
    expect(hits).toEqual(["/a", "/b", "/ok"]);
  });

  it.each(["/to-loopback", "/to-localhost", "/to-file"])(
    "refuses the redirect from %s even though the first hop was allowed",
    async (path) => {
      await expect(guardedGet(at(path), { lookup: toLocal })).rejects.toBeInstanceOf(
        BlockedUrlError,
      );

      // The redirect target was never requested.
      expect(hits).toEqual([path]);
    },
  );

  it("stops a redirect loop at the limit", async () => {
    const error = await failure(guardedGet(at("/loop"), { lookup: toLocal }));
    expect(error.reason).toBe("too_many_redirects");
    // The first request, then five redirects followed.
    expect(hits).toHaveLength(6);

    hits = [];
    const none = await failure(guardedGet(at("/a"), { lookup: toLocal, maxRedirects: 0 }));
    expect(none.reason).toBe("too_many_redirects");
    expect(hits).toEqual(["/a"]);
  });

  it.each(["/gzip", "/deflate", "/br"])("decompresses the body from %s", async (path) => {
    const response = await guardedGet(at(path), { lookup: toLocal });
    expect(response.body.toString()).toBe("squeezed");
  });

  it("rejects a body over the cap instead of truncating it", async () => {
    const error = await failure(guardedGet(at("/big"), { lookup: toLocal, maxBytes: 4999 }));
    expect(error.reason).toBe("too_large");

    // Exactly at the cap is fine.
    const response = await guardedGet(at("/big"), { lookup: toLocal, maxBytes: 5000 });
    expect(response.body).toHaveLength(5000);
  });

  it("measures the cap after decompression", async () => {
    // About 1 KB on the wire, so a cap counted there would let it through.
    const error = await failure(guardedGet(at("/bomb"), { lookup: toLocal, maxBytes: 64 * 1024 }));
    expect(error.reason).toBe("too_large");
  });

  it("rejects a corrupt or unsupported encoding rather than returning raw bytes", async () => {
    expect((await failure(guardedGet(at("/bad-gzip"), { lookup: toLocal }))).reason).toBe(
      "network",
    );
    expect((await failure(guardedGet(at("/odd-encoding"), { lookup: toLocal }))).reason).toBe(
      "bad_encoding",
    );
  });

  it("rejects a response that is cut off, without waiting for the deadline", async () => {
    const started = Date.now();
    const error = await failure(guardedGet(at("/cut"), { lookup: toLocal, timeoutMs: 5000 }));

    expect(error.reason).toBe("network");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("holds a slow response to one deadline for the whole call", async () => {
    const started = Date.now();
    const error = await failure(guardedGet(at("/drip"), { lookup: toLocal, timeoutMs: 200 }));

    expect(error.reason).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("stops when the signal aborts, before or during the request", async () => {
    const controller = new AbortController();
    const pending = failure(
      guardedGet(at("/drip"), { lookup: toLocal, signal: controller.signal, timeoutMs: 5000 }),
    );
    setTimeout(() => controller.abort(), 50);
    expect((await pending).reason).toBe("aborted");

    hits = [];
    const already = await failure(
      guardedGet(at("/ok"), { lookup: toLocal, signal: AbortSignal.abort() }),
    );
    expect(already.reason).toBe("aborted");
    expect(hits).toEqual([]);
  });

  it("asks accept() before reading any of the body", async () => {
    const seen: string[] = [];
    const started = Date.now();

    // /hang never finishes its body, so only a rejection made on the headers
    // can come back this quickly.
    const error = await failure(
      guardedGet(at("/hang"), {
        lookup: toLocal,
        timeoutMs: 5000,
        accept: (contentType) => {
          seen.push(contentType);
          return contentType.startsWith("text/");
        },
      }),
    );

    expect(error.reason).toBe("not_accepted");
    expect(seen).toEqual(["image/png"]);
    expect(Date.now() - started).toBeLessThan(3000);

    const response = await guardedGet(at("/ok"), {
      lookup: toLocal,
      accept: (contentType) => contentType.startsWith("text/"),
    });
    expect(response.status).toBe(200);
  });

  it("does not ask accept() about a redirect, only about the final response", async () => {
    const seen: string[] = [];
    await guardedGet(at("/a"), {
      lookup: toLocal,
      accept: (contentType) => {
        seen.push(contentType);
        return true;
      },
    });

    expect(seen).toEqual(["text/plain; charset=utf-8"]);
  });

  it("refuses an IP literal without making a request, since Node skips lookup for those", async () => {
    await expect(guardedGet(`http://127.0.0.1:${port}/ok`)).rejects.toBeInstanceOf(BlockedUrlError);
    await expect(guardedGet(`http://[::ffff:127.0.0.1]:${port}/ok`)).rejects.toBeInstanceOf(
      BlockedUrlError,
    );
    expect(hits).toEqual([]);
  });

  it("by default resolves through guardedLookup, so a name pointing here never connects", async () => {
    // The rebinding case: a public-looking name whose records include this
    // computer. No `lookup` option, so this is the path real callers take.
    const lookup = stubDns("93.184.216.34", "127.0.0.1");

    await expect(guardedGet(`http://rebind.test:${port}/ok`)).rejects.toBeInstanceOf(
      BlockedUrlError,
    );

    expect(lookup).toHaveBeenCalled();
    expect(hits).toEqual([]);
  });

  it("uses the same lookup for https", async () => {
    // The server speaks plain http, so the handshake fails — after the
    // lookup has been consulted, which is the part that matters.
    const lookup = vi.fn(toLocal);

    const error = await failure(guardedGet(`https://public.test:${port}/ok`, { lookup }));

    expect(error.reason).toBe("network");
    expect(lookup).toHaveBeenCalled();
    expect(lookup.mock.calls[0]?.[0]).toBe("public.test");
  });
});
