/**
 * Which addresses `fetch_url` may be asked for.
 *
 * A chat has no approval step, and a page the model has read can carry
 * instructions. Left free to fetch anything, a model following such
 * instructions could put a memory or a file's contents into a query string and
 * request it — the fetch itself is the leak. So the tool only accepts an
 * address that already exists in the conversation: one the person typed, or one
 * a search returned. The model can choose among them and cannot compose one.
 *
 * The comparison is exact, after normalising. Matching on origin or prefix
 * would hand the hole straight back: `https://known.example/?q=<secret>` shares
 * both with a page that was legitimately listed.
 */

/** Trailing punctuation that belongs to the sentence around a link, not to it. */
const TRAILING = /[.,;:!?'"”’)\]}>]+$/;

const LINK = /https?:\/\/[^\s<>"'`]+/gi;

/**
 * One address in the form two spellings of it share, or null if it is not one.
 *
 * The fragment goes because it never reaches a server, so it cannot matter
 * which was written. Everything else `URL` already settles — host case, default
 * ports, dot segments.
 */
export function normalizeUrl(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  url.hash = "";
  return url.href;
}

/** Every http(s) address written in a piece of text. */
export function urlsIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(LINK)) {
    const url = normalizeUrl(match[0].replace(TRAILING, ""));
    if (url) found.push(url);
  }
  return found;
}

interface Part {
  type?: unknown;
  text?: unknown;
  output?: unknown;
}

/**
 * The addresses a thread already contains: links the person wrote, and results
 * earlier searches returned.
 *
 * Deliberately *not* links found inside a fetched page or in the assistant's
 * own prose. Both are text an injected instruction can write, and admitting
 * them would let a page nominate the next address to be fetched.
 */
export function knownUrls(history: readonly { role: string; parts: unknown }[]): Set<string> {
  const known = new Set<string>();

  for (const message of history) {
    if (!Array.isArray(message.parts)) continue;

    for (const part of message.parts as Part[]) {
      if (message.role === "user" && part.type === "text" && typeof part.text === "string") {
        for (const url of urlsIn(part.text)) known.add(url);
      }

      if (message.role === "assistant" && part.type === "tool-web_search") {
        const results = (part.output as { results?: unknown } | undefined)?.results;
        if (!Array.isArray(results)) continue;
        for (const result of results as { url?: unknown }[]) {
          const url = typeof result.url === "string" ? normalizeUrl(result.url) : null;
          if (url) known.add(url);
        }
      }
    }
  }

  return known;
}
