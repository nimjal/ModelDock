/**
 * Fetching a file a message links to, through the guard.
 *
 * When a message carries an image by URL and the model cannot take a URL, the
 * AI SDK downloads it here, on this machine, before the call. The URL is
 * whatever the message said — and a message can come from a gateway client, or
 * from a paired device by sync — so left to the SDK's own `fetch` it is a way
 * to make this process request `http://127.0.0.1:8765/…` or a router's admin
 * page. Every model call passes this instead, so the download goes through
 * `guardedGet` like any other request made on someone else's say-so.
 *
 * A URL the model *does* accept is passed on untouched: the provider fetches
 * it from its side, and nothing here ever connects.
 */

import type { Experimental_DownloadFunction } from "ai";

import { guardedGet } from "./guard.js";

/** Room for a photograph or a scanned page; not for a disk image. */
const MAX_BYTES = 20 * 1024 * 1024;

export const guardedDownload: Experimental_DownloadFunction = (requests) =>
  Promise.all(
    requests.map(async ({ url, isUrlSupportedByModel, abortSignal }) => {
      if (isUrlSupportedByModel) return null;

      const response = await guardedGet(url, { maxBytes: MAX_BYTES, signal: abortSignal });
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`${url.host} answered ${response.status} for a linked file.`);
      }

      return {
        data: new Uint8Array(response.body),
        mediaType: response.contentType || undefined,
      };
    }),
  );
