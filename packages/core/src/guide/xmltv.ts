// Reads the channels and programmes of an XMLTV document as it arrives, without holding the whole
// document.
//
// Providers generate XMLTV with many tools, so the reader takes what they send: attributes in any
// order and either quote style, CDATA, character references, several titles (the first counts)
// and times with or without an offset. A programme it can't read is skipped, never the document.
//
// It also says whether the document is one: `<tv>` as its one outermost element, opened and
// closed again. For that it tells markup from text as XML does. What a comment or a CDATA section
// holds is text, also where it reads `</tv>` or `</programme>`, and `</tvirus>` ends another
// element.
//
// It reads the text and nothing else. A DOCTYPE is passed over and the only references it knows
// are the five XML defines and numbered characters, so a document can't make it fetch or read
// anything.
import { defined } from "../defined.ts";
import type { ProgrammeMetadata } from "@mrstreamer/contracts/guide";
import { AppFailure } from "@mrstreamer/contracts/errors";

/** A programme as the document lists it. */
export interface XmltvProgramme {
  /** The guide channel id, which catalogues refer to as the channel's guide id. */
  readonly channel: string;
  /** Epoch milliseconds. */
  readonly start: number;
  /** Epoch milliseconds, or null when the document leaves it out. */
  readonly stop: number | null;
  readonly title: string;
  readonly description: string | null;
  readonly metadata?: ProgrammeMetadata;
}

/** A channel as the document lists it. */
export interface XmltvChannel {
  /** The id its programmes name it by. */
  readonly id: string;
  /** Its first display name, or null when it has none. */
  readonly name: string | null;
}

/**
 * How a document stood once all of it was read: `whole`, from `<tv>` to `</tv>` with nothing
 * else around them; `incomplete`, when a `<tv>` it opened never closed; or `not-xmltv`, when it
 * never opened one, or has an element outside it.
 */
export type XmltvEnding = "whole" | "incomplete" | "not-xmltv";

const PROGRAMME = { open: Buffer.from("<programme"), close: Buffer.from("</programme>") };
const CHANNEL = { open: Buffer.from("<channel"), close: Buffer.from("</channel>") };

/** What holds text that is no markup, whatever it reads as: a comment and a CDATA section. */
const QUOTED = [
  { open: Buffer.from("<!--"), close: Buffer.from("-->") },
  { open: Buffer.from("<![CDATA["), close: Buffer.from("]]>") },
];

const ROOT = Buffer.from("<tv");
const ROOT_END = Buffer.from("</tv");

/** How a comment, a CDATA section and a DOCTYPE all begin. */
const DECLARATION = Buffer.from("<!");
const LT = 0x3c;
const GT = 0x3e;
const SLASH = 0x2f;
const BANG = 0x21;
const QUESTION = 0x3f;

/**
 * Feeds an XMLTV document through in chunks of any size. Each `push` hands `found` the channels
 * and programmes that chunk completed; one split across chunks comes with the chunk that ends
 * it. `end` says, after the last chunk, how the document stood.
 *
 * It searches the bytes and decodes one element at a time, so the strings it hands on hold only
 * their element's text, not the chunk they arrived in. An element longer than `maxElementBytes`
 * fails the document with `too-large`: nothing of it is read past that.
 */
export function xmltvReader(
  found: {
    programme(entry: XmltvProgramme): void;
    channel(entry: XmltvChannel): void;
  },
  maxElementBytes: number,
): {
  push(chunk: Uint8Array): void;
  end(): XmltvEnding;
} {
  let buffer: Buffer = Buffer.alloc(0);
  /** How many `<tv>` are open, and whether one ever was. */
  let depth = 0;
  let opened = false;
  /** Whether an element stood outside the document's `<tv>`: before it, after it, or without it. */
  let outside = false;
  /** What ends the comment or CDATA section being passed over, while one is. */
  let passing: Buffer | null = null;

  const elements = [
    {
      ...PROGRAMME,
      read(attributes: string, body: string | null) {
        const entry = body === null ? null : programmeOf(attributes, body);

        if (entry) found.programme(entry);
      },
    },
    {
      ...CHANNEL,
      read(attributes: string, body: string | null) {
        const entry = channelOf(attributes, body);

        if (entry) found.channel(entry);
      },
    },
  ];

  /** Whether the bytes at `at` are `tag`; null while too few of them have arrived to tell. */
  const startsWith = (at: number, tag: Buffer): boolean | null => {
    const tagLen = tag.length;
    const avail = buffer.length - at;
    const have = tagLen < avail ? tagLen : avail;

    for (let i = 0; i < have; i++) {
      if (buffer[at + i] !== tag[i]) return false;
    }

    return have === tagLen ? true : null;
  };

  /**
   * Whether an element named by `open` starts at `at`: its name ends there, so `<programmes>` is
   * not a `<programme>`. Null while its next byte hasn't arrived.
   */
  const opens = (at: number, open: Buffer): boolean | null => {
    const named = startsWith(at, open);

    if (named !== true) return named;
    const next = buffer[at + open.length];

    if (next === undefined) return null;

    return next === GT || next === SLASH || next <= 0x20;
  };

  /**
   * Where the `</tv>` at `at` ends, with nothing but space before its `>`; false when anything
   * else stands there, as `</tvirus>` does. Null while the rest of it hasn't arrived.
   */
  const rootEnd = (at: number): number | false | null => {
    const named = startsWith(at, ROOT_END);

    if (named !== true) return named;
    let end = at + ROOT_END.length;

    while ((buffer[end] ?? GT) <= 0x20) end++;
    const last = buffer[end];

    if (last === undefined) return null;

    return last === GT && end + 1;
  };

  /** Position of the next `<!` in `buffer` at or after the current scan cursor, or -1 if none. */
  let nextDecl = -1;

  /**
   * Where `close` ends the element whose text begins at `from`: at its first that isn't text in a
   * comment or a CDATA section. -1 while it hasn't arrived.
   */
  const closeOf = (from: number, close: Buffer): number => {
    for (;;) {
      const closeAt = buffer.indexOf(close, from);

      if (closeAt === -1) return -1;

      if (nextDecl !== -1 && nextDecl < from) nextDecl = buffer.indexOf(DECLARATION, from);

      if (nextDecl === -1 || nextDecl >= closeAt) return closeAt;
      const at = nextDecl;
      const quoted = QUOTED.find(({ open }) => startsWith(at, open));

      if (!quoted) {
        from = at + DECLARATION.length;
        continue;
      }

      const end = buffer.indexOf(quoted.close, at + quoted.open.length);

      if (end === -1) return -1;
      from = end + quoted.close.length;
    }
  };

  /**
   * Reads the element that starts at `at`, and answers where the text after it begins; null
   * while it is still arriving.
   */
  const element = (at: number, { open, close, read }: (typeof elements)[number]): number | null => {
    const tagEnd = buffer.indexOf(GT, at);

    if (tagEnd === -1) return null;
    // An empty element, <programme/>, has nothing in it.
    const empty = buffer[tagEnd - 1] === SLASH;
    const closeAt = empty ? tagEnd : closeOf(tagEnd + 1, close);

    if (closeAt === -1) return null;
    const end = empty ? tagEnd + 1 : closeAt + close.length;

    if (end - at > maxElementBytes) throw tooLarge();
    read(
      decodeUtf8(buffer, at + open.length, empty ? tagEnd - 1 : tagEnd),
      empty ? null : decodeUtf8(buffer, tagEnd + 1, closeAt),
    );

    return end;
  };

  /**
   * Takes in what the `<` at `at` begins, and answers where to read on from; null while too
   * little of it has arrived to tell what it is.
   */
  const take = (at: number): number | null => {
    for (const kind of elements) {
      const here = opens(at, kind.open);

      if (here === null) return null;

      if (!here) continue;

      if (depth === 0) outside = true;

      return element(at, kind);
    }

    for (const { open, close } of QUOTED) {
      const here = startsWith(at, open);

      if (here === null) return null;

      if (!here) continue;
      passing = close;

      return at + open.length;
    }

    const begins = opens(at, ROOT);

    if (begins === null) return null;

    if (begins) {
      const tagEnd = buffer.indexOf(GT, at);

      if (tagEnd === -1) return null;

      // A document has one: a second, once the first closed, stands outside it.
      if (opened && depth === 0) outside = true;
      opened = true;

      // <tv/> is a document with nothing in it.
      if (buffer[tagEnd - 1] !== SLASH) depth++;

      return tagEnd + 1;
    }

    const ends = rootEnd(at);

    if (ends === null) return null;

    if (ends && depth > 0) {
      depth--;

      return ends;
    }

    // Any other tag. Outside `<tv>` only a declaration may stand, as <?xml ?> and <!DOCTYPE>.
    const next = buffer[at + 1];

    if (depth === 0 && next !== BANG && next !== QUESTION) outside = true;

    return at + 1;
  };

  return {
    push(chunk) {
      const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      buffer = buffer.length > 0 ? Buffer.concat([buffer, bytes]) : bytes;
      nextDecl = buffer.indexOf(DECLARATION, 0);
      let from = 0;

      for (;;) {
        if (passing) {
          const end = buffer.indexOf(passing, from);

          if (end === -1) {
            // Its end may have begun: that much stays for the next chunk.
            from = Math.max(from, buffer.length - passing.length + 1);
            break;
          }

          from = end + passing.length;
          passing = null;
        }

        const at = buffer.indexOf(LT, from);
        const next = at === -1 ? null : take(at);

        // The rest of it comes with a later chunk.
        if (next === null) {
          from = at === -1 ? buffer.length : at;
          break;
        }

        from = next;
      }

      buffer = buffer.subarray(from);

      // What waits for its end, an element or a tag, is no longer than an element may be.
      if (buffer.length > maxElementBytes) throw tooLarge();
    },
    end: () => (!opened || outside ? "not-xmltv" : depth > 0 ? "incomplete" : "whole"),
  };
}

function decodeUtf8(buffer: Buffer, start: number, end: number): string {
  // Match TextDecoder("utf-8") default BOM stripping at the start of a decoded slice.
  if (
    end - start >= 3 &&
    buffer[start] === 0xef &&
    buffer[start + 1] === 0xbb &&
    buffer[start + 2] === 0xbf
  ) {
    start += 3;
  }

  return buffer.toString("utf8", start, end);
}

function tooLarge(): AppFailure {
  return new AppFailure({ kind: "guide", failure: { kind: "too-large", limit: "element" } });
}

const ATTRIBUTE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function isWhitespace(c: number): boolean {
  if (c === 0x20 || (c >= 0x09 && c <= 0x0d)) return true;

  if (c < 0xa0) return false;

  return (
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

function isAttrNameChar(c: number): boolean {
  return (
    (c >= 0x61 && c <= 0x7a) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x30 && c <= 0x39) ||
    c === 0x5f || // _
    c === 0x2d || // -
    c === 0x3a || // :
    c === 0x2e // .
  );
}

function isTagNameChar(c: number): boolean {
  return (
    (c >= 0x61 && c <= 0x7a) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x30 && c <= 0x39) ||
    c === 0x5f || // _
    c === 0x2d // -
  );
}

/**
 * Scans `key="value"` / `key='value'` pairs without allocating a RegExp iterator.
 * Returns false if an unclosed quote forces a regex fallback.
 */
function scanAttributes(
  text: string,
  visit: (nameStart: number, nameEnd: number, valStart: number, valEnd: number) => boolean | void,
): boolean {
  const len = text.length;
  let i = 0;

  while (i < len) {
    while (i < len && !isAttrNameChar(text.charCodeAt(i))) i++;

    if (i >= len) break;
    const nameStart = i;

    while (i < len && isAttrNameChar(text.charCodeAt(i))) i++;
    const nameEnd = i;

    while (i < len && isWhitespace(text.charCodeAt(i))) i++;

    if (i >= len || text.charCodeAt(i) !== 0x3d) continue; // '='
    i++;

    while (i < len && isWhitespace(text.charCodeAt(i))) i++;

    if (i >= len) break;
    const quote = text.charCodeAt(i);

    if (quote !== 0x22 && quote !== 0x27) continue; // '"' or "'"
    const close = text.indexOf(quote === 0x22 ? '"' : "'", i + 1);

    if (close === -1) return false;

    if (visit(nameStart, nameEnd, i + 1, close) === false) return true;
    i = close + 1;
  }

  return true;
}

/** Decode only attributes the reader uses, without a temporary Map or RegExp iterator per element. */
function attributesOf(text: string) {
  const values: { channel?: string; start?: string; stop?: string; id?: string } = {};

  const ok = scanAttributes(text, (nameStart, nameEnd, valStart, valEnd) => {
    const nameLen = nameEnd - nameStart;

    if (nameLen === 7 && text.startsWith("channel", nameStart)) {
      values.channel = decode(text.slice(valStart, valEnd));
    } else if (nameLen === 5 && text.startsWith("start", nameStart)) {
      values.start = decode(text.slice(valStart, valEnd));
    } else if (nameLen === 4 && text.startsWith("stop", nameStart)) {
      values.stop = decode(text.slice(valStart, valEnd));
    } else if (nameLen === 2 && text.startsWith("id", nameStart)) {
      values.id = decode(text.slice(valStart, valEnd));
    }
  });

  if (ok) return values;

  const fallback: { channel?: string; start?: string; stop?: string; id?: string } = {};

  for (const match of text.matchAll(ATTRIBUTE)) {
    const name = match[1];

    if (name === "channel" || name === "start" || name === "stop" || name === "id")
      fallback[name] = decode(match[2] ?? match[3] ?? "");
  }

  return fallback;
}

/** First element's inner text matching `/<tag(?:\s[^>]*)?>([\s\S]*?)<\/tag>/`. */
function elementContent(body: string, openTag: string, closeTag: string): string | undefined {
  let pos = 0;

  for (;;) {
    const start = body.indexOf(openTag, pos);

    if (start === -1) return undefined;
    const after = start + openTag.length;

    if (after >= body.length) return undefined;
    const next = body.charCodeAt(after);

    if (next === 0x3e) {
      const close = body.indexOf(closeTag, after + 1);

      return close === -1 ? undefined : body.slice(after + 1, close);
    }

    if (isWhitespace(next)) {
      const gt = body.indexOf(">", after + 1);

      if (gt === -1) return undefined;
      const close = body.indexOf(closeTag, gt + 1);

      return close === -1 ? undefined : body.slice(gt + 1, close);
    }

    pos = after;
  }
}

function programmeOf(attributes: string, body: string): XmltvProgramme | null {
  const values = attributesOf(attributes);
  const channel = values.channel?.trim();
  const start = time(values.start);
  const stop = time(values.stop);
  const title = text(elementContent(body, "<title", "</title>"));

  if (!channel || start === null || !title || (stop !== null && stop <= start)) return null;

  const metadata = metadataOf(body);

  return {
    channel,
    start,
    stop,
    title,
    description: text(elementContent(body, "<desc", "</desc>")),
    ...defined({ metadata }),
  };
}

function channelOf(attributes: string, body: string | null): XmltvChannel | null {
  const id = attributesOf(attributes).id?.trim();

  if (!id) return null;

  return {
    id,
    name: body === null ? null : text(elementContent(body, "<display-name", "</display-name>")),
  };
}

const CDATA = /<!\[CDATA\[([\s\S]*?)\]\]>/g;

const UNCOLLAPSED_SPACE =
  / {2}|[\t\n\r\v\f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;

/** Collapses runs of whitespace and trims, skipping replacement when already single-spaced. */
function collapseWhitespace(raw: string): string | null {
  const trimmed = raw.trim();

  if (!trimmed) return null;

  return UNCOLLAPSED_SPACE.test(trimmed) ? trimmed.replace(/\s+/g, " ") : trimmed;
}

/** Element text: CDATA as written, everything else with references decoded and tags dropped. */
function text(raw: string | undefined): string | null {
  if (raw === undefined) return null;

  // Most guides send plain text. Keep its whitespace rules without scanning for absent markup.
  if (!raw.includes("<") && !raw.includes("&")) return collapseWhitespace(raw);
  let result = "";
  let last = 0;

  for (const match of raw.matchAll(CDATA)) {
    result += decode(raw.slice(last, match.index).replace(/<[^>]*>/g, "")) + (match[1] ?? "");
    last = match.index + match[0].length;
  }

  result += decode(raw.slice(last).replace(/<[^>]*>/g, ""));

  return collapseWhitespace(result);
}

const REFERENCE = /&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi;

const NAMED: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function replaceReference(whole: string, decimal?: string, hex?: string, name?: string): string {
  if (name) return NAMED[name.toLowerCase()] ?? whole;
  const code = decimal ? Number(decimal) : Number.parseInt(hex ?? "", 16);

  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
}

function decode(value: string): string {
  return value.includes("&") ? value.replace(REFERENCE, replaceReference) : value;
}

/**
 * "20260930083000 +0200", with the seconds and the offset optional. The offset says how far the
 * written time is ahead of UTC, so each time stands on its own: a guide that changes from +0200
 * to +0100 as summer time ends reads right on both sides. No offset means UTC.
 */
const dayEpochs = new Map<number, number>();

function dayEpoch(y: number, mo: number, d: number): number {
  const key = (y << 9) | (mo << 5) | d;
  let epoch = dayEpochs.get(key);

  if (epoch === undefined) {
    if (dayEpochs.size >= 512) dayEpochs.clear();
    epoch = Date.UTC(y, mo - 1, d);
    dayEpochs.set(key, epoch);
  }

  return epoch;
}

function digit(text: string, at: number): number {
  const d = text.charCodeAt(at) - 0x30;

  return d >= 0 && d <= 9 ? d : -1;
}

function twoDigits(text: string, at: number): number {
  const a = digit(text, at);
  const b = digit(text, at + 1);

  return a >= 0 && b >= 0 ? a * 10 + b : -1;
}

function time(value: string | undefined): number | null {
  if (!value) return null;
  const len = value.length;
  let i = 0;

  while (i < len && isWhitespace(value.charCodeAt(i))) i++;

  if (i + 12 > len) return null;
  const yHi = twoDigits(value, i);
  const yLo = twoDigits(value, i + 2);
  const mo = twoDigits(value, i + 4);
  const d = twoDigits(value, i + 6);
  const h = twoDigits(value, i + 8);
  const mi = twoDigits(value, i + 10);

  if (
    yHi < 0 ||
    yLo < 0 ||
    mo < 1 ||
    mo > 12 ||
    d < 1 ||
    d > 31 ||
    h < 0 ||
    h > 23 ||
    mi < 0 ||
    mi > 59
  )
    return null;
  i += 12;

  let s = 0;

  if (i + 2 <= len) {
    const sec = twoDigits(value, i);

    if (sec >= 0) {
      if (sec > 60) return null;
      s = sec;
      i += 2;
    }
  }

  while (i < len && isWhitespace(value.charCodeAt(i))) i++;

  let offset = 0;

  if (i < len) {
    const sign = value.charCodeAt(i);

    if (sign === 0x2b || sign === 0x2d) {
      const oh = i + 3 <= len ? twoDigits(value, i + 1) : -1;

      if (oh >= 0) {
        const next = i + 3;
        const colon = next < len && value.charCodeAt(next) === 0x3a ? 1 : 0;
        const om = next + colon + 2 <= len ? twoDigits(value, next + colon) : -1;

        if (om >= 0) {
          offset = (sign === 0x2d ? -1 : 1) * (oh * 60 + om);
        }
      }
    }
  }

  return dayEpoch(yHi * 100 + yLo, mo, d) + (h * 3600 + mi * 60 + s) * 1000 - offset * 60_000;
}

/** Reads a single named attribute from `attrs` (first match, matching `.find()` on `matchAll`). */
function firstAttribute(attrs: string, wanted: string): string | undefined {
  let found: string | undefined;

  const ok = scanAttributes(attrs, (nameStart, nameEnd, valStart, valEnd) => {
    if (nameEnd - nameStart === wanted.length && attrs.startsWith(wanted, nameStart)) {
      found = attrs.slice(valStart, valEnd);

      return false;
    }
  });

  if (ok) return found;
  const match = [...attrs.matchAll(ATTRIBUTE)].find((m) => m[1] === wanted);

  return match ? (match[2] ?? match[3] ?? "") : undefined;
}

interface MetadataChild {
  readonly name: "sub-title" | "premiere" | "episode-num" | "previously-shown";
  readonly attrs: string;
  readonly value: string;
}

function metadataTagName(body: string, start: number, end: number): MetadataChild["name"] | null {
  const len = end - start;

  if (len === 9 && body.startsWith("sub-title", start)) return "sub-title";

  if (len === 8 && body.startsWith("premiere", start)) return "premiere";

  if (len === 11 && body.startsWith("episode-num", start)) return "episode-num";

  if (len === 16 && body.startsWith("previously-shown", start)) return "previously-shown";

  return null;
}

/** Direct metadata children only: comments, processing instructions and CDATA never supply markup. */
function metadataChildren(body: string): MetadataChild[] {
  const children: MetadataChild[] = [];
  const len = body.length;
  let pos = 0;
  let depth = 0;
  let child: { name: MetadataChild["name"] | null; attrs: string; from: number } | undefined;

  while (pos < len) {
    const lt = body.indexOf("<", pos);

    if (lt === -1) break;
    const c1 = body.charCodeAt(lt + 1);

    if (c1 === 0x3f) {
      // Processing instruction: <? ... ?>
      const end = body.indexOf("?>", lt + 2);

      if (end === -1) {
        pos = lt + 1;
        continue;
      }

      pos = end + 2;
      continue;
    }

    if (c1 === 0x21) {
      // Comment <!-- ... --> or CDATA <![CDATA[ ... ]]>
      if (body.startsWith("<!--", lt)) {
        const end = body.indexOf("-->", lt + 4);

        if (end === -1) {
          pos = lt + 1;
          continue;
        }

        pos = end + 3;
        continue;
      }

      if (body.startsWith("<![CDATA[", lt)) {
        const end = body.indexOf("]]>", lt + 9);

        if (end === -1) {
          pos = lt + 1;
          continue;
        }

        pos = end + 3;
        continue;
      }

      pos = lt + 1;
      continue;
    }

    const closing = c1 === 0x2f; // '/'
    const nameStart = closing ? lt + 2 : lt + 1;

    if (nameStart >= len || !isTagNameChar(body.charCodeAt(nameStart))) {
      pos = lt + 1;
      continue;
    }

    let nameEnd = nameStart + 1;

    while (nameEnd < len && isTagNameChar(body.charCodeAt(nameEnd))) nameEnd++;

    // Scan tag attributes up to closing '>', skipping quoted strings identically to (?:"[^"]*"|'[^']*'|[^'">])*
    let tagEnd = nameEnd;

    while (tagEnd < len) {
      const ch = body.charCodeAt(tagEnd);

      if (ch === 0x3e) break; // '>'

      if (ch === 0x22 || ch === 0x27) {
        const closeQuote = body.indexOf(ch === 0x22 ? '"' : "'", tagEnd + 1);

        if (closeQuote === -1) {
          tagEnd = -1;
          break;
        }

        tagEnd = closeQuote + 1;
      } else {
        tagEnd++;
      }
    }

    if (tagEnd === -1 || tagEnd >= len) {
      pos = lt + 1;
      continue;
    }

    const empty = !closing && tagEnd > nameEnd && body.charCodeAt(tagEnd - 1) === 0x2f;

    if (closing) {
      depth--;

      if (depth === 0 && child) {
        if (child.name !== null) {
          children.push({
            name: child.name,
            attrs: child.attrs,
            value: body.slice(child.from, lt),
          });
        }

        child = undefined;
      }
    } else if (depth === 0 && empty) {
      const wanted = metadataTagName(body, nameStart, nameEnd);

      if (wanted !== null) {
        children.push({
          name: wanted,
          attrs: body.slice(nameEnd, tagEnd),
          value: "",
        });
      }
    } else {
      if (depth === 0) {
        const wanted = metadataTagName(body, nameStart, nameEnd);
        child = {
          name: wanted,
          attrs: wanted !== null ? body.slice(nameEnd, tagEnd) : "",
          from: tagEnd + 1,
        };
      }

      if (!empty) depth++;
    }

    pos = tagEnd + 1;
  }

  return children;
}

const EPISODE_TUPLE =
  /^(\d+)(?:\s*\/\s*(\d+))?\s*\.\s*(\d+)(?:\s*\/\s*(\d+))?\s*\.\s*(?:(\d+)(?:\s*\/\s*(\d+))?)?$/;

/** Optional fields never make an otherwise readable programme fail. */
function metadataOf(body: string): ProgrammeMetadata | undefined {
  if (
    !body.includes("<sub-title") &&
    !body.includes("<premiere") &&
    !body.includes("<episode-num") &&
    !body.includes("<previously-shown")
  ) {
    return undefined;
  }

  const children = metadataChildren(body);

  if (children.length === 0) return undefined;

  let subtitle: string | undefined;
  let premiere: string | undefined;
  let sawSubtitle = false;
  let sawPremiere = false;
  let repeatTag: MetadataChild | undefined;
  const episodes: { system: string; value: string }[] = [];
  let episode: ProgrammeMetadata["episode"];
  let invalid = false;

  for (const child of children) {
    if (child.name === "sub-title") {
      if (!sawSubtitle) {
        sawSubtitle = true;
        const value = text(child.value) ?? "";

        if (value.length <= 512) subtitle = value;
      }
    } else if (child.name === "premiere") {
      if (!sawPremiere) {
        sawPremiere = true;
        const value = text(child.value) ?? "";

        if (value.length <= 512) premiere = value;
      }
    } else if (child.name === "previously-shown") {
      repeatTag ??= child;
    } else if (child.name === "episode-num") {
      const rawSystem = firstAttribute(child.attrs, "system");
      const scheme = decode(rawSystem ?? "onscreen").trim();
      const value = text(child.value);

      if (!scheme || scheme.length > 64 || !value || value.length > 256) {
        if (scheme === "xmltv_ns") invalid = true;
        continue;
      }

      if (episodes.length < 8) episodes.push({ system: scheme, value });

      if (scheme !== "xmltv_ns") continue;

      // Whitespace around separators is permitted; whitespace inside a number is not.
      const tuple = EPISODE_TUPLE.exec(value.trim());

      if (!tuple) {
        invalid = true;
        continue;
      }

      const season = Number(tuple[1]);
      const epNum = Number(tuple[3]);
      const part = tuple[5] === undefined ? undefined : Number(tuple[5]);

      const seasonDenom = tuple[2] === undefined ? undefined : Number(tuple[2]);
      const epDenom = tuple[4] === undefined ? undefined : Number(tuple[4]);
      const partDenom = tuple[6] === undefined ? undefined : Number(tuple[6]);

      if (
        !Number.isSafeInteger(season) ||
        (seasonDenom !== undefined &&
          (!Number.isSafeInteger(seasonDenom) || season >= seasonDenom)) ||
        !Number.isSafeInteger(epNum) ||
        (epDenom !== undefined && (!Number.isSafeInteger(epDenom) || epNum >= epDenom)) ||
        (part !== undefined &&
          (!Number.isSafeInteger(part) ||
            (partDenom !== undefined && (!Number.isSafeInteger(partDenom) || part >= partDenom))))
      ) {
        invalid = true;
        continue;
      }

      const parsed = { season, episode: epNum, ...defined({ part }) };

      if (
        episode &&
        (episode.season !== parsed.season ||
          episode.episode !== parsed.episode ||
          episode.part !== parsed.part)
      ) {
        invalid = true;
      }

      episode = parsed;
    }
  }

  let repeat: { start?: string; channel?: string } | undefined;

  if (repeatTag) {
    repeat = {};
    const attrs = repeatTag.attrs;

    if (attrs.includes("=")) {
      for (const m of attrs.matchAll(ATTRIBUTE)) {
        const value = decode(m[2] ?? m[3] ?? "");

        if (m[1] === "start" && value.length <= 64) repeat.start = value;

        if (m[1] === "channel" && value.length <= 256) repeat.channel = value;
      }
    }
  }

  const result = defined({
    subtitle,
    premiere,
    episodes: episodes.length ? episodes : undefined,
    episode: invalid ? undefined : episode,
    repeat,
  });

  return Object.keys(result).length ? result : undefined;
}
