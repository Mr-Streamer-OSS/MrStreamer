// One actual playable file must satisfy the whole filter. Different versions never lend each
// other hints or tracks. The caller supplies only facts validated against its current lists.
import type { Title, TitleVersion } from "@mrstreamer/contracts/ondemand";
import { ownedKey } from "@mrstreamer/contracts/subscription";
import {
  QUALITY_HINTS,
  type FilterOptions,
  type QualityHint,
  type TitleFilters,
} from "@mrstreamer/contracts/title-filters";
import { languageHints } from "./languages.ts";

export interface FilterFile {
  /** Episode name hints can differ from the series name; movie files use their version's. */
  readonly tags: readonly string[];
  readonly genres?: readonly string[];
  readonly runtime?: number | null;
  readonly watched?: "watched" | "unwatched" | "in-progress";
  readonly tracks?: {
    readonly audio: readonly (string | null)[];
    readonly subtitles: readonly (string | null)[];
  };
}

/** Each listed version's current files. An empty series still has its name hints, but no tracks. */
export type FilterFiles = ReadonlyMap<string, readonly FilterFile[]>;

export function qualityHint(tags: readonly string[]): QualityHint {
  const marks = new Set(tags);

  if (marks.has("4K") || marks.has("UHD") || marks.has("2160p")) return "4k";

  if (marks.has("FHD") || marks.has("1080p")) return "full-hd";

  if (marks.has("HD") || marks.has("720p")) return "hd";

  if (marks.has("SD") || marks.has("480p") || marks.has("576p")) return "sd";

  return "unknown";
}

function filesOf(version: TitleVersion, files: FilterFiles): readonly FilterFile[] {
  // Without any file facts, no key is made for each of a whole catalogue's versions.
  return (files.size > 0 ? files.get(ownedKey(version)) : undefined) ?? [{ tags: version.tags }];
}

type TrackKind = "audio" | "subtitles";

function trackLanguages(file: FilterFile, kind: TrackKind): readonly string[] {
  const tracks = file.tracks?.[kind];

  return tracks?.map((code) => code ?? "unknown") ?? [];
}

/** Reads each set of name marks once: a catalogue repeats a few, and no mark has a line break. */
function byTags<A extends boolean | object>(
  read: (tags: readonly string[]) => A,
): (tags: readonly string[]) => A {
  const made = new Map<string, A>();

  return (tags) => {
    const key = tags.join("\n");
    let value = made.get(key);

    if (value === undefined) {
      value = read(tags);
      made.set(key, value);
    }

    return value;
  };
}

function inRange(value: number | null | undefined, range: TitleFilters["runtime"]): boolean {
  return (
    !range ||
    (value != null &&
      Number.isFinite(value) &&
      (range.min === undefined || value >= range.min) &&
      (range.max === undefined || value <= range.max))
  );
}

/** Whether a version meets every filter on what its provider lists. */
function versionMatches(version: TitleVersion, filters: TitleFilters): boolean {
  return (
    (!filters.sourceIds || filters.sourceIds.includes(version.subscriptionId)) &&
    inRange(version.year, filters.year) &&
    inRange(version.rating, filters.rating)
  );
}

/** Whether a file meets every filter but those whose choices are counted: `filterCounts`. */
function fileMatches(title: Title, file: FilterFile, filters: TitleFilters): boolean {
  return (
    (!filters.genres ||
      filters.genres.some((genre) => (file.genres ?? title.genres).includes(genre))) &&
    inRange(file.runtime, filters.runtime) &&
    (!filters.watched || file.watched === filters.watched)
  );
}

function tracksMatch(file: FilterFile, verified: TitleFilters["verified"]): boolean {
  return !verified || trackLanguages(file, verified.kind).includes(verified.language);
}

/** Keeps catalogue order and all choices, while making the matching real version the tile's id. */
export function filterTitles(
  titles: readonly Title[],
  filters: TitleFilters,
  files: FilterFiles,
  eligible: (version: TitleVersion) => boolean = () => true,
): readonly Title[] {
  if (Object.keys(filters).length === 0) return titles;

  const hints = (tags: readonly string[]) =>
    (!filters.quality || qualityHint(tags) === filters.quality) &&
    (!filters.language || languageHints(tags).includes(filters.language));

  // Only quality and language read the marks, and search asks for one title at a time, which has no
  // other's to reuse.
  const hinted = titles.length > 1 && (filters.quality || filters.language) ? byTags(hints) : hints;

  return titles.flatMap((title) => {
    const match = title.versions.find(
      (version) =>
        eligible(version) &&
        versionMatches(version, filters) &&
        filesOf(version, files).some(
          (file) =>
            fileMatches(title, file, filters) &&
            hinted(file.tags) &&
            tracksMatch(file, filters.verified),
        ),
    );

    return match
      ? [{ ...title, subscriptionId: match.subscriptionId, id: match.id, tags: match.tags }]
      : [];
  });
}

/** Languages in the order a filter offers them, "unknown" last. */
function sorted(values: Iterable<string>): string[] {
  return [...values].sort((a, b) =>
    a === "unknown" ? 1 : b === "unknown" ? -1 : a.localeCompare(b),
  );
}

/** Available words come only from the current kind's loaded files, never a network read. */
export function filterOptions(titles: readonly Title[], files: FilterFiles): FilterOptions {
  const qualities = new Set<QualityHint>();
  const languages = new Set<string>();
  const audio = new Set<string>();
  const subtitles = new Set<string>();
  const seen = new Set<string>();
  let verifiedFiles = 0;

  for (const title of titles)
    for (const version of title.versions) {
      const key = ownedKey(version);

      if (seen.has(key)) continue;
      seen.add(key);

      for (const file of filesOf(version, files)) {
        qualities.add(qualityHint(file.tags));

        for (const hint of languageHints(file.tags)) languages.add(hint);

        if (file.tracks) verifiedFiles++;

        for (const code of trackLanguages(file, "audio")) audio.add(code);

        for (const code of trackLanguages(file, "subtitles")) subtitles.add(code);
      }
    }

  return {
    genres: [...new Set(titles.flatMap((title) => title.genres))].sort(),
    unknownRuntime: titles.filter(
      (title) =>
        !title.versions.some((version) =>
          filesOf(version, files).some(
            (file) => file.runtime != null && Number.isFinite(file.runtime),
          ),
        ),
    ).length,
    qualities: QUALITY_HINTS.filter((value) => qualities.has(value)),
    languages: sorted(languages),
    verified: verifiedFiles
      ? [
          ...sorted(audio).map((language) => ({ kind: "audio" as const, language })),
          ...sorted(subtitles).map((language) => ({ kind: "subtitles" as const, language })),
        ]
      : [],
    files: verifiedFiles,
  };
}

/** A filter's choices in the order found, with how many titles have each. */
type Tallies<Choice extends string> = Map<Choice, { count: number; last: number }>;

/** Adds a choice and, when it `matches`, counts title number `at` for it once. */
function tally<Choice extends string>(
  tallies: Tallies<Choice>,
  choice: Choice,
  at: number,
  matches: boolean,
) {
  let kept = tallies.get(choice);

  if (!kept) {
    kept = { count: 0, last: -1 };
    tallies.set(choice, kept);
  }

  if (!matches || kept.last === at) return;
  kept.count++;
  kept.last = at;
}

/**
 * The choices `filterOptions` offers for `titles`' eligible versions, in its order, each with how
 * many titles `filterTitles` would keep with it in place of the current choice of its kind. It
 * reads the titles once, however many choices they offer, so a phone can count them in a render.
 * Each version belongs to one title, as in a catalogue.
 */
export function filterCounts(
  titles: readonly Title[],
  filters: TitleFilters,
  files: FilterFiles,
  eligible: (version: TitleVersion) => boolean = () => true,
) {
  const qualities: Tallies<QualityHint> = new Map();
  const languages: Tallies<string> = new Map();
  const tracks: Record<TrackKind, Tallies<string>> = { audio: new Map(), subtitles: new Map() };
  const hinted = byTags((tags) => ({ quality: qualityHint(tags), languages: languageHints(tags) }));
  let verifiedFiles = 0;
  let at = 0;

  for (const title of titles) {
    at++;

    for (const version of title.versions) {
      if (!eligible(version)) continue;
      const listed = versionMatches(version, filters);

      for (const file of filesOf(version, files)) {
        const hints = hinted(file.tags);
        const others = listed && fileMatches(title, file, filters);
        const quality = !filters.quality || hints.quality === filters.quality;
        const language = !filters.language || hints.languages.includes(filters.language);
        const verified = tracksMatch(file, filters.verified);
        tally(qualities, hints.quality, at, others && language && verified);

        for (const hint of hints.languages)
          tally(languages, hint, at, others && quality && verified);

        if (!file.tracks) continue;
        verifiedFiles++;

        for (const kind of ["audio", "subtitles"] as const)
          for (const code of trackLanguages(file, kind))
            tally(tracks[kind], code, at, others && quality && language);
      }
    }
  }

  const languagesOf = (tallies: Tallies<string>) =>
    sorted(tallies.keys()).map((value) => ({ value, count: tallies.get(value)?.count ?? 0 }));

  const tracksOf = (kind: TrackKind) =>
    languagesOf(tracks[kind]).map(({ value, count }) => ({
      value: { kind, language: value },
      count,
    }));

  return {
    qualities: QUALITY_HINTS.flatMap((value) => {
      const kept = qualities.get(value);

      return kept ? [{ value, count: kept.count }] : [];
    }),
    languages: languagesOf(languages),
    /** Languages of tracks found in a file, with how many titles have one that matches. */
    verified: [...tracksOf("audio"), ...tracksOf("subtitles")],
    /** Listed files whose tracks were found, not titles or episodes. */
    files: verifiedFiles,
  };
}
