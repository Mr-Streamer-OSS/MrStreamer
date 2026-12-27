// SubDL, searched with the viewer's own API key. Official API: subdl.com/api-doc. The phones share the
// whole client; the desktop app takes the query, reply schema and language matching, and sends its
// own requests (apps/desktop/src/main/subtitles/service-client.ts). Errors are only a reason: a
// fetch error's message can hold the address with the key.
import { lazy, type Infer } from "@mrstreamer/contracts/lazy";
import type {
  DownloadedSubtitle,
  SubtitleServiceFailure,
} from "@mrstreamer/contracts/online-subtitles";
import { type } from "arktype";
import { defined } from "../defined.ts";
import { normalize } from "../text.ts";
import { SUBTITLE_TEXT_LIMIT } from "./text-file.ts";
import type { Cue } from "./webvtt.ts";

/** What a search asks for: a movie, or an episode by its series and number. */
export type SubDLQuery = {
  readonly tmdbId?: number;
  readonly title?: string;
  readonly year?: number;
} & (
  | { readonly kind: "movie" }
  | { readonly kind: "episode"; readonly season: number; readonly episode: number }
);

/** A service's failure, or the phone's when its secure storage wouldn't give the key. */
export type SubtitleFailureReason = SubtitleServiceFailure | "keychain";

export class SubtitleFailure extends Error {
  readonly reason: SubtitleFailureReason;
  constructor(reason: SubtitleFailureReason) {
    super(`Subtitle service: ${reason}.`);
    this.reason = reason;
  }
}

/** One subtitle file SubDL listed. */
export interface SubDLFile {
  readonly url: string;
  readonly language: string;
  readonly release: string;
  readonly hearingImpaired: boolean;
}

export const SubDLReply = lazy(() =>
  type({
    status: "boolean",
    "results?": type({
      "tmdb_id?": "number | null",
      type: "'movie' | 'tv'",
      "name?": "(string <= 1024) | null",
      "year?": "number | null",
    })
      .array()
      .atMostLength(100),
    "subtitles?": type({
      "language?": "string <= 64",
      "lang?": "string <= 64",
      "release_name?": "string <= 1024",
      "name?": "string <= 1024",
      url: "string <= 8192",
      "hi?": "boolean",
      "full_season?": "boolean",
      "season?": "number | null",
      "episode?": "number | null",
      "unpack_files?": type({
        language: "string <= 64",
        name: "string <= 1024",
        "release_name?": "string <= 1024",
        season: "number",
        episode: "number",
        format: "string <= 16",
        url: "string <= 8192",
        "hi?": "boolean",
      })
        .array()
        .atMostLength(1000),
    })
      .array()
      .atMostLength(100),
  }),
);

/** The reply as the phones take it: unlike the desktop app, they refuse one with a null name. */
export const PhoneSubDLReply = lazy(() =>
  SubDLReply().merge({
    "results?": type({
      "tmdb_id?": "number | null",
      type: "'movie' | 'tv'",
      "name?": "string <= 1024",
      "year?": "number | null",
    })
      .array()
      .atMostLength(100),
  }),
);

/** A reply as `PhoneSubDLReply` reads it, with an app's own subtitle records. */
type PhoneReply<Subtitle> = Omit<Infer<typeof PhoneSubDLReply>, "subtitles"> & {
  readonly subtitles?: readonly Subtitle[];
};

const JSON_LIMIT = 2 * 1024 * 1024;

/**
 * Searches SubDL for `query` with the viewer's `key`. The app checks the reply (`read`) and picks the
 * files it lists from each subtitle record (`files`).
 */
export async function subdlSearch<Subtitle, File extends SubDLFile>(
  key: string,
  query: SubDLQuery & { readonly languages: readonly string[] },
  signal: AbortSignal,
  app: {
    readonly read: (json: string) => PhoneReply<Subtitle> | type.errors;
    readonly files: (subtitle: Subtitle) => readonly File[];
  },
): Promise<readonly File[]> {
  if (query.languages.length === 0) throw new SubtitleFailure("unsupported");
  const kind = query.kind === "movie" ? "movie" : "tv";
  const url = new URL("https://api.subdl.com/api/v1/subtitles");

  const params = new URLSearchParams({
    api_key: key,
    ...(query.tmdbId !== undefined
      ? { tmdb_id: String(query.tmdbId) }
      : { film_name: query.title ?? "" }),
    ...defined({ year: query.year !== undefined ? String(query.year) : undefined }),
    type: kind,
    languages: query.languages.join(",").toUpperCase(),
    subs_per_page: "30",
    unpack: "1",
    client: "custom_integration",
  });

  if (query.kind === "episode") {
    params.set("season_number", String(query.season));
    params.set("episode_number", String(query.episode));
  }

  url.search = params.toString();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const response = await request(url, { headers: { Accept: "application/json" } }, timeout);

  // An answer from where a redirect led, not SubDL's own API, isn't taken.
  if (response.url && new URL(response.url).origin !== url.origin) refuse(response, "unavailable");

  const bytes = await body(response, JSON_LIMIT, timeout);
  let reply: PhoneReply<Subtitle> | type.errors;

  // A reply that isn't UTF-8 JSON is refused with a fixed reason: parse errors quote the body.
  try {
    reply = app.read(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new SubtitleFailure("unavailable");
  }

  if (reply instanceof type.errors || !reply.status) throw new SubtitleFailure("unavailable");
  // SubDL may broaden an unsuccessful match, and its subtitles are for its first result. Without
  // a TMDB id, that result must name the title asked for, and the year when one was asked.
  const first = reply.results?.[0];
  const asked = normalize(query.title ?? "");

  if (
    first?.type !== kind ||
    (query.tmdbId !== undefined
      ? first.tmdb_id !== query.tmdbId
      : !asked ||
        normalize(first.name ?? "") !== asked ||
        (query.year !== undefined && first.year !== query.year))
  )
    return [];

  // A file anywhere but SubDL's download host isn't listed; the other results still are.
  return (reply.subtitles ?? [])
    .flatMap(app.files)
    .flatMap((file) => {
      const url = query.languages.includes(file.language) && listedURL(file.url);

      return url ? [{ ...file, url }] : [];
    })
    .slice(0, 100);
}

/** `value` as a SubDL file address, or null when `downloadURL` refuses it. */
function listedURL(value: string): string | null {
  try {
    return downloadURL(value).href;
  } catch {
    return null;
  }
}

/**
 * Downloads `file` and reads its cues. The app takes the subtitle out of a ZIP file (`unpack`) and
 * reads its text (`cues`), whose failure means the file is unsupported.
 */
export async function subdlDownload(
  file: SubDLFile,
  signal: AbortSignal,
  app: {
    readonly unpack: (bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>;
    readonly cues: (text: Uint8Array, language: string) => readonly Cue[];
  },
): Promise<DownloadedSubtitle> {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const response = await request(downloadURL(file.url), {}, timeout);

  // A redirect followed elsewhere ends on a file SubDL didn't serve.
  try {
    if (response.url) downloadURL(response.url);
  } catch {
    refuse(response, "unsupported");
  }

  const text = await app.unpack(await body(response, SUBTITLE_TEXT_LIMIT, timeout));

  try {
    return {
      service: "subdl",
      language: file.language,
      release: file.release.slice(0, 1024),
      cues: [...app.cues(text, file.language)],
    };
  } catch {
    throw new SubtitleFailure("unsupported");
  }
}

/** Leaves `response` unread and fails with `reason`. */
function refuse(response: Response, reason: SubtitleFailureReason): never {
  void response.body?.cancel().catch(() => {});
  throw new SubtitleFailure(reason);
}

async function request(url: URL, init: RequestInit, signal: AbortSignal): Promise<Response> {
  let response: Response;

  try {
    response = await fetch(url, {
      ...init,
      signal,
      headers: { "Cache-Control": "no-store", ...init.headers },
    });
  } catch {
    throw new SubtitleFailure("unavailable");
  }

  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new SubtitleFailure(
      response.status === 401 || response.status === 403
        ? "credentials"
        : response.status === 402 || response.status === 429
          ? "quota"
          : "unavailable",
    );
  }

  return response;
}

/** The whole body, refused once it passes `limit` bytes. */
async function body(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  if (Number(response.headers.get("content-length")) > limit || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new SubtitleFailure("unsupported");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();

      if (done) break;
      size += value.byteLength;

      if (size > limit) throw new SubtitleFailure("unsupported");
      chunks.push(value);
    }
  } catch (cause) {
    void reader.cancel().catch(() => {});
    throw cause instanceof SubtitleFailure ? cause : new SubtitleFailure("unavailable");
  }

  const whole = new Uint8Array(size);
  let at = 0;

  for (const chunk of chunks) {
    whole.set(chunk, at);
    at += chunk.byteLength;
  }

  return whole;
}

/** A SubDL file's address: HTTPS on dl.subdl.com only, without a login or port. */
function downloadURL(value: string): URL {
  let url: URL;

  try {
    url = new URL(value, "https://dl.subdl.com");
  } catch {
    throw new SubtitleFailure("unsupported");
  }

  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hostname !== "dl.subdl.com"
  )
    throw new SubtitleFailure("unsupported");

  return url;
}

/** SubDL returns both ISO codes and English language names, depending on the file record. */
export function requestedLanguage(value: string, requested: readonly string[]): string {
  const name = value.trim().toLowerCase();
  const names = new Intl.DisplayNames(["en"], { type: "language" });

  return requested.find((code) => code === name || names.of(code)?.toLowerCase() === name) ?? "";
}
