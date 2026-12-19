/**
 * The outbound-request guard.
 *
 * A model can ask for a URL to be fetched, and the URL is whatever the model —
 * or a web page it has just read — says it is. ModelDock's own API listens on
 * 127.0.0.1:8765 and trusts anything that can reach it, and the machine it
 * runs on usually sits on a home network next to a router, a NAS and a cloud
 * metadata address. So "fetch this URL" is, unguarded, "make a request to
 * anything this computer can see, as this computer". Every request made on a
 * model's behalf goes through `guardedGet()`; this module is the only thing
 * between a prompt injection and the loopback interface.
 *
 * Checking the URL is not enough, and the details below are each a hole that
 * a string check leaves open:
 *
 *   - A hostname is not an address. `evil.example` can resolve to 127.0.0.1,
 *     and can resolve to something public the first time it is asked and
 *     something private the second (DNS rebinding). So the check is made on
 *     the resolved addresses, inside the `lookup` the socket itself uses, and
 *     the socket connects to exactly the addresses that passed — there is no
 *     second resolution to race.
 *   - Node never calls `lookup` for an IP literal, so those are checked on the
 *     URL instead. `new URL()` has already rewritten `0x7f.1`, `2130706433`
 *     and `127.1` to `127.0.0.1` by then.
 *   - A public server can answer with a redirect to a private one, so
 *     redirects are followed by hand and every hop is checked from scratch.
 *   - Global `fetch` cannot pin the lookup, which is why this is written
 *     against `node:http` directly.
 */

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";

/** Thrown when a URL, or an address it resolves to, is not on the public internet. */
export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedUrlError";
  }
}

export type GetFailure =
  | "timeout"
  | "aborted"
  | "too_large"
  | "too_many_redirects"
  | "not_accepted"
  | "bad_encoding"
  | "network";

/** Thrown when an allowed request fails or is cut short; `reason` says which way. */
export class GuardedGetError extends Error {
  constructor(
    readonly reason: GetFailure,
    message: string,
  ) {
    super(message);
    this.name = "GuardedGetError";
  }
}

// Everything that is not a routable public address: this host, private and
// link-local networks, carrier NAT, documentation and benchmark ranges,
// multicast and reserved space. 255.255.255.255 falls inside 240.0.0.0/4.
const V4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

// `::/96` is `::`, `::1` and the deprecated "IPv4-compatible" form
// (`::127.0.0.1`), which some stacks still route to the embedded address.
// NAT64, 6to4 and Teredo are blocked whole rather than decoded: each one
// wraps an IPv4 address, so each is a way to spell 127.0.0.1 in IPv6.
const V6: ReadonlyArray<readonly [string, number]> = [
  ["::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["64:ff9b::", 96],
  // The local-use NAT64 prefix, which wraps an IPv4 address the same way.
  ["64:ff9b:1::", 48],
  // Discard-only: nothing public is ever there.
  ["100::", 64],
  ["2002::", 16],
  ["2001::", 32],
  ["2001:db8::", 32],
];

const blocked = new net.BlockList();
for (const [prefix, bits] of V4) blocked.addSubnet(prefix, bits, "ipv4");
for (const [prefix, bits] of V6) blocked.addSubnet(prefix, bits, "ipv6");

/**
 * Whether `ip` is an address on the public internet.
 *
 * IPv4-mapped IPv6 (`::ffff:127.0.0.1`) needs no rule of its own: `BlockList`
 * matches a mapped address against the IPv4 rules, and the tests pin that
 * behaviour so a Node release that changes it fails loudly.
 */
export function isPublicAddress(ip: string): boolean {
  const family = net.isIP(ip);

  // `BlockList.check` answers "not blocked" for a string that is not an
  // address at all, so anything unparseable has to be refused here.
  if (family === 0) return false;

  try {
    return !blocked.check(ip, family === 4 ? "ipv4" : "ipv6");
  } catch {
    return false;
  }
}

/**
 * Parse `input` and return it as a URL, or throw `BlockedUrlError`.
 *
 * This covers what can be decided from the text alone. A hostname that passes
 * here has still to pass `guardedLookup` once it is resolved. The messages
 * name the host at most: a full URL can carry a token in its query string,
 * and these messages are shown to the model and logged.
 */
export function assertPublicUrl(input: string | URL): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new BlockedUrlError("That is not a valid URL.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BlockedUrlError("Only http and https URLs can be fetched.");
  }

  // Credentials in a URL would be sent as an Authorization header to wherever
  // the model pointed them.
  if (url.username !== "" || url.password !== "") {
    throw new BlockedUrlError(
      `${url.hostname} was refused: URLs with credentials are not fetched.`,
    );
  }

  // `hostname` keeps the brackets around an IPv6 literal, and `net.isIP`
  // does not recognise it with them on. A trailing dot survives parsing too,
  // and `localhost.` is still localhost.
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");

  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new BlockedUrlError(`${url.hostname} is this computer, not a public address.`);
  }

  if (net.isIP(host) !== 0 && !isPublicAddress(host)) {
    throw new BlockedUrlError(`${url.hostname} is not a public address.`);
  }

  return url;
}

/**
 * A `lookup` for `http.request` that only ever yields public addresses.
 *
 * It always asks for every address and refuses the hostname if any one of
 * them is not public — a name that mixes public and private records is how
 * rebinding is done, and there is no honest reason for one. What it hands
 * back is the checked list itself, so the socket cannot connect to anything
 * that was not checked.
 *
 * Node asks in two shapes: with `all: true` (the default, for
 * `autoSelectFamily`) it wants an array; without, it wants one address and
 * its family. Both are answered from the same checked list.
 */
export const guardedLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(
    hostname,
    { family: options.family, hints: options.hints, all: true },
    (error, addresses) => {
      if (error) return callback(error, "", 0);

      const first = addresses[0];
      if (first === undefined || !addresses.every((entry) => isPublicAddress(entry.address))) {
        // The address is deliberately left out: telling the model what an
        // internal name resolves to is a small leak of its own.
        return callback(new BlockedUrlError(`${hostname} is not a public address.`), "", 0);
      }

      if (options.all) callback(null, addresses);
      else callback(null, first.address, first.family);
    },
  );
};

export interface GuardedGetOptions {
  /** Redirects followed before giving up. Default 5. */
  maxRedirects?: number;
  /** One deadline for the whole call: DNS, every hop, headers and body. Default 15000. */
  timeoutMs?: number;
  /** Cap on the body after decompression. Default 2 MB. */
  maxBytes?: number;
  signal?: AbortSignal;
  /** Called with the final response's Content-Type before any of the body is read. */
  accept?: (contentType: string) => boolean;
  /**
   * Replaces `guardedLookup`, and with it the whole address check. It exists
   * so tests can point a made-up hostname at a local server. It is a function,
   * so it cannot arrive in a model's JSON arguments — but a caller must build
   * these options itself and never spread tool input into them.
   */
  lookup?: net.LookupFunction;
}

export interface GuardedResponse {
  /** The URL that finally answered, after redirects. */
  url: string;
  status: number;
  contentType: string;
  body: Buffer;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Where a redirect leads, checked as strictly as the URL that led to it.
 *
 * Exported for the tests only: the https-to-http refusal cannot be exercised
 * end to end without a certificate.
 */
export function resolveRedirect(from: URL, location: string): URL {
  let next: URL;
  try {
    next = new URL(location, from);
  } catch {
    throw new BlockedUrlError(`${from.hostname} redirected to something that is not a URL.`);
  }

  next = assertPublicUrl(next);

  // A page fetched over TLS that bounces to plain http has handed the rest
  // of the exchange to anyone on the path.
  if (from.protocol === "https:" && next.protocol === "http:") {
    throw new BlockedUrlError(`${from.hostname} redirected from https to http.`);
  }

  return next;
}

function decoder(encoding: string, host: string): zlib.Gunzip | zlib.BrotliDecompress | undefined {
  switch (encoding.trim().toLowerCase()) {
    case "":
    case "identity":
      return undefined;
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    default:
      // Returning the raw bytes would hand the caller compressed data it
      // believes is text, and the size cap would have measured the wrong thing.
      throw new GuardedGetError("bad_encoding", `${host} used an unsupported content encoding.`);
  }
}

type Hop = { redirect: string } | { response: GuardedResponse };

/** One request, no redirects followed. Rejects with `stopped()` when `signal` fires. */
function request(
  url: URL,
  lookup: net.LookupFunction,
  signal: AbortSignal,
  stopped: () => Error,
  maxBytes: number,
  accept: ((contentType: string) => boolean) | undefined,
): Promise<Hop> {
  return new Promise((resolve, reject) => {
    // Checked before the request exists, so a call that is already cancelled
    // never starts a lookup or opens a socket.
    if (signal.aborted) return reject(stopped());

    // `agent: false` gives every request its own socket. A pooled socket is
    // one that was looked up for an earlier request, and reusing it would
    // skip the check. No cookies, credentials or proxy settings are sent or
    // read: this request carries nothing of the user's.
    const req = (url.protocol === "https:" ? https : http).request(url, {
      method: "GET",
      agent: false,
      lookup,
      headers: {
        "user-agent": "modeldock",
        accept: "*/*",
        "accept-encoding": "gzip, deflate, br",
      },
    });

    let unzip: ReturnType<typeof decoder>;

    // Every way out goes through here, so nothing is left running: the
    // socket is closed whether the body was wanted or not.
    const finish = (outcome: Hop | Error): void => {
      signal.removeEventListener("abort", onAbort);
      req.destroy();
      unzip?.destroy();
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };

    const onAbort = (): void => finish(stopped());
    const broken = (): void =>
      finish(new GuardedGetError("network", `The response from ${url.hostname} was cut short.`));

    req.on("error", (error) => {
      // A refusal from the lookup arrives here, through the socket.
      if (error instanceof BlockedUrlError) return finish(error);
      const code = (error as NodeJS.ErrnoException).code;
      finish(
        new GuardedGetError(
          "network",
          `Could not reach ${url.hostname}${code ? ` (${code})` : ""}.`,
        ),
      );
    });

    signal.addEventListener("abort", onAbort);

    req.on("response", (res) => {
      try {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (REDIRECTS.has(status) && location) return finish({ redirect: location });

        const contentType = res.headers["content-type"] ?? "";
        if (accept && !accept(contentType)) {
          return finish(
            new GuardedGetError(
              "not_accepted",
              `${url.hostname} returned ${contentType || "an unlabelled type"}, which is not wanted here.`,
            ),
          );
        }

        unzip = decoder(res.headers["content-encoding"] ?? "", url.hostname);
        const body = unzip ? res.pipe(unzip) : res;

        // The cap is counted on what comes out of the decompressor. Counted
        // on the wire, a few kilobytes of gzip could expand to fill memory.
        const chunks: Buffer[] = [];
        let size = 0;

        body.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            return finish(
              new GuardedGetError(
                "too_large",
                `The response from ${url.hostname} is larger than ${maxBytes} bytes.`,
              ),
            );
          }
          chunks.push(chunk);
        });
        body.on("end", () =>
          finish({ response: { url: url.href, status, contentType, body: Buffer.concat(chunks) } }),
        );

        // `pipe` does not forward errors, and a connection dropped mid-body
        // would otherwise leave the decompressor waiting until the deadline.
        body.on("error", broken);
        res.on("error", broken);
        res.on("close", () => {
          if (!res.complete) broken();
        });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });

    req.end();
  });
}

/**
 * GET a URL on the public internet, or throw.
 *
 * Throws `BlockedUrlError` when the URL, anything it resolves to, or anything
 * it redirects to is not public, and `GuardedGetError` when the request fails,
 * runs out of time or returns too much. A response with an error status is
 * not a failure: it is returned, and the caller reads `status`.
 */
export async function guardedGet(
  url: string | URL,
  options: GuardedGetOptions = {},
): Promise<GuardedResponse> {
  const { maxRedirects = 5, timeoutMs = 15_000, maxBytes = 2 * 1024 * 1024 } = options;
  const lookup = options.lookup ?? guardedLookup;

  // A wall-clock deadline rather than the socket's idle timeout: a server
  // that sends one byte a second never goes idle, and never finishes.
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any(options.signal ? [deadline, options.signal] : [deadline]);

  let current = assertPublicUrl(url);

  const stopped = (): Error =>
    deadline.aborted
      ? new GuardedGetError("timeout", `${current.hostname} took too long to respond.`)
      : new GuardedGetError("aborted", `The request to ${current.hostname} was cancelled.`);

  for (let followed = 0; ; followed++) {
    const hop = await request(current, lookup, signal, stopped, maxBytes, options.accept);
    if ("response" in hop) return hop.response;

    if (followed >= maxRedirects) {
      throw new GuardedGetError(
        "too_many_redirects",
        `${current.hostname} redirected more than ${maxRedirects} times.`,
      );
    }

    current = resolveRedirect(current, hop.redirect);
  }
}
