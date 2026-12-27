import { AppFailure } from "@mrstreamer/contracts/errors";
import type { Infer } from "@mrstreamer/contracts/lazy";
import {
  PhoneSubDLReply,
  requestedLanguage,
  subdlDownload,
  subdlSearch,
  SubtitleFailure,
  type SubDLFile,
  type SubDLQuery,
  type SubtitleFailureReason,
} from "@mrstreamer/core/subtitles/subdl";
import { SUBTITLE_TEXT_LIMIT, subtitleTextFile } from "@mrstreamer/core/subtitles/text-file";
import { unzipSync } from "fflate";
import { playOf, showDownloaded, type SubtitleTitle } from "./downloaded-subtitles.ts";
import { effectiveTitleLanguage, getMediaPreferences } from "./media-preferences.ts";
import { keychainSecrets } from "./secrets.ts";
import { store, useStore } from "./store.ts";

// Online subtitles: SubDL searched with the viewer's own API key for the movie or episode playing,
// and the result chosen downloaded, for `downloaded-subtitles.ts` to keep and show. The key stays
// in the Keychain. A search sends its TMDB identity when known; otherwise a movie's name and
// available year, or an episode's series name, season and number without the series' year.
// Movie searches include the year with a TMDB id too. No provider name, login or address is sent.
// Official API: subdl.com/api-doc. Searches and downloads are for the play they were asked for:
// another play ends them.

export type { SubtitleFailureReason };

/** One result of a search, as the sheet lists it. */
export interface FoundSubtitle {
  readonly id: string;
  readonly language: string;
  readonly release: string;
  readonly hearingImpaired: boolean;
}

type Failed = { readonly kind: "failed"; readonly reason: SubtitleFailureReason };

export type Found = { readonly kind: "found"; readonly results: readonly FoundSubtitle[] } | Failed;

/**
 * Searches SubDL for `title` in the viewer's languages: their subtitle language, the language of
 * titles and English. Null when another play, search or download began meanwhile.
 */
export function findSubtitles(title: SubtitleTitle): Promise<Found | null> {
  found = null;
  const search = ++searches;

  return forPlay<Found>(title, async (signal) => {
    const key = await subdlKey();

    if (signal.aborted) return null;

    if (!key) return { kind: "failed", reason: "not-configured" };
    const query = { ...title.query, languages: languages() };

    const candidates = await subdlSearch(key, query, signal, {
      read: (json) => PhoneSubDLReply()(JSON.parse(json)),
      files: (sub) => filesOf(sub, query),
    });

    if (signal.aborted) return null;
    found = { title, search, candidates };

    return {
      kind: "found",
      results: candidates.map(({ language, release, hearingImpaired }, i) => ({
        id: `${search}.${i}`,
        language,
        release,
        hearingImpaired,
      })),
    };
  });
}

export type Chosen =
  | { readonly kind: "shown" }
  | { readonly kind: "failed"; readonly reason: SubtitleFailureReason | "not-saved" };

/**
 * Downloads result `id` of the latest search for `title`, keeps it for the version with no timing
 * change and shows it. Null when another play, search or download began meanwhile.
 */
export async function chooseSubtitle(title: SubtitleTitle, id: string): Promise<Chosen | null> {
  const [search, index] = id.split(".").map(Number);

  const candidate =
    found?.title === title && found.search === search ? found.candidates[index ?? -1] : undefined;

  if (!candidate) return null;

  return forPlay<Chosen>(title, async (signal) => {
    const subtitle = await subdlDownload(candidate, signal, {
      unpack: textOf,
      cues: (text) => subtitleTextFile(new TextDecoder("utf-8", { fatal: true }).decode(text)),
    });

    if (signal.aborted) return null;

    return showDownloaded(title, subtitle)
      ? { kind: "shown" }
      : { kind: "failed", reason: "not-saved" };
  });
}

/** The search or download under way, which a newer one, or another play, ends. */
let work: AbortController | null = null;

/** Searches begun, which number their results' ids so one search's can't pick another's. */
let searches = 0;

/** The latest search's results, for its play: "<search>.<position>" is the id the sheet shows. */
let found: {
  readonly title: SubtitleTitle;
  readonly search: number;
  readonly candidates: readonly SubDLFile[];
} | null = null;

/**
 * Runs `task` for `title`'s play, ending the search or download under way. Null when it isn't
 * playing, or once another play, search or download began; a failure as its reason only.
 */
async function forPlay<T>(
  title: SubtitleTitle,
  task: (signal: AbortSignal) => Promise<T | null>,
): Promise<T | Failed | null> {
  const play = playOf(title);

  if (!play) return null;
  work?.abort();
  const controller = new AbortController();
  const end = () => controller.abort();
  play.addEventListener("abort", end, { once: true });
  work = controller;

  try {
    return await task(controller.signal);
  } catch (cause) {
    if (controller.signal.aborted) return null;

    return {
      kind: "failed",
      reason: cause instanceof SubtitleFailure ? cause.reason : "unavailable",
    };
  } finally {
    play.removeEventListener("abort", end);

    if (work === controller) work = null;
  }
}

/** The viewer's subtitle language, then the language of titles, then English. */
function languages(): string[] {
  const { subtitles } = getMediaPreferences();

  const wanted = [
    subtitles.kind === "language" ? subtitles.language : null,
    effectiveTitleLanguage(),
    "en",
  ];

  return [...new Set(wanted.filter((code): code is string => !!code && /^[a-z]{2,3}$/.test(code)))];
}

// The viewer's SubDL API key, in the Keychain. Settings sees only whether one is saved.

const KEY = "online-subtitles.subdl";

/** Whether a key is saved; null until the Keychain answered. */
const keySaved = store<boolean | null>(null);
let keyRead: Promise<void> | null = null;

/**
 * Whether a SubDL key is saved; null while the Keychain is still asked, or when it wouldn't answer,
 * which Settings asks again the next time it shows.
 */
export function useSubtitleKey(): boolean | null {
  keyRead ??= keychainSecrets.read(KEY).then(
    (key) => keySaved.set(!!key),
    () => {
      keyRead = null;
    },
  );

  return useStore(keySaved);
}

const subdlKey = () =>
  keychainSecrets.read(KEY).catch(() => {
    throw new SubtitleFailure("keychain");
  });

/** Saves `key` as the SubDL key. Throws `keychain-refused` when the Keychain won't keep it. */
export async function saveSubtitleKey(key: string) {
  const trimmed = key.trim();

  if (!trimmed || trimmed.length > 4096) throw new AppFailure({ kind: "keychain-refused" });
  await keychainSecrets.write(KEY, trimmed);
  keySaved.set(true);
}

/** Removes the SubDL key. Throws `keychain-refused` when the Keychain won't. */
export async function removeSubtitleKey() {
  await keychainSecrets.remove(KEY);
  keySaved.set(false);
}

type Subtitle = NonNullable<Infer<typeof PhoneSubDLReply>["subtitles"]>[number];

/** The files of `sub` for `query`: an episode's own SRT and WebVTT ones, or else its one download. */
function filesOf(
  sub: Subtitle,
  query: SubDLQuery & { readonly languages: readonly string[] },
): readonly SubDLFile[] {
  const files = sub.unpack_files?.filter(
    (file) =>
      query.kind === "episode" &&
      file.season === query.season &&
      file.episode === query.episode &&
      /^(srt|vtt)$/i.test(file.format),
  );

  if (files?.length)
    return files.map((file) => ({
      url: file.url,
      language: requestedLanguage(file.language, query.languages),
      release: file.release_name ?? file.name,
      hearingImpaired: file.hi ?? false,
    }));

  if (
    sub.full_season ||
    !(sub.language || sub.lang) ||
    (query.kind === "episode" && (sub.season !== query.season || sub.episode !== query.episode))
  )
    return [];

  return [
    {
      url: sub.url,
      language: requestedLanguage(sub.language ?? sub.lang ?? "", query.languages),
      release: sub.release_name ?? sub.name ?? "",
      hearingImpaired: sub.hi ?? false,
    },
  ];
}

/**
 * The subtitle text of a download: the file itself, or the one SRT or WebVTT file of a ZIP file.
 * A ZIP file with none, several, more than 64 entries or one larger than the text limit is
 * refused; a dishonest size inflates no further than the size it claims.
 */
function textOf(data: Uint8Array): Uint8Array {
  if (data[0] !== 0x50 || data[1] !== 0x4b) return data;
  let entries = 0;
  let picked = 0;
  let files: Record<string, Uint8Array>;

  try {
    files = unzipSync(data, {
      filter: ({ name, originalSize }) => {
        if (++entries > 64) throw new SubtitleFailure("unsupported");
        const base = name.split("/").at(-1) ?? "";

        if (name.startsWith("__MACOSX/") || base.startsWith("._") || !/\.(srt|vtt)$/i.test(base))
          return false;

        if (++picked > 1 || originalSize > SUBTITLE_TEXT_LIMIT)
          throw new SubtitleFailure("unsupported");

        return true;
      },
    });
  } catch {
    throw new SubtitleFailure("unsupported");
  }

  const [only] = Object.values(files);

  if (!only) throw new SubtitleFailure("unsupported");

  return only;
}
