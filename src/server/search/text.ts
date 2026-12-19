/**
 * Turning a web page into text a model can read.
 *
 * A fetched page is mostly markup, scripts and styling; what the model wants
 * is the prose. A real HTML parser would be a dependency that has to be kept
 * patched against the open internet, and nothing here needs a tree — only the
 * title and the visible text, in order.
 *
 * The input is hostile by assumption, so two properties matter more than
 * fidelity:
 *
 *   - It never throws. Malformed markup produces worse text, not an error.
 *   - It is linear. The page is walked once with `indexOf`, and a search that
 *     fails ends the walk rather than being repeated from the next character —
 *     which is where a lazy regex goes quadratic on fifty thousand unclosed
 *     `<script` openings. Every regex below is anchored (`y`), bounded, or a
 *     single character class.
 *
 * `<head>` is not dropped as a block, deliberately: its closing tag is optional
 * in HTML, so "skip to </head>" loses the whole page when it is absent. The
 * only things in a head that carry text are the title, scripts and styles, and
 * each of those is handled by name.
 */

/** Elements whose contents are never shown as text. */
const HIDDEN = ["script", "style", "noscript", "template", "svg", "title", "textarea"] as const;

/** One closing-tag finder per hidden element, made once. */
const CLOSERS = new Map<string, RegExp>(
  HIDDEN.map((name) => [name, new RegExp(`</${name}(?![a-z0-9])`, "gi")]),
);

/** Elements that start or end a line. */
const BLOCK = new Set(
  (
    "address article aside blockquote body br dd details dialog div dl dt fieldset figcaption " +
    "figure footer form h1 h2 h3 h4 h5 h6 header hr html li main nav ol option p pre section " +
    "summary table tbody tfoot thead tr ul"
  ).split(" "),
);

/** Table cells sit side by side, so they are separated without breaking the row. */
const CELL = new Set(["td", "th"]);

const TAG_NAME = /<\/?([a-z][a-z0-9]*)/iy;

// A small set on purpose: these cover nearly everything real pages use, and an
// entity that is not here is left as written rather than guessed at.
const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  bull: "•",
  middot: "·",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  euro: "€",
  pound: "£",
  times: "×",
};

// Every quantifier is bounded, so a long run of `&#` or digits cannot be
// rescanned.
const ENTITY = /&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,9});/gi;

function codePoint(value: number): string {
  // `String.fromCodePoint` throws on anything outside Unicode, and a lone
  // surrogate or a NUL is not text either.
  if (!(value > 0 && value <= 0x10ffff) || (value >= 0xd800 && value <= 0xdfff)) return "�";
  return String.fromCodePoint(value);
}

/** Named and numeric character references, decoded; anything unknown is left alone. */
export function decodeEntities(text: string): string {
  return text.replace(ENTITY, (whole, body: string) => {
    if (body[0] !== "#") return NAMED[body] ?? NAMED[body.toLowerCase()] ?? whole;
    const hex = body[1] === "x" || body[1] === "X";
    return codePoint(Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10));
  });
}

/** Runs of blank space reduced to single spaces and at most one empty line. */
function collapse(text: string): string {
  return text
    .replace(/[ \t\f\v\r ]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface PageText {
  /** The contents of the first `<title>`, if there is one. */
  title: string | null;
  text: string;
}

/** The title and the visible text of an HTML document or fragment. */
export function htmlToText(html: string): PageText {
  const out: string[] = [];
  let title: string | null = null;
  let at = 0;

  // Every `break` below means "the rest of the input is inside something that
  // never ends" — an unclosed comment, tag or script — and is dropped, which
  // is also what a browser shows for it.
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open === -1) {
      out.push(html.slice(at));
      break;
    }
    out.push(html.slice(at, open));

    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      if (end === -1) break;
      at = end + 3;
      continue;
    }

    TAG_NAME.lastIndex = open;
    const tag = TAG_NAME.exec(html);

    if (!tag) {
      const next = html[open + 1];
      // A doctype or a processing instruction; anything else is a "<" that
      // was simply written in the text.
      if (next === "!" || next === "?") {
        const end = html.indexOf(">", open);
        if (end === -1) break;
        at = end + 1;
      } else {
        out.push("<");
        at = open + 1;
      }
      continue;
    }

    const close = html.indexOf(">", TAG_NAME.lastIndex);
    if (close === -1) break;
    at = close + 1;

    const name = (tag[1] ?? "").toLowerCase();
    const opening = html[open + 1] !== "/";
    const closer = CLOSERS.get(name);

    // `<svg/>` is a complete element. Nothing else here can close itself: a
    // browser reads `<script src=x />` as an opening tag and so does this.
    const selfClosed = name === "svg" && html[close - 1] === "/";

    if (closer && opening && !selfClosed) {
      closer.lastIndex = at;
      const found = closer.exec(html);
      if (!found) break;

      if (name === "title" && title === null) {
        title = collapse(decodeEntities(html.slice(at, found.index))).replace(/\n+/g, " ") || null;
      }

      const end = html.indexOf(">", found.index);
      if (end === -1) break;
      at = end + 1;
      continue;
    }

    if (BLOCK.has(name)) out.push("\n");
    else if (CELL.has(name)) out.push(" ");
  }

  // Decoded after the tags are gone, so `&lt;b&gt;` arrives as the text it was
  // written to be and is not then mistaken for markup.
  return { title, text: collapse(decodeEntities(out.join(""))) };
}

/**
 * One line of plain text from a provider's title or snippet, cut to `max`.
 *
 * Search APIs return fragments with highlighting tags and entities in them,
 * and the fragment is as untrusted as a page — so it goes through the same
 * walk rather than a quick tag-stripping regex with the quadratic shape this
 * file exists to avoid.
 */
export function plainLine(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const line = htmlToText(value).text.replace(/\n+/g, " ");
  if (line.length <= max) return line;

  // Not through the middle of a surrogate pair.
  const last = line.charCodeAt(max - 1);
  return line.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max).trimEnd();
}
