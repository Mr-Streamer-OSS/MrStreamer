import { regionForCode } from "@mrstreamer/core/catalogue/regions";
import { playlistSecrets } from "@mrstreamer/core/playlist/login";

// Whether text about to be kept outside the Keystore / Keychain could give a source's login away.
// In doubt it does: the text then isn't kept, and the app does without.
//
// A secret is found in any capitals, whatever stands beside it, and as percent or form encoding
// ("+" a space) spells it, up to `LAYERS` times over. One of six bytes or more is found in Base64
// too, with the capitals the login has, in either alphabet and anywhere in what was encoded. It
// isn't found in another spelling: percent encoded within Base64, hexadecimal, HTML entities,
// full-width letters, backwards, or with something between its characters.
//
// The host isn't looked for, as the saved sources and screens name each source by it.

/** What of a saved login `secretsOf` reads: an Xtream username and password, or a playlist link. */
export type LoginAuthority =
  | { readonly kind: "xtream"; readonly username: string; readonly password: string }
  | { readonly kind: "m3u"; readonly link: string };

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

/**
 * Names and link parts of fewer bytes count only as a word of their own: "tv1" isn't in "RTV10".
 * Bytes, as two characters of many a script say as much as six letters.
 */
const WORD = 4;

/** Fewer bytes than this aren't looked for in Base64, which shows too little of them for sure. */
const BASE64 = 6;

export interface Secrets {
  /** Found anywhere in a text. */
  readonly anywhere: readonly string[];
  /** Found with no letter or digit on either side. */
  readonly words: readonly string[];
}

/** Empty secrets for a source with no login, such as Demo. */
export const NO_SECRETS: Secrets = { anywhere: [], words: [] };

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });
const encoder = new TextEncoder();

const bytesOf = (text: string) => encoder.encode(text);

const unescaped = (text: string) =>
  text.replace(/(?:%[\da-f]{2})+/gi, (run) =>
    utf8.decode(Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16))),
  );

const NON_ASCII = /[^\t\n\r -~]/;

/** `text` with its capitals and the ways to write an accent put aside. */
const plain = (text: string) => (NON_ASCII.test(text) ? text.normalize() : text).toLowerCase();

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

  const formsOf = (part: string) =>
    // An end of Base64 and spaces say nothing.
    [...(readings(part) ?? [part])].filter((form) => /[^=\s]/.test(form));

  const secretsIn = (part: string) => {
    const forms = formsOf(part);

    return [
      // Whole, with and without a file's ending: Base64 shows no shorter words by themselves.
      ...forms.flatMap((form) => [form, form.replace(/\.[^.]*$/, "")]),
      // And what stands between punctuation but "_" and "-": ASCII's, as emoji may be a login, and
      // every script's.
      ...forms.flatMap((form) => [
        ...form.split(/[^\w\u0080-\uffff-]+/),
        ...form.split(/[^\p{L}\p{N}_-]+/u),
      ]),
    ];
  };

  const open = (word: string) => PATHS.has(plain(word)) || regionForCode(word) !== null;

  return [
    ...pathname
      .split("/")
      .flatMap((part) =>
        formsOf(part).some((form) => form.split(".").every(open))
          ? []
          : secretsIn(part).filter((word) => !open(word)),
      ),
    ...search
      .slice(1)
      .split("&")
      .flatMap((part) => {
        const [name = ""] = part.split("=");
        const value = part.slice(name.length + 1);
        const values = SETTINGS.get(plain(name));

        if (!values) return [part, name, value].flatMap(secretsIn);

        return values.includes(plain(value)) ? [] : secretsIn(value);
      }),
    ...secretsIn(hash.slice(1)),
  ];
}

/** What Base64 makes of `secret`, wherever it stood in what was encoded, in both its alphabets. */
function inBase64(secret: string): readonly string[] {
  const bytes = bytesOf(secret);

  if (bytes.length < BASE64) return [];

  return [0, 1, 2].flatMap((before) => {
    const text = btoa(String.fromCharCode(...new Uint8Array(before), ...bytes));

    // The characters at either end hold bits of what stands beside it too.
    const own = text.slice(
      Math.ceil((before * 8) / 6),
      Math.floor(((before + bytes.length) * 8) / 6),
    );

    return [own, own.replaceAll("+", "-").replaceAll("/", "_")];
  });
}

/** What of `authority` no text kept may hold. */
export function secretsOf(authority: LoginAuthority): Secrets {
  const [name = "", ...passwords] =
    authority.kind === "xtream"
      ? [authority.username, authority.password]
      : playlistSecrets(authority.link);

  const parts = authority.kind === "xtream" ? [] : linkSecrets(authority.link);
  const unsure = [name, ...parts].filter(Boolean);
  const short = unsure.filter((text) => bytesOf(text).length < WORD);

  const long = [
    ...passwords.filter(Boolean),
    ...unsure.filter((text) => bytesOf(text).length >= WORD),
  ];

  // As JSON writes them too, with its own escapes.
  const written = (text: string) => [text, JSON.stringify(text).slice(1, -1)];
  const each = (texts: readonly string[]) => [...new Set(texts.map(plain))];

  return {
    anywhere: each([
      ...long.flatMap(written),
      // With its accents either way, as those are other bytes.
      ...[...long, ...short]
        .flatMap((text) => [text, text.normalize("NFC"), text.normalize("NFD")])
        .flatMap(inBase64),
    ]),
    words: each(short.flatMap(written)),
  };
}

/** Whether `text` has `word` with no letter or digit on either side. */
function standsAlone(text: string, word: string): boolean {
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    const before = text[at - 1];
    const after = text[at + word.length];

    if (
      !(before !== undefined && /[\p{L}\p{N}]/u.test(before)) &&
      !(after !== undefined && /[\p{L}\p{N}]/u.test(after))
    ) {
      return true;
    }
  }

  return false;
}

/** An address with a login of its own, whoever's: "http://name:password@tv.example/1.ts". */
const USER_INFO = /\/\/[^\s"/]*@/;

function matches(form: string, anywhere: readonly string[], words: readonly string[]): boolean {
  const lowered = plain(form);

  if (lowered.includes("@") && USER_INFO.test(lowered)) return true;

  for (let index = 0; index < anywhere.length; index++) {
    if (lowered.includes(anywhere[index]!)) return true;
  }

  for (let index = 0; index < words.length; index++) {
    if (standsAlone(lowered, words[index]!)) return true;
  }

  return false;
}

/** Whether `text` may hold one of `secrets`, or an address with a login. */
export function holdsSecret(text: string, { anywhere, words }: Secrets): boolean {
  if (!/[%+]/.test(text)) return matches(text, anywhere, words);
  const forms = readings(text);

  if (!forms) return true;

  for (const form of forms) {
    if (matches(form, anywhere, words)) return true;
  }

  return false;
}
