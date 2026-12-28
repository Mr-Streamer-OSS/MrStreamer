// The movie and series catalogue, in a worker thread. Its lists run to tens of megabytes, and
// reading, indexing and sorting them would hold the main process for hundreds of milliseconds;
// here that costs nothing the viewer notices. The main process sends small calls and gets pages.
//
// Each subscription's lists are kept as its provider sent them, in memory and in its folder
// (ondemand.json.gz), and display names are worked out on load. What the lists show is made of
// all of them at once: one catalogue, in which a film two subscriptions list under one TMDB id is
// one title. It is sorted, searched and counted whole and cut into pages only then, so no
// subscription is cut short before another's titles are in, and a page never holds a film twice.
// One worker holds every subscription's lists; none gets a thread of its own.
//
// A refresh takes two calls. The lists it fetches wait aside until the main process, which knows
// the saved login, says whether they still count: only then do they show and reach the disk.
// This thread has its own globals. Install fetch before provider and TMDB clients capture it.
import "../fetch.ts";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { workerData, parentPort } from "node:worker_threads";
import { type } from "arktype";
import { Agent, setGlobalDispatcher } from "undici";
import { appError, AppFailure } from "@mrstreamer/contracts/errors";
import {
  byIds,
  indexCatalogue,
  kindOf,
  search,
  searchPage,
  type IndexedCatalogue,
} from "@mrstreamer/core/ondemand/catalogue";
import type {
  HomeRecommendation,
  Title,
  TitleKind,
  TitleVersion,
} from "@mrstreamer/contracts/ondemand";
import { listedFileKey } from "@mrstreamer/core/ondemand/files";
import {
  filterOptions,
  filterTitles,
  type FilterFiles,
  type FilterFile,
} from "@mrstreamer/core/ondemand/filters";
import { ownedKey, sameOwned, type OwnedId } from "@mrstreamer/contracts/subscription";
import { adultIn } from "@mrstreamer/core/adult";
import { standingFilmMark } from "@mrstreamer/core/viewing/marks";
import { setLanguage, t } from "@mrstreamer/core/i18n";
import type { OnDemandCatalogue, ProviderTitle } from "@mrstreamer/core/provider";
import { tmdb, tmdbImage } from "@mrstreamer/core/metadata/tmdb";
import {
  collectionRows,
  genresOf,
  collections,
  type Collections,
} from "@mrstreamer/core/ondemand/collections";
import {
  linkedTitles,
  relatedProviderFacts,
  relatedTitles,
  type RelatedProviderFacts,
  type RelatedSource,
} from "@mrstreamer/core/ondemand/related";
import {
  entriesOf,
  factsOf,
  savedFirst,
  titleOf,
  type SavedMember,
} from "@mrstreamer/core/ondemand/watchlist";
import { readJsonFile, removeFile, writeJsonFile } from "../platform/json-file.ts";
import { providerFor } from "../providers/account.ts";
import { metadataStore, type Wanted } from "./metadata.ts";
import type {
  CatalogueOwner,
  FilterQuery,
  KnownFile,
  WatchedFile,
  WatchedMovies,
  WorkerCalls,
  WorkerEvent,
  WorkerMethod,
  WorkerRequest,
  WorkerSetup,
  WorkerStatus,
} from "./protocol.ts";
import { lazy } from "@mrstreamer/contracts/lazy";
import { defined } from "@mrstreamer/core/defined";

const setup = workerData as WorkerSetup;

/**
 * How much of an answer a server may send over HTTP/2 before it hears that some arrived: enough to
 * keep a line of 500 Mbit/s busy at a round trip of 80 ms. undici's own 256 KB makes long lists
 * from a far server take several times longer.
 */
const HTTP2_WINDOW = 10 * 1024 * 1024;

// Twice that for all answers together, so one that fills its window leaves room for the others.
// undici reads the window of one answer here, and not from `settings`, where its types have it.
const h2Options = { initialWindowSize: HTTP2_WINDOW, connectionWindowSize: 2 * HTTP2_WINDOW };

setGlobalDispatcher(new Agent({ h2Options }));

/** Counts arrivals of metadata that lists show, so collections built before them are built again. */
let metadataVersion = 0;

/** The viewer's language as the last call named it: TMDB's names are asked for in it. */
let viewerLanguage = "en";

/** TMDB's metadata, kept across subscriptions: it describes titles, not accounts. */
const metadata = metadataStore({
  path: setup.metadataPath,
  client: setup.tmdb
    ? tmdb({ key: setup.tmdb.key, ...defined({ api: setup.tmdb.api || undefined }) })
    : null,
  region: setup.tmdb?.region ?? "US",
  onChange: ({ content }) => {
    if (content) metadataVersion++;
    parentPort?.postMessage({
      event: "metadata",
      content,
      status: metadata.status(),
    } satisfies WorkerEvent);
  },
});

/**
 * Whether the viewer shows titles for adults, as the main process says with each status call:
 * TMDB is asked about them only then.
 */
let adults = false;

const Category = lazy(() => type({ id: "string", name: "string" }));

const ProviderTitle = lazy(() =>
  type({
    id: "string",
    name: "string",
    posterUrl: "string | null",
    backdropUrl: "string | null",
    rating: "number | null",
    addedAt: "number | null",
    releaseDate: "string | null",
    categoryIds: "string[]",
    adult: "boolean",
    container: "string | null",
    "tmdbId?": "string | null",
    "metadata?": "'lazy'",
    "episodeFiles?": "string[]",
  }),
);

/** Version 1 came before TMDB ids: still shown, but refreshed as soon as the app can. */
const CachedCatalogue = lazy(() =>
  type({
    version: "1 | 2",
    /** Which subscription produced it. */
    key: "string",
    fetchedAt: "number",
    "importRevision?": "string",
    "catalogueStamp?": "string",
    movieCategories: Category().array(),
    movies: ProviderTitle().array(),
    seriesCategories: Category().array(),
    series: ProviderTitle().array(),
  }),
);

/** One subscription's lists. */
interface Loaded {
  /** The subscription whose titles these are. */
  readonly subscriptionId: string;
  readonly fetchedAt: number;
  readonly catalogueStamp?: string;
  readonly importRevision?: string;
  readonly catalogue: OnDemandCatalogue;
}

/** Each subscription's lists, by its id, once read from disk or fetched. */
const loaded = new Map<string, Loaded>();

/**
 * What related titles needed to know of a provider's rows so far, by row id. It follows the raw
 * list's identity, so replacement or removal retains no stale snapshot.
 */
const relatedFacts = new WeakMap<readonly ProviderTitle[], Map<string, RelatedProviderFacts>>();

/** Reads the facts of a subscription's rows, each when first asked for: most never are. */
function relatedFactsOf(found: Shown, kind: TitleKind, subscriptionId: string) {
  const own = found.members.find((member) => member.subscriptionId === subscriptionId);
  const rows = (kind === "movie" ? own?.catalogue.movies : own?.catalogue.series) ?? [];
  const facts = relatedFacts.get(rows) ?? new Map<string, RelatedProviderFacts>();
  relatedFacts.set(rows, facts);

  return (version: TitleVersion): RelatedProviderFacts | null => {
    // Category ids belong to this provider. No category from another owner can match it.
    if (version.subscriptionId !== subscriptionId) return null;
    const kept = facts.get(version.id);

    if (kept) return kept;
    const row = rows[version.listedOrder ?? -1];

    if (!row) return null;
    const title = kindOf(found.index, kind).byId.get(ownedKey(version));
    // The index's display name belongs to its primary version, before TMDB naming.
    const name = title && sameOwned(title, version) ? title.title : undefined;
    const made = relatedProviderFacts(row, name);
    facts.set(version.id, made);

    return made;
  };
}

/**
 * What ranks titles like the one listed under `version` among `titles`, all of its kind as
 * collections show them. Null when no list holds it now, or it is for adults.
 */
function relatedSourceOf(
  found: Shown,
  kind: TitleKind,
  version: OwnedId,
  titles: readonly Title[],
): RelatedSource | null {
  const key = kindOf(found.index, kind).byId.get(ownedKey(version))?.key;
  const opened = titles.find((title) => title.key === key);
  const listed = opened?.versions.find((each) => sameOwned(each, version));

  if (!opened || !listed) return null;
  const provider = relatedFactsOf(found, kind, version.subscriptionId);

  return { opened, version: listed, titles, provider };
}

/** The refreshes in flight, by subscription, shared by calls with the same login. */
const refreshing = new Map<
  string,
  { readonly revision: number; readonly done: Promise<null>; readonly abort: AbortController }
>();

/**
 * The lists a refresh fetched, by subscription, set aside until the main process says whether the
 * login they were asked under still stands.
 */
const fetched = new Map<
  string,
  { readonly revision: number; readonly catalogue: OnDemandCatalogue }
>();

/** What the lists of some subscriptions make together, as a viewer of one language sees it. */
interface Shown {
  /** What it was made of: the same lists in the same order make the same catalogue. */
  readonly members: readonly Loaded[];
  readonly index: IndexedCatalogue;
  /** By kind and metadata version; built when first asked for. */
  readonly collections: Map<string, Collections>;
}

/** The catalogue last made: the one every page of a visit asks for. */
let shown: Shown | null = null;

/**
 * Every TMDB id the loaded lists hold, once, with when it was added. Titles for adults count only
 * while the viewer shows them.
 */
function wanted(): Wanted[] {
  const found = new Map<string, Wanted>();

  for (const { catalogue } of loaded.values()) {
    for (const [kind, titles, categories] of [
      ["movie", catalogue.movies, catalogue.movieCategories],
      ["tv", catalogue.series, catalogue.seriesCategories],
    ] as const) {
      const isAdult = adultIn(categories);

      for (const title of titles) {
        if (title.metadata === "lazy" || !title.tmdbId || (!adults && isAdult(title))) continue;
        const key = `${kind}:${title.tmdbId}`;
        const addedAt = title.addedAt ?? 0;

        if ((found.get(key)?.addedAt ?? -1) < addedAt) {
          found.set(key, { kind, tmdbId: title.tmdbId, addedAt });
        }
      }
    }
  }

  return [...found.values()];
}

function remember(
  subscriptionId: string,
  fetchedAt: number,
  catalogue: OnDemandCatalogue,
  importRevision?: string,
  catalogueStamp?: string,
): Loaded {
  const kept: Loaded = {
    subscriptionId,
    fetchedAt,
    ...defined({
      catalogueStamp: catalogueStamp || undefined,
      importRevision: importRevision || undefined,
    }),
    catalogue,
  };

  loaded.set(subscriptionId, kept);
  // After the call that loaded it has answered, unless other lists took its place.
  setTimeout(() => {
    if (loaded.get(subscriptionId) === kept) metadata.want(wanted(), viewerLanguage);
  }, 0);

  return kept;
}

/** Notes whether the viewer shows titles for adults; turning it on asks TMDB about them. */
function showing(now: boolean): void {
  if (now === adults) return;
  adults = now;

  if (loaded.size > 0) metadata.want(wanted(), viewerLanguage);
}

/**
 * Notes the viewer's language from a call; a new one asks TMDB for names in it, in the
 * background.
 */
function speaking(language: string): void {
  if (language === viewerLanguage) return;
  viewerLanguage = language;

  if (loaded.size > 0) metadata.want(wanted(), language);
}

/**
 * A title with TMDB's name for a viewer of `language`, the language it was made in and its
 * backdrop, once known, as collections show it.
 */
function named(title: Title, language: string): Title {
  if (!title.tmdbId) return title;
  const kind = title.kind === "movie" ? "movie" : "tv";
  const found = metadata.name(kind, title.tmdbId, language);
  const known = metadata.get(kind, title.tmdbId);
  const backdrop = title.backdropUrl ? null : known?.backdrop;

  return {
    ...title,
    ...defined({ title: found?.name, originalTitle: found?.original }),
    originalLanguage: known?.language ?? null,
    ...defined({ backdropUrl: backdrop ? tmdbImage(backdrop, 1280) : undefined }),
  };
}

const cachePath = (owner: CatalogueOwner) => join(owner.dir, "ondemand.json.gz");

/** The cache from before it was packed, read once and removed after the next write. */
const legacyCachePath = (owner: CatalogueOwner) => join(owner.dir, "ondemand.json");

/** The lists still to be written, by subscription: the newest of each. */
const unsaved = new Map<string, { readonly owner: CatalogueOwner; readonly kept: Loaded }>();

/** The wait before those are written; null while none wait. */
let waiting: NodeJS.Timeout | null = null;

/** The caches being written. Writes go one at a time, and forgetting lists waits for them. */
let writing: Promise<void> = Promise.resolve();

/**
 * How long lists wait to be written. Turning them into JSON holds this thread for a quarter of a
 * second, and the pages the UI asks for right after a refresh come first. The wait is one for
 * every subscription's lists, from the last that arrived, and stopping the worker skips it: a
 * wait each, one after another, would outlast the moment a quit gives.
 */
const WRITE_AFTER_MS = 1000;

/** Has a subscription's lists saved once the wait is over. */
function persist(owner: CatalogueOwner, kept: Loaded): void {
  unsaved.set(owner.subscriptionId, { owner, kept });

  if (waiting) clearTimeout(waiting);
  waiting = setTimeout(() => void save(), WRITE_AFTER_MS);
}

/**
 * Writes the lists that wait, now, one subscription after another, and is done once they and
 * any write before them are on disk. Lists that newer ones replaced, or whose subscription went
 * meanwhile, aren't written.
 */
function save(): Promise<void> {
  if (waiting) clearTimeout(waiting);
  waiting = null;

  for (const pending of unsaved.values()) {
    const { owner, kept } = pending;
    writing = writing
      .then(async () => {
        if (
          loaded.get(owner.subscriptionId) !== kept ||
          unsaved.get(owner.subscriptionId) !== pending
        )
          return;
        const { fetchedAt, catalogue } = kept;
        await writeJsonFile(cachePath(owner), {
          version: 2,
          key: owner.key,
          fetchedAt,
          ...defined({
            catalogueStamp: kept.catalogueStamp || undefined,
            importRevision: kept.importRevision || undefined,
          }),
          ...catalogue,
        });
        await removeFile(legacyCachePath(owner));

        if (unsaved.get(owner.subscriptionId) === pending) unsaved.delete(owner.subscriptionId);
      })
      // Keep the newest still-owned snapshot dirty. A later save or flush tries once again;
      // no retry loop can hold shutdown open or revive lists forgotten in the meantime.
      .catch(() => {});
  }

  return writing;
}

/** Lists that came back empty once, by subscription: a second time in a row, they count. */
const emptyBefore = new Set<string>();

/** The cache files being read, by subscription, so the calls a start sends together read once. */
const reading = new Map<string, Promise<Loaded | null>>();

/** What names each of those reads, by subscription. */
const readings = new Map<string, object>();

/**
 * A subscription's lists from memory, or from disk when the lists in its folder are its
 * account's, or null when there are none yet.
 */
function current(owner: CatalogueOwner): Promise<Loaded | null> {
  const { subscriptionId, key } = owner;
  const kept = loaded.get(subscriptionId);

  if (kept) return Promise.resolve(kept);
  const under = reading.get(subscriptionId);

  if (under) return under;
  /** Names this read: forgetting the subscription, or reading again after that, takes it over. */
  const token = {};
  readings.set(subscriptionId, token);

  const done = (async () => {
    const file =
      (await readJsonFile(cachePath(owner), CachedCatalogue())) ??
      (await readJsonFile(legacyCachePath(owner), CachedCatalogue()));

    // Forgotten while reading, when the subscription went.
    if (file?.key !== key || readings.get(subscriptionId) !== token) return null;

    return (
      loaded.get(subscriptionId) ??
      remember(
        subscriptionId,
        file.version === 2 ? file.fetchedAt : 0,
        file,
        file.importRevision,
        file.catalogueStamp,
      )
    );
  })();

  reading.set(subscriptionId, done);

  const settled = () => {
    if (reading.get(subscriptionId) !== done) return;
    reading.delete(subscriptionId);
    readings.delete(subscriptionId);
  };

  done.then(settled, settled);

  return done;
}

/** Where a list first holds each id, and every place of the few ids it repeats. */
interface Positions {
  readonly first: ReadonlyMap<string, number>;
  readonly repeated: ReadonlyMap<string, readonly number[]>;
}

/** What `positionsOf` found, by the list it is about: another list, or none, starts without it. */
const positions = new WeakMap<readonly ProviderTitle[], Positions>();

/**
 * Where a provider's list holds each id, for reads of a few titles out of many: every position,
 * as a list can repeat an id. Adult marks and approvals aren't in it; each read checks those.
 */
function positionsOf(rows: readonly ProviderTitle[]): Positions {
  const known = positions.get(rows);

  if (known) return known;
  const first = new Map<string, number>();
  const repeated = new Map<string, number[]>();

  for (const [at, { id }] of rows.entries()) {
    const before = first.get(id);
    const places = repeated.get(id);

    if (before === undefined) first.set(id, at);
    else if (places) places.push(at);
    else repeated.set(id, [before, at]);
  }

  const found = { first, repeated };
  positions.set(rows, found);

  return found;
}

/** The rows with an approved id, as the provider orders and repeats them, but none for adults. */
function approvedRows(
  rows: readonly ProviderTitle[],
  categories: OnDemandCatalogue["movieCategories"],
  approved: readonly string[] = [],
): readonly ProviderTitle[] {
  if (approved.length === 0) return [];
  const { first, repeated } = positionsOf(rows);
  const isAdult = adultIn(categories);

  return [...new Set(approved)]
    .flatMap((id) => repeated.get(id) ?? first.get(id) ?? [])
    .sort((a, b) => a - b)
    .flatMap((at) => rows[at] ?? [])
    .filter((row) => !isAdult(row));
}

/**
 * The catalogue the lists of `owners` make together, for a viewer of `language`: the one made
 * last while it is of the same lists, else made anew. Subscriptions without lists yet add
 * nothing. With `required`, as for a page of a collection, it fails with what the UI explains
 * while subscriptions have lists to load and none has.
 */
async function catalogueOf(
  owners: readonly CatalogueOwner[],
  language: string,
  required = false,
): Promise<Shown> {
  const members = (await Promise.all(owners.map(current))).flatMap((each) => each ?? []);

  if (required && members.length === 0 && owners.length > 0) {
    throw new AppFailure({
      kind: "unexpected",
      detail: t("Movies and series haven't loaded yet."),
    });
  }

  if (owners.some((owner) => owner.approved !== undefined)) {
    const selected = members.map((member) => {
      const approval = owners.find(
        (owner) => owner.subscriptionId === member.subscriptionId,
      )?.approved;

      const { catalogue } = member;

      return {
        ...member,
        catalogue: {
          ...catalogue,
          movies: approvedRows(catalogue.movies, catalogue.movieCategories, approval?.movies),
          series: approvedRows(catalogue.series, catalogue.seriesCategories, approval?.series),
        },
      };
    });

    // A request-local index cannot replace the household index or any persisted catalogue.
    return {
      members: selected,
      index: indexCatalogue(selected, language),
      collections: new Map(),
    };
  }

  return shownOf(members, language);
}

/** Builds an index from the lists supplied, without loading other libraries or metadata. */
function shownOf(members: readonly Loaded[], language: string): Shown {
  const same =
    shown?.index.language === language &&
    shown.members.length === members.length &&
    shown.members.every((each, at) => each === members[at]);

  if (!shown || !same) {
    shown = {
      members,
      index: indexCatalogue(members, language),
      collections: new Map(),
    };
  }

  return shown;
}

const NO_TITLES: OnDemandCatalogue = {
  movieCategories: [],
  movies: [],
  seriesCategories: [],
  series: [],
};

/** What `byIds` finds, but each version as the title it makes when nothing else is listed. */
function aloneByIds(
  { members, index }: Shown,
  kind: TitleKind,
  versions: readonly OwnedId[],
): Title[] {
  const [list, categories] =
    kind === "movie"
      ? (["movies", "movieCategories"] as const)
      : (["series", "seriesCategories"] as const);

  const sources = new Map(
    members.map(({ subscriptionId, catalogue }) => [
      subscriptionId,
      {
        rows: catalogue[list],
        positions: positionsOf(catalogue[list]),
        isAdult: adultIn(catalogue[categories]),
      },
    ]),
  );

  return versions.flatMap(({ subscriptionId, id }) => {
    const source = sources.get(subscriptionId);
    // Of rows repeating an id the first shows, as in the whole catalogue.
    const row = source?.rows[source.positions.first.get(id) ?? -1];

    if (!source || !row) return [];
    const catalogue = { ...NO_TITLES, [list]: [{ ...row, adult: source.isAdult(row) }] };

    return kindOf(indexCatalogue([{ subscriptionId, catalogue }], index.language), kind).titles;
  });
}

/** TMDB's genre names for a title, once its metadata is loaded; null before. */
function genresFor(title: Title): string[] | null {
  const meta = title.tmdbId
    ? metadata.get(title.kind === "movie" ? "movie" : "tv", title.tmdbId)
    : null;

  return meta ? genresOf(meta) : null;
}

/** The row a subscription lists under an id now: of rows repeating it, the last. */
function listedRow(
  { members }: Shown,
  kind: TitleKind,
  { subscriptionId, id }: OwnedId,
): ProviderTitle | undefined {
  const own = members.find((member) => member.subscriptionId === subscriptionId)?.catalogue;
  const rows = (kind === "movie" ? own?.movies : own?.series) ?? [];
  const { first, repeated } = positionsOf(rows);

  return rows[repeated.get(id)?.at(-1) ?? first.get(id) ?? -1];
}

/**
 * How each listed movie that was watched or started stands, by its owned key. The film's latest
 * mark holds for every version its subscription lists, as in details, until a play of one begins
 * after it; else each version goes by its own play. Titles for adults stay out, marks and plays
 * alike. Fails while a movie listed here has a play or a mark that can't be read.
 */
function movieStates(
  { index }: Shown,
  { played, marks, unreadable }: WatchedMovies,
): ReadonlyMap<string, WatchedFile["state"]> {
  const { byId } = kindOf(index, "movie");

  const listed = (movie: OwnedId) => {
    const title = byId.get(ownedKey(movie));

    return title?.adult ? undefined : title;
  };

  if (unreadable.some(listed)) {
    throw new AppFailure({
      kind: "unexpected",
      detail: "How far a movie was watched can't be read; retry the request.",
    });
  }

  const states = new Map<string, WatchedFile["state"]>();

  for (const { movie, state } of played)
    if (state && listed(movie)) states.set(ownedKey(movie), state);

  const plays = new Map(played.map((play) => [ownedKey(play.movie), play]));
  const marked = new Map(marks.map((mark) => [ownedKey(mark.movie), mark]));
  /** The versions whose film was settled, by any one of their marks. */
  const settled = new Set<string>();

  for (const { movie } of marks) {
    const title = listed(movie);

    if (!title || settled.has(ownedKey(movie))) continue;

    const own = title.versions.flatMap((version) =>
      version.subscriptionId === movie.subscriptionId ? [ownedKey(version)] : [],
    );

    const mark = standingFilmMark(
      own.flatMap((key) => marked.get(key) ?? []),
      own.flatMap((key) => plays.get(key) ?? []),
    );

    for (const key of own) {
      settled.add(key);

      if (mark?.watched) states.set(key, "watched");
      else if (mark) states.delete(key);
    }
  }

  return states;
}

/**
 * Last-read tracks count only while their exact file remains in these owners' current lists.
 * Versions without an entry have no such file. Only a filter that reads genres, or whether a movie
 * was watched, needs one for every version, which takes a pass over the whole catalogue.
 */
function filterFiles(
  found: Shown,
  kind: TitleKind,
  known: readonly KnownFile[],
  { filters = {}, watched, watchedMovies }: FilterQuery = {},
): FilterFiles {
  const result = new Map<string, FilterFile[]>();
  const movies = kind === "movie" && watchedMovies ? movieStates(found, watchedMovies) : undefined;

  const progress =
    movies ?? (watched && new Map(watched.map((entry) => [entry.key, entry.state] as const)));

  const { titles, byId } = kindOf(found.index, kind);

  for (const file of known) {
    const owned = {
      subscriptionId: file.subscriptionId,
      id: file.kind === "movie" ? file.id : (file.seriesId ?? ""),
    };

    if (kind === "movie") {
      if (file.kind !== "movie") continue;
      const listed = listedRow(found, kind, owned);

      if (!listed || listedFileKey("movie", listed) !== file.listingKey) continue;
    } else {
      if (file.kind !== "episode" || !file.seriesId || !file.tags) continue;
      const listed = listedRow(found, kind, owned);

      if (!listed || (listed.episodeFiles && !listed.episodeFiles.includes(file.id))) continue;
    }

    const key = ownedKey(owned);
    const version = byId.get(key)?.versions.find((version) => ownedKey(version) === key);

    if (!version) continue;
    const files = result.get(key) ?? [];
    files.push({
      tags: file.tags ?? version.tags,
      ...defined({
        tracks: file.tracks,
        runtime: file.runtime,
        watched: progress ? (progress.get(ownedKey(file)) ?? "unwatched") : undefined,
      }),
    });
    result.set(key, files);
  }

  // A movie nobody read a file of is unwatched all the same; a series' episodes aren't known.
  if (!filters.genres && !movies) return result;

  for (const title of titles) {
    const genres = filters.genres ? (genresFor(title) ?? []) : undefined;

    for (const version of title.versions) {
      const key = ownedKey(version);
      result.set(
        key,
        (result.get(key) ?? [{ tags: version.tags }]).map((file) => ({
          ...file,
          ...defined({
            genres,
            watched: movies ? (movies.get(key) ?? "unwatched") : undefined,
          }),
        })),
      );
    }
  }

  return result;
}

/** The collections of a kind as a viewer of `language` sees them, with the metadata so far. */
function collectionsOf(found: Shown, kind: TitleKind): Collections {
  const key = `${kind}|${metadataVersion}`;
  const now = Date.now();
  let made = found.collections.get(key);

  if (!made || !made.validAt(now)) {
    const { language } = found.index;
    const tmdbKind = kind === "movie" ? "movie" : "tv";
    made = collections({
      kind,
      titles: kindOf(found.index, kind).titles,
      language,
      metadata: (tmdbId) => metadata.get(tmdbKind, tmdbId),
      names: (tmdbId) => metadata.name(tmdbKind, tmdbId, language),
      services: metadata.services(tmdbKind),
      expiresAt: (id) => metadata.expiresAt(tmdbKind, id),
      now,
    });

    // Older metadata only takes memory.
    for (const old of found.collections.keys()) {
      if (!old.endsWith(`|${metadataVersion}`)) found.collections.delete(old);
    }

    found.collections.set(key, made);
  }

  return made;
}

function statusOf(found: Loaded | null): WorkerStatus {
  return {
    movies: found?.catalogue.movies.length ?? 0,
    series: found?.catalogue.series.length ?? 0,
    fetchedAt: found?.fetchedAt ?? null,
    ...defined({
      catalogueStamp: found?.catalogueStamp || undefined,
      importRevision: found?.importRevision || undefined,
    }),
  };
}

async function refresh(args: WorkerCalls["refresh"]["args"]): Promise<null> {
  const { subscriptionId, revision } = args;
  const under = refreshing.get(subscriptionId);

  // Playlist reads can finish out of order. Older lists must leave newer work and results alone.
  if (
    (under && under.revision > revision) ||
    (fetched.get(subscriptionId)?.revision ?? -1) > revision
  ) {
    throw new AppFailure({ kind: "unexpected", detail: t("Stopped.") });
  }

  if (under?.revision === revision) return under.done;
  // This subscription's, under the login it had before. Another subscription's goes on.
  under?.abort.abort();
  const abort = new AbortController();

  const done = (async () => {
    const provider = providerFor(args.account, { userAgent: setup.userAgent });
    const catalogue = args.catalogue ?? (await provider.onDemandCatalogue(abort.signal));
    const before = await current(args);

    // An empty list doesn't replace one that had titles, unless it comes twice in a row, as for
    // channels: panels answer an overloaded request with an empty list, and one list can fail
    // while the other arrives.
    for (const list of args.account.kind === "m3u" ? [] : (["movies", "series"] as const)) {
      const mark = `${subscriptionId}:${list}`;
      const lost = catalogue[list].length === 0 && (before?.catalogue[list].length ?? 0) > 0;

      if (!lost || emptyBefore.has(mark)) {
        emptyBefore.delete(mark);
        continue;
      }

      emptyBefore.add(mark);
      throw new AppFailure({
        kind: "incomplete-catalogue",
        received: 0,
        previous: before?.catalogue[list].length ?? 0,
        list,
      });
    }

    if (abort.signal.aborted) throw new AppFailure({ kind: "unexpected", detail: t("Stopped.") });

    // A category list that comes back empty keeps the one before: panels answer an overloaded
    // request with an empty list too, and without its names, titles only a category marks for
    // adults would show everywhere.
    const kept: OnDemandCatalogue = {
      ...catalogue,
      movieCategories:
        args.account.kind === "m3u" || catalogue.movieCategories.length > 0 || !before
          ? catalogue.movieCategories
          : before.catalogue.movieCategories,
      seriesCategories:
        args.account.kind === "m3u" || catalogue.seriesCategories.length > 0 || !before
          ? catalogue.seriesCategories
          : before.catalogue.seriesCategories,
    };

    fetched.set(subscriptionId, { revision, catalogue: kept });

    return null;
  })();

  const running = { revision, done, abort };
  refreshing.set(subscriptionId, running);

  try {
    return await done;
  } finally {
    if (refreshing.get(subscriptionId) === running) refreshing.delete(subscriptionId);
  }
}

/**
 * Ends a refresh as the main process decided: the lists set aside for it become the
 * subscription's and are saved, or are dropped. Answers the status that leaves, and whether the
 * lists kept mark for adults a title the ones before listed without (`marksForAdults`).
 */
async function finishRefresh({
  revision,
  keep,
  ...owner
}: WorkerCalls["finishRefresh"]["args"]): Promise<WorkerCalls["finishRefresh"]["result"]> {
  const { subscriptionId } = owner;
  const aside = fetched.get(subscriptionId);

  // Gone already when a call that shared the refresh ended it, or the subscription went.
  if (aside?.revision !== revision) return statusOf(await current(owner));
  fetched.delete(subscriptionId);

  if (!keep) return statusOf(await current(owner));
  const before = loaded.get(subscriptionId);

  const kept = remember(
    subscriptionId,
    Date.now(),
    aside.catalogue,
    owner.importRevision,
    randomUUID(),
  );

  // Written after answering, so the lists show without waiting for the disk. Quitting writes
  // them first; a write it cuts short all the same leaves the previous lists for the next start,
  // which refreshes them when due.
  persist(owner, kept);

  return before && marksForAdults(before.catalogue, kept.catalogue)
    ? { ...statusOf(kept), markedForAdults: true }
    : statusOf(kept);
}

/**
 * Whether `after` marks for adults, by the provider's flag or a category named for adults, a
 * title `before` listed without that mark. Lists read before may still name it. As the index
 * does, each kind shows the first row listed for an id; the others count for nothing.
 */
function marksForAdults(before: OnDemandCatalogue, after: OnDemandCatalogue): boolean {
  const kinds = [
    [before.movies, before.movieCategories, after.movies, after.movieCategories],
    [before.series, before.seriesCategories, after.series, after.seriesCategories],
  ] as const;

  for (const [was, wasIn, now, nowIn] of kinds) {
    const wasAdult = adultIn(wasIn);
    const shown = new Map<string, boolean>();

    for (const title of was) if (!shown.has(title.id)) shown.set(title.id, wasAdult(title));
    const isAdult = adultIn(nowIn);
    const seen = new Set<string>();

    for (const title of now) {
      if (seen.has(title.id)) continue;
      seen.add(title.id);

      if (shown.get(title.id) === false && isAdult(title)) return true;
    }
  }

  return false;
}

/** TMDB's names for a title, so search finds it by its translations and its original name too. */
function aliases(title: Title) {
  if (!title.tmdbId) return "";
  const kind = title.kind === "movie" ? "movie" : "tv";
  const shown = metadata.name(kind, title.tmdbId, viewerLanguage);

  return {
    ...defined({ title: shown?.name, original: shown?.original }),
    names: metadata.searchAliases(kind, title.tmdbId),
  };
}

/** TMDB's picture of a saved title the lists hold no more, when TMDB told of one. */
function artworkOf(saved: SavedMember): string | null {
  if (!saved.tmdbId) return null;
  const backdrop = metadata.get(saved.kind === "movie" ? "movie" : "tv", saved.tmdbId)?.backdrop;

  return backdrop ? tmdbImage(backdrop, 780) : null;
}

/**
 * The title an entry is in the lists now, by what any of its subscriptions saved of it, or null
 * when the lists hold none that is surely it.
 */
function listedAs(index: IndexedCatalogue, entry: readonly SavedMember[]): Title | null {
  for (const member of entry) {
    const title = titleOf(index, member);

    if (title) return title;
  }

  return null;
}

/** Names in the order a list of them reads, whatever their case and accents. */
const byName = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

const handlers: {
  [M in keyof WorkerCalls]: (args: WorkerCalls[M]["args"]) => Promise<WorkerCalls[M]["result"]>;
} = {
  status: async ({ adults: now, owners }) => {
    showing(now);

    if (!owners.some((owner) => owner.approved !== undefined))
      return (await Promise.all(owners.map(current))).map(statusOf);

    const found = await catalogueOf(owners, viewerLanguage);

    return owners.map((owner) => {
      const member = found.members.find((each) => each.subscriptionId === owner.subscriptionId);

      return statusOf(member ?? null);
    });
  },
  refresh,
  finishRefresh,
  byIds: async ({ language, kind, versions, owners, files, alone, required }) => {
    speaking(language);
    const found = await catalogueOf(owners, language, required);

    const titles = alone ? aloneByIds(found, kind, versions) : byIds(found.index, kind, versions);

    const selected = titles.map((title) => named(title, language));

    if (!files?.some((file) => file.tracks)) return selected;
    const wanted = new Set(selected.flatMap((title) => title.versions.map(ownedKey)));

    const read = files.filter(
      (file) =>
        file.tracks &&
        wanted.has(
          ownedKey({
            subscriptionId: file.subscriptionId,
            id: kind === "movie" ? file.id : (file.seriesId ?? ""),
          }),
        ),
    );

    if (read.length === 0) return selected;
    const observed = filterFiles(found, kind, read);

    return selected.map((shown) => {
      return {
        ...shown,
        versions: shown.versions.map((version) => {
          const read = observed
            .get(ownedKey(version))
            ?.flatMap((file) => (file.tracks ? [file.tracks] : []));

          return read?.length
            ? {
                ...version,
                observed: {
                  files: read.length,
                  audio: [...new Set(read.flatMap((file) => file.audio))],
                  subtitles: [...new Set(read.flatMap((file) => file.subtitles))],
                },
              }
            : version;
        }),
      };
    });
  },
  search: async ({ language, query, owners }) => {
    speaking(language);
    const { index } = await catalogueOf(owners, language);

    const matches = (kind: TitleKind) =>
      search(index, kind, query, aliases).map((title) => named(title, language));

    return { movies: matches("movie"), series: matches("series") };
  },
  searchKind: async ({ language, kind, query, limit, owners, ...asked }) => {
    speaking(language);
    const { filters, files = [] } = asked;
    // What was watched comes from the lists too: with those lost, no match would be a false answer.
    const found = await catalogueOf(owners, language, filters?.watched !== undefined);

    const page = searchPage(
      found.index,
      kind,
      query,
      aliases,
      limit,
      filters ? { filters, files: filterFiles(found, kind, files, asked) } : undefined,
    );

    return {
      ...page,
      titles: page.titles.map((title) => named(title, language)),
    };
  },
  filterOptions: async ({ owners, language, kind, files, adults }) => {
    const found = await catalogueOf(owners, language);
    // Choices need version hints and observed tracks, not metadata decoration or collection order.
    const indexed = kindOf(found.index, kind).titles;

    const titles = (adults ? indexed : indexed.filter((title) => !title.adult)).map((title) => {
      const genres = genresFor(title);

      return genres ? { ...title, genres } : title;
    });

    return filterOptions(titles, filterFiles(found, kind, files));
  },
  rows: async ({ language, kind, tab, like, owners }) => {
    speaking(language);

    return collectionRows(
      collectionsOf(await catalogueOf(owners, language, true), kind),
      tab,
      like ?? null,
    );
  },
  recommendations: async ({ owners, language, seeds }) => {
    const found = await catalogueOf(owners, language);

    const recent = seeds.slice(0, 32).flatMap(({ kind, version }) => {
      const title = kindOf(found.index, kind).byId.get(ownedKey(version));

      return title && !title.adult ? [{ kind, key: title.key, version }] : [];
    });

    // Read once for the whole request: what TMDB said of a title can expire while it runs.
    const listed = new Map<TitleKind, readonly Title[]>();

    const titlesOf = (kind: TitleKind) => {
      const titles = listed.get(kind) ?? collectionsOf(found, kind).list("all");
      listed.set(kind, titles);

      return titles;
    };

    const excluded = new Set(recent.map(({ key }) => key));
    const used = new Set<string>();
    const results: HomeRecommendation[] = [];

    for (const { kind, key, version } of recent) {
      if (used.has(key)) continue;
      used.add(key);
      const source = relatedSourceOf(found, kind, version, titlesOf(kind));

      if (!source) continue;
      let contributed = 0;

      for (const { title, reason } of relatedTitles(source).titles) {
        if (excluded.has(title.key)) continue;
        excluded.add(title.key);
        results.push({ title, reason, seed: source.opened.title });

        if (results.length === 12) return results;

        if (++contributed === 4) break;
      }

      if (used.size === 3) break;
    }

    return results;
  },
  related: async ({ language, kind, version, owners, metadata: about }) => {
    const found = await catalogueOf(owners, language);
    const titles = collectionsOf(found, kind).list("all");
    const source = relatedSourceOf(found, kind, version, titles);

    if (!source) return { basis: null, titles: [] };

    return relatedTitles(
      about
        ? {
            ...source,
            opened: { ...source.opened, genres: about.genres, originalLanguage: about.language },
          }
        : source,
    );
  },
  linked: async ({ language, titles, owners }) => {
    speaking(language);
    const found = await catalogueOf(owners, language);

    return linkedTitles(found.index, titles).map((title) => named(title, language));
  },
  tiles: async ({ language, kind, of, owners }) => {
    speaking(language);
    const made = collectionsOf(await catalogueOf(owners, language, true), kind);

    return of === "genres"
      ? made.genres().map((genre) => ({
          id: `genre:${genre.name}` as const,
          name: genre.name,
          count: genre.count,
          artworkUrl: genre.artwork,
        }))
      : made.services().map((service) => ({
          id: `service:${service.id}` as const,
          name: service.name,
          count: service.count,
          artworkUrl: service.artwork,
        }));
  },
  collection: async ({ language, kind, id, sort, offset, limit, owners, ...asked }) => {
    speaking(language);
    const { filters, files = [] } = asked;
    const found = await catalogueOf(owners, language, true);
    const made = collectionsOf(found, kind);
    const unfiltered = made.list(id, sort);

    const titles = filters
      ? filterTitles(
          unfiltered,
          filters,
          filterFiles(found, kind, files, asked),
          (version) => id !== "4k" || version.tags.some((tag) => tag === "4K" || tag === "UHD"),
        )
      : unfiltered;

    return {
      name: made.name(id) ?? "",
      total: titles.length,
      titles: titles.slice(offset, offset + limit),
      ...defined({ unfiltered: filters ? unfiltered.length : undefined }),
    };
  },
  saved: async ({ language, adults: shown, members, sort, offset, limit, owners }) => {
    speaking(language);
    const found = await catalogueOf(owners, language);
    /** The subscriptions whose lists were there to look in. */
    const held = new Set(found.members.map((each) => each.subscriptionId));

    const saved = entriesOf(members).flatMap((entry) => {
      const [first] = entry;

      if (!first) return [];
      const listed = listedAs(found.index, entry);
      const title = listed ? named(listed, language) : null;

      // A restricted read cannot trust fallback facts saved under a former, wider version group.
      if (owners.some((owner) => owner.approved !== undefined) && !title) return [];

      // For adults as the lists say now, or as they last said of a title they hold no more.
      if (!shown && (title?.adult ?? first.adult)) return [];

      return [{ first, entry, title, name: title?.title ?? first.name }];
    });

    const newest = (a: (typeof saved)[number], b: (typeof saved)[number]) =>
      savedFirst(b.first, a.first);

    saved.sort(
      sort === "title" ? (a, b) => byName.compare(a.name, b.name) || newest(a, b) : newest,
    );

    return {
      total: saved.length,
      entries: saved.slice(offset, offset + limit).map(({ first, entry, title }) => {
        const { subscriptionId, id, kind, name, year, savedAt } = first;
        const saving = new Set(entry.map((member) => member.subscriptionId));

        const sources = owners.flatMap((owner) =>
          saving.has(owner.subscriptionId) ? [owner.subscriptionId] : [],
        );

        return {
          subscriptionId,
          id,
          kind,
          name,
          year,
          savedAt,
          title,
          artworkUrl: title ? null : artworkOf(first),
          sources,
          listed: sources.every((source) => held.has(source)),
        };
      }),
    };
  },
  savedFacts: async ({ language, subscriptionId, entries, owners }) => {
    speaking(language);
    const { index, members } = await catalogueOf(owners, language);

    if (!members.some((each) => each.subscriptionId === subscriptionId)) return null;

    // Each title once, however many entries turn out to be it.
    const titles = new Set(
      entries.flatMap((entry) => titleOf(index, { ...entry, subscriptionId }) ?? []),
    );

    return [...titles].flatMap((title) => {
      const facts = factsOf(named(title, language), subscriptionId);

      // A title only another subscription lists now leaves what this one saved as it was.
      return facts.versionIds.length > 0 ? [facts] : [];
    });
  },
  container: async ({ id, ...owner }) => {
    const found = await current(owner);
    const movie = found?.catalogue.movies.find((movie) => movie.id === id);

    return movie?.container
      ? { container: movie.container, listingKey: listedFileKey("movie", movie) }
      : null;
  },
  forget: async (owner) => {
    const { subscriptionId } = owner;
    refreshing.get(subscriptionId)?.abort.abort();
    refreshing.delete(subscriptionId);
    fetched.delete(subscriptionId);
    reading.delete(subscriptionId);
    readings.delete(subscriptionId);
    loaded.delete(subscriptionId);
    unsaved.delete(subscriptionId);

    for (const list of ["movies", "series"]) emptyBefore.delete(`${subscriptionId}:${list}`);
    // Its titles aren't wanted any more, unless another subscription lists them too.
    metadata.want(wanted(), viewerLanguage);
    await writing;
    await Promise.all([removeFile(cachePath(owner)), removeFile(legacyCachePath(owner))]);

    return null;
  },
  flush: async () => {
    await Promise.all([save(), metadata.close()]);

    return null;
  },
};

function run<M extends WorkerMethod>(request: {
  readonly method: M;
  readonly args: WorkerCalls[M]["args"];
}) {
  return handlers[request.method](request.args);
}

parentPort?.on("message", (request: WorkerRequest) => {
  setLanguage(request.interfaceLanguage);

  run(request).then(
    (value) => parentPort?.postMessage({ id: request.id, ok: true, value }),
    (cause: unknown) =>
      parentPort?.postMessage({ id: request.id, ok: false, error: appError(cause) }),
  );
});
