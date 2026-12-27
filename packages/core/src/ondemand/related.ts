import type { RelatedTitles, Title, TitleVersion } from "@mrstreamer/contracts/ondemand";
import { sameOwned } from "@mrstreamer/contracts/subscription";
import type { ProviderTitle } from "../provider.ts";
import { kindOf, type IndexedCatalogue } from "./catalogue.ts";
import { TITLE_LANGUAGES } from "./languages.ts";
import { formatLanguageName, t } from "../i18n.ts";
import { titleName } from "./names.ts";

/** Facts of one exact provider row; name words may be computed on first use. */
export interface RelatedProviderFacts {
  readonly words: ReadonlySet<string>;
  readonly categoryIds: readonly string[];
}

export interface RelatedSource {
  readonly opened: Title;
  /** The version of `opened` it was opened by. */
  readonly version: TitleVersion;
  /** Titles that score the same keep this order. Each names a genre at most once. */
  readonly titles: readonly Title[];
  /** Fallback names and category ids belong to the opened version's provider. */
  readonly provider: (version: TitleVersion) => RelatedProviderFacts | null;
}

const LIMIT = 12;

const COMMON_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "movie",
  "film",
  "een",
  "het",
  "van",
  "les",
  "des",
  "une",
  "du",
  "aux",
  "avec",
  "pour",
  "der",
  "die",
  "das",
  "den",
  "dem",
  "ein",
  "eine",
  "einer",
  "einem",
  "einen",
  "eines",
  "und",
  "von",
  "mit",
  "los",
  "las",
  "del",
  "una",
  "unos",
  "unas",
  "con",
  "por",
  "para",
  "part",
  "one",
  "two",
  "vol",
  "chapter",
  ...TITLE_LANGUAGES.flatMap(({ marks }) => marks.map((mark) => mark.toLowerCase())),
]);

function words(name: string): Set<string> {
  return new Set(
    (name.toLocaleLowerCase("en").match(/\p{L}[\p{L}\p{N}]*/gu) ?? []).filter(
      (word) => word.length >= 3 && !COMMON_WORDS.has(word),
    ),
  );
}

/** The facts of a provider row; `title`, when its cleaned-up name is known, saves reading it again. */
export function relatedProviderFacts(row: ProviderTitle, title?: string): RelatedProviderFacts {
  let nameWords: ReadonlySet<string> | undefined;

  return {
    categoryIds: row.categoryIds,
    get words() {
      return (nameWords ??= words(title ?? titleName(row.name, row.releaseDate).title));
    },
  };
}

/** What a shared genre scores before its count and language: above any provider fallback. */
const SHARED_GENRE = 100;
const SAME_CATEGORY = 20;

/** The most words alike in two names count for. */
const SIMILAR_NAME = 10;

/** Rank available titles without fetching metadata, libraries or playable files. */
export function relatedTitles(source: RelatedSource): RelatedTitles {
  const { opened, version } = source;
  const genres = new Set(opened.genres);
  const original = source.provider(version);
  const categories = new Set(original?.categoryIds ?? []);
  const best: { title: Title; reason: string; score: number }[] = [];

  // No title scores above this: every genre of the opened one and its language, or its category.
  const highest =
    genres.size > 0
      ? SHARED_GENRE + genres.size * 2 + Number(Boolean(opened.originalLanguage))
      : SAME_CATEGORY;

  for (let candidate of source.titles) {
    // What a title must beat to enter. It only rises, so a title turned away stays out.
    const bar = best.length === LIMIT ? best[LIMIT - 1]!.score : 0;

    if (bar >= highest) break;

    if (candidate.key === opened.key || candidate.kind !== opened.kind || candidate.adult) continue;
    let shared = 0;

    for (const genre of candidate.genres) if (genres.has(genre)) shared++;

    const sameLanguage =
      Boolean(opened.originalLanguage) && opened.originalLanguage === candidate.originalLanguage;

    let score = shared > 0 ? SHARED_GENRE + shared * 2 + Number(sameLanguage) : SAME_CATEGORY;

    // Most titles end here, before anything is read about their versions or written about them.
    if (
      score <= bar ||
      best.some(({ title }) => title.key === candidate.key) ||
      candidate.versions.some((each) => sameOwned(each, version))
    )
      continue;
    let reason: string;

    if (shared > 0) {
      reason = candidate.genres
        .filter((genre) => genres.has(genre))
        .slice(0, 2)
        .join(", ");

      if (sameLanguage && opened.originalLanguage) {
        reason += ` · ${formatLanguageName(opened.originalLanguage) ?? opened.originalLanguage}`;
      }
    } else {
      // Genres known on both sides and none shared: the provider's facts don't outweigh that.
      if (!original || (genres.size > 0 && candidate.genres.length > 0)) continue;

      const ownVersions = candidate.versions.filter(
        (each) => each.subscriptionId === version.subscriptionId,
      );

      let selected = ownVersions.find((each) =>
        source.provider(each)?.categoryIds.some((category) => categories.has(category)),
      );

      reason = t("Same category");

      if (!selected) {
        if (bar >= SIMILAR_NAME) continue;
        score = 0;

        for (const own of ownVersions) {
          const facts = source.provider(own);

          if (!facts) continue;
          let sharedWords = 0;
          let informative = false;

          for (const word of facts.words) {
            if (!original.words.has(word)) continue;
            sharedWords++;

            if (word.length >= 5) informative = true;
          }

          const wordScore = Math.min(sharedWords, SIMILAR_NAME);

          if ((!informative && sharedWords < 2) || wordScore <= score) continue;
          score = wordScore;
          selected = own;
        }

        if (!selected || score <= bar) continue;
        reason = t("Similar name");
      }

      // A fallback always opens the version whose provider supplied the matching facts.
      candidate = {
        ...candidate,
        subscriptionId: selected.subscriptionId,
        id: selected.id,
        tags: selected.tags,
      };
    }

    const at = best.findIndex((entry) => score > entry.score);
    best.splice(at < 0 ? best.length : at, 0, { title: candidate, reason, score });

    if (best.length > LIMIT) best.pop();
  }

  return {
    basis: best[0]?.reason ?? null,
    titles: best.map(({ title, reason }) => ({ title, reason })),
  };
}

/**
 * The titles a person or franchise has in the catalogue (`LinkedTitles`), by kind and TMDB id
 * alone, in the order asked. Titles for adults gather by no TMDB id, so none is found.
 */
export function linkedTitles(
  catalogue: IndexedCatalogue,
  wanted: readonly { readonly kind: Title["kind"]; readonly tmdbId: string }[],
): Title[] {
  return wanted.flatMap(({ kind, tmdbId }) => kindOf(catalogue, kind).byTmdbId().get(tmdbId) ?? []);
}
