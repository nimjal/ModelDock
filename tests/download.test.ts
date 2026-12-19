/**
 * Linked files are fetched on this machine, so they are fetched carefully.
 *
 * The address comes from a message, and a message can come from a gateway
 * client or a paired device. These check the one function every model call is
 * given in place of the SDK's own download.
 */

import { describe, expect, it } from "vitest";

import { guardedDownload } from "../src/server/net/download.js";
import { BlockedUrlError } from "../src/server/net/guard.js";

const ask = (url: string, isUrlSupportedByModel = false) =>
  guardedDownload([{ url: new URL(url), isUrlSupportedByModel }]);

describe("downloading a linked file", () => {
  it("refuses this machine and its network, however the address is spelled", async () => {
    for (const url of [
      "http://127.0.0.1:8765/api/handoff",
      "http://localhost:8765/api/keys",
      "http://[::1]:8765/",
      "http://169.254.169.254/latest/meta-data/",
      "http://192.168.1.1/admin",
      "http://2130706433/",
    ]) {
      await expect(ask(url), url).rejects.toBeInstanceOf(BlockedUrlError);
    }
  });

  it("refuses anything that is not http or https", async () => {
    await expect(ask("file:///etc/passwd")).rejects.toBeInstanceOf(BlockedUrlError);
  });

  it("does not connect at all for a URL the model fetches itself", async () => {
    // Loopback, so a connection attempt would be refused loudly — and there is none.
    expect(await ask("http://127.0.0.1:8765/x.png", true)).toEqual([null]);
  });
});
