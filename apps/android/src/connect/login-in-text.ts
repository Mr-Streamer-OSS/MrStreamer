import { regionForCode } from "@mrstreamer/core/catalogue/regions";
import { playlistSecrets } from "../guide/secrets.ts";
import type { Authority } from "../platform/credentials.ts";

// Whether text about to be kept outside the Keystore could give a source's login away. In doubt it
// does: the text then isn't kept, and the app does without.
//
// A secret is found in any capitals, whatever stands beside it, and as percent or form encoding
// ("+" a space) spells it, up to `LAYERS` times over. One of six bytes or more is found in Base64
// too, in either alphabet and anywhere in what was encoded. It isn't found in another spelling:
// percent encoded within Base64, hexadecimal, HTML entities, full-width letters, backwards, or with
// something between its characters.
//
// The host isn't looked for, as sources.json and the screens name each source by it.

/**
 * What the path of a playlist link may say in the open, beside a country's code as in
 * `/countries/be.m3u`: words any host uses for a playlist and its files. Every other part of it is
 * a secret, as hosts put tokens and names in paths too. A word missing here only costs the saved
 * list of a playlist whose channels hold it, so add one only when it can't be anybody's name or
 * password: not `news`, `free` or `public`.
 */
const PATHS: ReadonlySet<string> = new Set([
  ...["api", "categories", "channels", "countries", "get", "index", "iptv", "languages", "list"],
  ...["live", "playlist", "regions", "stream", "streams", "tv"],
  ...["hls", "m3u", "m3u8", "php", "ts"],
]);

/**
 * The names a query may have in the open, each with the values that may stand there too. Any other
 * value is a secret, whatever word it is, as "?u=live&p=iptv" is a login, and so is any other name:
 * "?tok7f3k", "?tok7f3k=" and "?dG9rN2Yzaw==" are tokens.
 */
const SETTINGS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ["type", ["m3u", "m3u8", "m3u_plus"]],
  ["output", ["hls", "m3u8", "mpegts", "ts"]],
  ["format", ["hls", "m3u8", "mpegts", "ts"]],
  ["hd", ["0", "1"]],
  ...["username", "user", "u", "password", "pass", "p", "token", "key"].map(
    (name): [string, readonly string[]] => [name, []],
  ),
]);

/** How many layers of encoding are looked through. */
const LAYERS = 4;

/** Shorter names and link parts count only as a word of their own: "tv1" isn't in "RTV10". */
const WORD = 4;

export interface Secrets {
  /** Found anywhere in a text. */
  readonly anywhere: readonly string[];
  /** Found with no letter or digit on either side. */
  readonly words: readonly string[];
}

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });

const unescaped = (text: string) =>
  text.replace(/(?:%[\da-f]{2})+/gi, (run) =>
    utf8.decode(Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16))),
  );

/** `text` with its capitals and the ways to write an accent put aside. */
const plain = (text: string) => text.normalize().toLowerCase();

/** `text` as it is and as its encodings spell it; null when they go on. */
function readings(text: string): ReadonlySet<string> | null {
  const all = new Set([text]);
  let last: ReadonlySet<string> = all;

  for (let layer = 0; last.size > 0; layer++) {
    if (layer > LAYERS) return null;
    const next = new Set<string>();

    // Only text with an escape or a "+" reads otherwise decoded.
    for (const form of last)
      if (/[%+]/.test(form))
        for (const read of [unescaped(form), unescaped(form.replaceAll("+", " "))])
          if (!all.has(read)) next.add(read);

    for (const form of next) all.add(form);
    last = next;
  }

  return all;
}

/** What a link says of its viewer, beside the login `playlistSecrets` names. */
function linkSecrets(link: string): readonly string[] {
  const { pathname, search, hash } = new URL(link);

  const secretsIn = (part: string, open: (word: string) => boolean = () => false) => {
    const forms = [...(readings(part) ?? [part])];

    const words = forms
      .flatMap((form) => form.split(/[^\p{L}\p{N}_-]+/u))
      .filter((word) => word && !open(word));

    // Whole too, with and without a file's ending: Base64 shows no shorter words by themselves.
    return words.length
      ? [...forms, ...forms.map((form) => form.replace(/\.[^.]*$/, "")), ...words]
      : [];
  };

  return [
    ...pathname
      .split("/")
      .flatMap((part) =>
        secretsIn(part, (word) => PATHS.has(plain(word)) || regionForCode(word) !== null),
      ),
    ...search
      .slice(1)
      .split("&")
      .flatMap((part) => {
        const [name = ""] = part.split("=");
        const value = part.slice(name.length + 1);
        const open = SETTINGS.get(plain(name));

        if (!open) return [part, name, value].flatMap((each) => secretsIn(each));

        return open.includes(plain(value)) ? [] : secretsIn(value);
      }),
    ...secretsIn(hash.slice(1)),
  ];
}

/** What Base64 makes of `secret`, wherever it stood in what was encoded, in both its alphabets. */
function inBase64(secret: string): readonly string[] {
  const bytes = new TextEncoder().encode(secret);

  return [0, 1, 2].flatMap((before) => {
    const text = btoa(String.fromCharCode(...new Uint8Array(before), ...bytes));

    // The characters at either end hold bits of what stands beside it too.
    const own = text.slice(
      Math.ceil((before * 8) / 6),
      Math.floor(((before + bytes.length) * 8) / 6),
    );

    return own.length < 7 ? [] : [own, own.replaceAll("+", "-").replaceAll("/", "_")];
  });
}

/** What of `authority` no text kept may hold. */
export function secretsOf(authority: Authority): Secrets {
  const [name = "", ...passwords] =
    authority.kind === "xtream"
      ? [authority.username, authority.password]
      : playlistSecrets(authority.link);

  const parts = authority.kind === "xtream" ? [] : linkSecrets(authority.link);
  const unsure = [name, ...parts].filter(Boolean);

  const spelled = (texts: readonly string[]) => [
    // As JSON writes them too, with its own escapes.
    ...new Set(
      texts
        .flatMap((text) => [text, JSON.stringify(text).slice(1, -1), ...inBase64(text)])
        .map(plain),
    ),
  ];

  return {
    anywhere: spelled([
      ...passwords.filter(Boolean),
      ...unsure.filter((text) => text.length >= WORD),
    ]),
    words: spelled(unsure.filter((text) => text.length < WORD)),
  };
}

/** Whether `text` has `word` with no letter or digit on either side. */
function standsAlone(text: string, word: string): boolean {
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    const beside = [text[at - 1], text[at + word.length]];

    if (!beside.some((next) => next !== undefined && /[\p{L}\p{N}]/u.test(next))) return true;
  }

  return false;
}

/** An address with a login of its own, whoever's: "http://name:password@tv.example/1.ts". */
const USER_INFO = /\/\/[^\s"/]*@/;

/** Whether `text` may hold one of `secrets`, or an address with a login. */
export function holdsSecret(text: string, { anywhere, words }: Secrets): boolean {
  const forms = readings(text);

  return (
    !forms ||
    [...forms]
      .map(plain)
      .some(
        (form) =>
          USER_INFO.test(form) ||
          anywhere.some((secret) => form.includes(secret)) ||
          words.some((word) => standsAlone(form, word)),
      )
  );
}
