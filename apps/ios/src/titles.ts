import { TMDB_REFRESH_MS } from "@mrstreamer/core/metadata/policy";
import { AppFailure, type AppError } from "@mrstreamer/contracts/errors";
import type {
  CollectionTile,
  EpisodeDetails,
  Season,
  Title,
  TitleDetails,
  TitleKind,
  TitleRef,
} from "@mrstreamer/contracts/ondemand";
import { ownedId, ownedKey, sameOwned, type OwnedId } from "@mrstreamer/contracts/subscription";
import { metadataStore, type MetadataStatus } from "@mrstreamer/core/metadata/store";
import {
  tmdb,
  TmdbError,
  type EpisodeAbout,
  type TitleAbout,
  type Tmdb,
  type TmdbKind,
} from "@mrstreamer/core/metadata/tmdb";
import {
  byIds,
  indexSteps,
  kindOf,
  narrowingPageSteps,
  type IndexedCatalogue,
  type SearchMatches,
} from "@mrstreamer/core/ondemand/catalogue";
import {
  collectionSteps,
  rowIds,
  type Collections,
  type CollectionSource,
} from "@mrstreamer/core/ondemand/collections";
import { movieDetails, seasonEpisodes, seriesDetails } from "@mrstreamer/core/ondemand/details";
import type { FilterFile, FilterFiles } from "@mrstreamer/core/ondemand/filters";
import type { OnDemandCatalogue, ProviderDetails, ProviderFile } from "@mrstreamer/core/provider";
import { pacer, type Steps } from "@mrstreamer/core/steps";
import { File, Paths } from "expo-file-system";
import { useEffect, useSyncExternalStore } from "react";
import {
  accountChanges,
  members,
  onReadingSaved,
  onRoster,
  onSavable,
  readingSaved,
  savable,
  shownOf,
  type Member,
} from "./account.ts";
import {
  readAbout,
  readFiles,
  readSeason,
  readTitle,
  writeAbout,
  writeFiles,
  writeSeason,
  writeTitle,
  type Saved,
  type SavedFile,
} from "./details-cache.ts";
import { inTasks } from "./library.ts";
import type { ObservedFileTracks } from "./media-policy.ts";
import { effectiveTitleLanguage, onMediaPreferences } from "./media-preferences.ts";
import { currentSource, sourceOf, type Source } from "./sources.ts";
import { store, useStore } from "./store.ts";
import { titlePolicy } from "./content-policy.ts";
import { serveViewing } from "./viewing.ts";
import { alignWatchlist, serveWatchlist } from "./watchlist.ts";
import { defined } from "@mrstreamer/core/defined";

// The movie and series catalogue of every saved subscription together, as the desktop builds it:
// each provider's lists, which account.ts loads, indexed by core as one (names, versions gathered
// by TMDB id across subscriptions and never by name, the version that suits the viewer's language
// first), the collections Movies and Series show, search, and details with seasons and episodes,
// each read from the subscription that lists the version. TMDB's metadata comes from core's
// store; with no key at all, collections that need it are empty and details show the provider's
// facts. account.ts gives a subscription's lists saved on the phone at launch as it gives its
// provider's (catalogue-cache.ts).
//
// Details opened are saved on the phone too (details-cache.ts) and show again after a restart:
// a provider's facts of a title without asking while they are fresher than a day and the lists
// they came with still show, else while it is asked, staying when it doesn't answer; TMDB's about
// of a title and of a season likewise for 150 days, a day when TMDB didn't know it. A TMDB failure
// is asked again at the next open, and a slow TMDB never holds the provider's facts back. Nothing
// of a login replaced or removed since shows (`underLogin`). Saved facts are for display only:
// where a title streams from is asked of its provider under its current login.
//
// Collections are made here, in short tasks, never while a screen draws. What screens read of the
// lists is one view (`shown`): the index with each kind's collections made of it, so no read and
// no listener sees one without the other. Lists that come again, as when a subscription's lists
// load again after a launch, are indexed and their collections made while the view before them
// shows, which they then replace in one change. TMDB's metadata changing what collections show has
// a kind's made again for the lists that show, those before showing meanwhile. A subscription
// that no longer lists any titles, as once it is removed, takes the view with it at once: what
// the others list shows again once it is indexed without it.
//
// It alone keeps what playback found in a file: the languages of its tracks (`titleFile`'s
// `observed`), saved per subscription beside the details (details-cache.ts). Browse's filters
// read them (`filterFilesOf`) only while the file is still the row the lists show: a movie's
// listed name and file type, an episode's in this run's answer for its series, asked under the
// lists that show now, and only while its login may keep them (`savable`): from the moment a new
// password starts deleting them, until a deletion that fails gives them back. Anything else is
// unknown, never absent.

export type TitleLists =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly index: IndexedCatalogue }
  | { readonly kind: "failed"; readonly error: AppError };

type Unlisted = Exclude<TitleLists, { readonly kind: "ready" }>;

/** One subscription's lists, as `indexSteps` takes them. */
interface Listed {
  readonly subscriptionId: string;
  readonly catalogue: OnDemandCatalogue;
}

/** A kind's collections, and the lists and metadata version they were made of. */
interface Made {
  readonly index: IndexedCatalogue;
  readonly version: number;
  readonly collections: Collections;
  readonly epoch: number;
}

/**
 * What screens read of the lists, changed as one: lists that show come with both kinds'
 * collections made of their index, and the subscriptions' lists the index was made of.
 */
type Shown =
  | { readonly lists: Unlisted; readonly made: null }
  | {
      readonly lists: Extract<TitleLists, { readonly kind: "ready" }>;
      readonly made: { readonly movie: Made; readonly series: Made };
      readonly listed: readonly Listed[];
    };

const shown = store<Shown>({ lists: { kind: "idle" }, made: null });

/** Rises whenever TMDB's metadata changes what lists show. */
const metadataVersion = store(0);
const metadataStatus = store<MetadataStatus | null>(null);

/**
 * How long the last read of the lists took: fetched and read, then indexed, from start to finish
 * of the tasks that did it. Milliseconds; lists saved on the phone count as none fetched.
 */
const timings = store<{ readonly fetched: number; readonly indexed: number } | null>(null);

/** The lists as they stand, for owners outside React. */
export const titleLists = (): TitleLists => shown.get().lists;
export const useTitleLists = () => useSyncExternalStore(shown.subscribe, titleLists);

/** Calls `listener` whenever the lists change, their collections already made of them. */
export function onTitleLists(listener: () => void): () => void {
  let last = titleLists();

  return shown.subscribe(() => {
    if (titleLists() === last) return;
    last = titleLists();
    listener();
  });
}

/**
 * The index of the lists that show, for a request about subscription `id`'s titles that doesn't
 * draw, such as a title's file, a download's details or the viewing record's series: at once
 * while the lists that show hold `id`'s, or `id` has none to give them. While `id`'s lists are
 * still to join them, as while a launch reads its saved lists or they are indexed with the
 * others', or after another subscription's removal, once they do. Rejects at once with
 * `signal`'s reason once it aborts. While no lists show, it rejects too when `id` can't have its
 * titles listed: no longer saved, not signed in, or with no lists, its failure when they failed;
 * once some show, such a lookup answers with those, which don't hold `id`'s titles.
 */
export function listedIndex(id: string, signal: AbortSignal): Promise<IndexedCatalogue> {
  return new Promise((resolve, reject) => {
    const done = (answer: () => void) => {
      for (const stop of stops.splice(0)) stop();
      signal.removeEventListener("abort", settle);
      answer();
    };

    const settle = () => {
      if (signal.aborted) return done(() => reject(signal.reason));
      const now = shown.get();
      const member = members().find((each) => each.entry.id === id);

      const coming =
        member !== undefined &&
        currentSource(id) !== undefined &&
        (shownOf(member.titles) !== null || readingSaved("titles", id));

      if (now.made && (!coming || now.listed.some((each) => each.subscriptionId === id))) {
        const { index } = now.lists;

        return done(() => resolve(index));
      }

      if (!member) return done(() => reject(new AppFailure({ kind: "no-subscription" })));

      if (!currentSource(id)) {
        return done(() => reject(new AppFailure({ kind: "needs-secret", subscriptionId: id })));
      }

      if (coming) return;

      const error: AppError =
        member.titles.kind === "failed" ? member.titles.error : { kind: "no-subscription" };

      done(() => reject(new AppFailure(error)));
    };

    const stops = [shown.subscribe(settle), onRoster(settle), onReadingSaved(settle)];
    signal.addEventListener("abort", settle);
    settle();
  });
}

export const useMetadataVersion = () => useStore(metadataVersion);
export const useTitleTimings = () => useStore(timings);

const locale = new Intl.Locale(Intl.DateTimeFormat().resolvedOptions().locale);

/** The viewer's language, which version of a title shows first and which names TMDB gives. */
export let language: string = effectiveTitleLanguage();

/** A-B-A is three distinct runs, even when the language string agrees again. */
let languageEpoch = 0;

interface ReadingLanguage {
  readonly language: string;
  readonly epoch: number;
}

const readingLanguage = (): ReadingLanguage => ({ language, epoch: languageEpoch });
const currentLanguage = (reading: ReadingLanguage) => reading.epoch === languageEpoch;

/** Internal handback to detailsOf's latest-language loop, including underLogin retries. */
const retiredLanguage = Symbol("retired title language");
const region = locale.region ?? "US";

// TMDB is asked with the viewer's own key, kept in the Keychain, else the app's built-in one
// (EXPO_PUBLIC_TMDB_KEY). Nothing is asked until the Keychain answered which. A key TMDB refused
// stops fetching until the key changes; changing it starts metadata again with the new one.

const BUILT_IN_KEY = process.env.EXPO_PUBLIC_TMDB_KEY ?? "";

/** A test server that answers like TMDB, for the fixture panel. */
const TMDB_API = process.env.EXPO_PUBLIC_TMDB_API;

/** The viewer's own TMDB key's Keychain id. */
const TMDB_KEY_ID = "metadata.tmdb";

/** Whose key TMDB is asked with: the viewer's, the app's, or none. */
export type TmdbKeyOwner = "yours" | "app" | "none";

/** The key's owner; null until the Keychain answered whether the viewer saved one. */
const tmdbKey = store<TmdbKeyOwner | null>(null);

/**
 * How TMDB stands, for Settings and diagnostics: whose key it is asked with, and whether it
 * refused that key, stopped answering before every listed title had an answer, is still asking,
 * or answered them all; `unlinked` once the lists show and none of their titles has a TMDB id. `known` counts the titles TMDB answered for, those it doesn't know too.
 */
export type MetadataStanding =
  /** The Keychain hasn't said yet whether the viewer saved a key. */
  | { readonly kind: "reading" }
  | { readonly kind: "no-key" }
  | {
      readonly kind: "waiting" | "unlinked" | "refused" | "unavailable" | "fetching" | "answered";
      readonly key: Exclude<TmdbKeyOwner, "none">;
      readonly known: number;
      readonly wanted: number;
    };

function standingOf(
  key: TmdbKeyOwner | null,
  status: MetadataStatus | null,
  listed: boolean,
): MetadataStanding {
  if (key === null) return { kind: "reading" };

  if (key === "none") return { kind: "no-key" };
  const known = status?.known ?? 0;
  const wanted = status?.wanted ?? 0;

  const kind =
    !status || wanted === 0
      ? listed && status
        ? "unlinked"
        : "waiting"
      : status.refused
        ? "refused"
        : status.fetching
          ? "fetching"
          : known < wanted
            ? "unavailable"
            : "answered";

  return { kind, key, known, wanted };
}

export const metadataStanding = () =>
  standingOf(tmdbKey.get(), metadataStatus.get(), titleLists().kind === "ready");

export function useMetadataStanding(): MetadataStanding {
  useEffect(() => void readKey(), []);
  const listed = useTitleLists().kind === "ready";

  return standingOf(useStore(tmdbKey), useStore(metadataStatus), listed);
}

/** Null while the Keychain is read, and without any key: metadata answers from disk alone. */
let client: Tmdb | null = null;

const metadataFile = () => new File(Paths.cache, "tmdb.json");

/** A metadata store that fetches with `client` as it stands. Only the current one tells screens. */
function metadataOf() {
  const made = metadataStore({
    read: async () => {
      const file = metadataFile();

      return file.exists ? JSON.parse(await file.text()) : null;
    },
    write: async (contents) => {
      const file = metadataFile();

      if (!file.exists) file.create();
      await file.write(JSON.stringify(contents));
    },
    get client() {
      return client;
    },
    region,
    onChange: ({ content }) => {
      if (metadata !== made) return;

      if (content) {
        metadataVersion.set((version) => version + 1);
        collect("movie");
        collect("series");
      }

      metadataStatus.set(made.status());
    },
  });

  return made;
}

let metadata = metadataOf();

/** Asks TMDB again for the titles it hasn't answered, as when the key or network came back. */
export function retryMetadata() {
  const now = shown.get();

  if (now.lists.kind === "ready") metadata.want(wantedOf(now.lists.index), language);
  metadataStatus.set(metadata.status());
}

/** The last key change, which each waits for: one store is closed before the next starts. */
let keying: Promise<void> = Promise.resolve();

/** Whether TMDB was given its first key, or none: each later one starts metadata again. */
let keyed = false;

/** Key changes asked for, and the last whose client asks TMDB now: they differ during one. */
let keyChanges = 0;
let keyInstalled = 0;

/**
 * Whether a details answer asked with `asking` may be saved: it is still the client and no key
 * change is under way, so none asked with a key on its way out is kept.
 */
const savesWith = (asking: Tmdb | null) => client === asking && keyInstalled === keyChanges;

/**
 * Asks TMDB with the viewer's key `yours` from now on, else the app's when it is empty. After the
 * first, a store that may have stopped on a refused key is closed, after its answers are written,
 * and a new one starts with the key; details' answers asked with the old key are let go, and those
 * still on their way are never saved (`savesWith`).
 */
function askWith(yours: string) {
  const key = yours || BUILT_IN_KEY;
  const fresh = keyed;
  const change = ++keyChanges;
  keyed = true;
  // One change that failed doesn't stop the next.
  keying = keying
    .catch(() => undefined)
    .then(async () => {
      if (fresh) {
        // A last write that fails loses only answers TMDB can give again: the key changes anyway.
        await metadata.close().catch(() => undefined);
        metadata = metadataOf();
      }

      client = key ? tmdb({ key, ...defined({ api: TMDB_API || undefined }) }) : null;
      keyInstalled = change;

      // Only now, so details asked with the old client while the store closed are let go too.
      if (fresh) {
        abouts.clear();
        seasons.clear();
      }

      tmdbKey.set(yours ? "yours" : key ? "app" : "none");

      // Details and collections are read again, for TMDB's part to follow the key, once the new
      // store has read what was saved.
      if (fresh) {
        await metadata.flush().catch(() => undefined);
        metadataVersion.set((version) => version + 1);
      }

      retryMetadata();
    });

  return keying;
}

let keyRead: Promise<void> | null = null;

/** The Keychain, loaded when first needed: nothing native is touched as this module loads. */
const secrets = () => import("./secrets.ts").then(({ keychainSecrets }) => keychainSecrets);

/**
 * Reads which key TMDB is asked with the first time there is something to ask it or Settings
 * shows it, so a Demo, whose titles TMDB doesn't know, touches the Keychain only from Settings.
 * The viewer's key, else the app's; while the Keychain won't answer, as when it is locked, the
 * app's, and it is read again the next time, so a saved key is found once it answers.
 */
const readKey = () =>
  (keyRead ??= secrets()
    .then((keychain) => keychain.read(TMDB_KEY_ID))
    .then(
      // Otherwise the key stands as asked, once that ask is done.
      (yours) => (yours || !keyed ? askWith(yours ?? "") : keying),
      () => {
        keyRead = null;

        return keyed ? keying : askWith("");
      },
    ));

/**
 * Saves `key` as the viewer's own TMDB key and asks TMDB with it. Throws `keychain-refused` when
 * the Keychain won't keep it, the key before it still in use.
 */
export async function saveTmdbKey(key: string) {
  const trimmed = key.trim();

  if (!trimmed || trimmed.length > 4096) throw new AppFailure({ kind: "keychain-refused" });
  await readKey();
  await (await secrets()).write(TMDB_KEY_ID, trimmed);
  // The Keychain answered: it needn't be read again, as after a read it refused.
  keyRead = askWith(trimmed);
  await keyRead;
}

/**
 * Removes the viewer's TMDB key: the app's own is asked with again, if it has one. Throws
 * `keychain-refused` while the Keychain may still hold it, the key still in use.
 */
export async function removeTmdbKey() {
  await readKey();
  const keychain = await secrets();

  try {
    await keychain.remove(TMDB_KEY_ID);
  } catch (cause) {
    // A removal can fail once the key is gone, writing the index of ids: it is removed all the same.
    if ((await keychain.read(TMDB_KEY_ID).catch(() => undefined)) !== null) throw cause;
  }

  keyRead = askWith("");
  await keyRead;
}

/** The lists the index was made of, or is being made of. */
let indexed: readonly Listed[] = [];
let indexedEpoch = -1;
let indexing: AbortController | null = null;

/**
 * Whether saved titles a launch reads wait for each other to be indexed together (`relist`): until
 * the app opens (startup.ts), however long a read takes; from then on lists are indexed as they
 * show, one read later joining those indexed before it.
 */
let batching = true;

/** Ends the launch's batch: the lists that show are indexed now, without reads still under way. */
export function endLaunchBatch() {
  if (!batching) return;
  batching = false;
  relist();
}

const sameLists = (a: readonly Listed[], b: readonly Listed[]) =>
  a.length === b.length &&
  a.every(
    (each, at) =>
      each.subscriptionId === b[at]?.subscriptionId && each.catalogue === b[at]?.catalogue,
  );

/**
 * What the lists are while no subscription has any: loading while one may still bring some, else
 * why the first that can't failed, a password the Keychain lost included.
 */
function standing(all: readonly Member[]): Unlisted {
  if (all.length === 0) return { kind: "idle" };

  const waiting = all.some(
    (member) =>
      member.titles.kind === "loading" || (member.titles.kind === "idle" && !member.needsSecret),
  );

  const stuck = all.find((member) => member.titles.kind === "failed" || member.needsSecret);

  if (waiting || !stuck) return { kind: "loading" };

  return {
    kind: "failed",
    error:
      stuck.titles.kind === "failed"
        ? stuck.titles.error
        : { kind: "needs-secret", subscriptionId: stuck.entry.id },
  };
}

/** Each subscription's lists that show, in the roster's order. */
const listedOf = (all: readonly Member[]): Listed[] =>
  all.flatMap((member) => {
    const catalogue = shownOf(member.titles);

    return catalogue ? [{ subscriptionId: member.entry.id, catalogue }] : [];
  });

/**
 * Whether the lists that show, with their collections, were indexed of every subscription's lists
 * that show: none still to come.
 */
export function titlesWorkedOut(): boolean {
  const listed = listedOf(members());
  const now = shown.get();

  return (
    listed.length === 0 ||
    (now.made !== null && now.made.movie.epoch === languageEpoch && sameLists(now.listed, listed))
  );
}

/**
 * Indexes the lists of every subscription that has them, whenever one's change: those that
 * failed or load again keep what they had. Until one has lists, the state says whether any is
 * still loading or why they failed, after every change of the subscriptions. A subscription the
 * lists that show were made of and that lists none now takes them with it at once. While a launch
 * still establishes saved titles, including pending launch passwords (`readingSaved`), until
 * the app opens (`batching`), nothing is indexed, so they are indexed once.
 */
function relist() {
  const all = members();
  const listed = listedOf(all);
  const now = shown.get();

  const gone =
    now.made !== null &&
    now.listed.some((each) => !listed.some((that) => that.subscriptionId === each.subscriptionId));

  const restricted =
    now.made !== null &&
    listed.some((next) => {
      const before = now.listed.find((each) => each.subscriptionId === next.subscriptionId);

      if (!before || before.catalogue === next.catalogue) return false;

      return (["movie", "series"] as const).some((kind) =>
        [...titlePolicy(next.catalogue)[kind]].some(
          (id) =>
            titlePolicy(before.catalogue).known[kind].has(id) &&
            !titlePolicy(before.catalogue)[kind].has(id),
        ),
      );
    });

  // Retain recognised saved references as soon as raw lists arrive, even if indexing is replaced,
  // while keeping the finished index when unchanged lists return early below.
  const currentIndex =
    !gone &&
    !restricted &&
    now.lists.kind === "ready" &&
    now.made !== null &&
    now.made.movie.epoch === languageEpoch &&
    sameLists(now.listed, listed)
      ? now.lists.index
      : null;

  alignWatchlist(currentIndex, listed);

  if (listed.length === 0) {
    if (indexed.length > 0) {
      indexed = [];
      indexing?.abort();
      indexing = null;
      metadata.want([]);
    }

    const next = standing(all);

    const same =
      now.lists.kind === next.kind &&
      (now.lists.kind !== "failed" || (next.kind === "failed" && now.lists.error === next.error));

    if (!same) shown.set({ lists: next, made: null });

    return;
  }

  if (gone || restricted) shown.set({ lists: { kind: "loading" }, made: null });
  else if (indexedEpoch === languageEpoch && sameLists(listed, indexed)) return;

  // Pending launch passwords reserve their possible title reads too. Those already read wait
  // for them until the app opens, including its deadline; late answers join normally after that.
  if (batching && readingSaved("titles")) {
    indexed = [];
    indexing?.abort();
    indexing = null;

    return;
  }

  indexed = listed;
  indexedEpoch = languageEpoch;
  indexing?.abort();
  const controller = new AbortController();
  indexing = controller;
  void index(listed, controller.signal, readingLanguage());
}

async function index(listed: readonly Listed[], signal: AbortSignal, reading: ReadingLanguage) {
  // Both kinds are indexed a few slices per task after the lists arrive; what showed before stays
  // until the new index and its collections finish, and screens never index while drawing.
  const wanted = () => !signal.aborted && currentLanguage(reading);
  const started = Date.now();

  const permitted = listed.map((each) => ({
    ...each,
    catalogue: titlePolicy(each.catalogue).catalogue,
  }));

  const index = await inTasks(indexSteps(permitted, reading.language), wanted);

  if (!index) return;
  const took = Date.now() - started;
  const version = metadataVersion.get();
  const movie = await make("movie", index, version, wanted, reading);
  const series = movie && (await make("series", index, version, wanted, reading));

  if (!movie || !series || !wanted()) return;

  const fetched = Math.max(
    0,
    ...members().map((member) => (member.titles.kind === "ready" ? (member.titles.took ?? 0) : 0)),
  );

  timings.set({ fetched, indexed: took });
  shown.set({ lists: { kind: "ready", index }, made: { movie, series }, listed });
  // Again if TMDB's metadata changed what they show while they were made.
  collect("movie");
  collect("series");
  alignWatchlist(index, listed);
  // TMDB's metadata for what is listed, the newest first, once the lists show.
  setTimeout(() => {
    if (!wanted()) return;
    const titles = wantedOf(index);

    if (titles.length > 0) void readKey();
    metadata.want(titles, reading.language);
    // Wanting nothing starts no run that would say so: the status says it here.
    metadataStatus.set(metadata.status());
  }, 0);
}

const tmdbKind = (kind: TitleKind): TmdbKind => (kind === "movie" ? "movie" : "tv");

function wantedOf(index: IndexedCatalogue) {
  return (["movie", "series"] as const).flatMap((kind) =>
    kindOf(index, kind).titles.flatMap((title) =>
      title.tmdbId && !title.adult
        ? [{ kind: tmdbKind(kind), tmdbId: title.tmdbId, addedAt: title.addedAt ?? 0 }]
        : [],
    ),
  );
}

/** Each kind whose collections are being made again for the lists that show, for which lists. */
const making = new Map<TitleKind, IndexedCatalogue>();

/**
 * The collections of `kind` for the lists that show, as TMDB's metadata stood when they were made:
 * null while no lists show. `reads` are what the screen reads them by besides (`useHolding`).
 */
export function useCollections(
  kind: TitleKind,
  reads: readonly unknown[] = [],
): Collections | null {
  const kept = useSyncExternalStore(shown.subscribe, () => shown.get().made?.[kind] ?? null);
  useHolding(kind, [kept, ...reads]);

  return kept?.collections ?? null;
}

/**
 * A tile may open only while its rendered collections, source login and provider lists still
 * stand. A refresh awaiting indexing cancels the old tap, even before React renders again.
 */
export function collectionSelection(kind: TitleKind, collections: Collections) {
  const snapshot = shown.get();

  const sources = new Map(
    snapshot.made
      ? snapshot.listed.map(({ subscriptionId }) => [subscriptionId, currentSource(subscriptionId)])
      : [],
  );

  return (title: Title): boolean => {
    const source = sources.get(title.subscriptionId);
    const now = shown.get();

    const listed = snapshot.made
      ? kindOf(snapshot.lists.index, kind).byId.get(ownedKey(title))
      : null;

    return (
      now.made?.[kind].collections === collections &&
      snapshot.made !== null &&
      sameLists(snapshot.listed, listedOf(members())) &&
      source !== undefined &&
      currentSource(title.subscriptionId) === source &&
      listed?.key === title.key
    );
  };
}

/** Whether the published collections have usable titles, without requesting new collections. */
export function useHasTitles(...kinds: readonly TitleKind[]): boolean {
  return useSyncExternalStore(shown.subscribe, () =>
    kinds.some((kind) => (shown.get().made?.[kind].collections.size("all") ?? 0) > 0),
  );
}

/**
 * Has `kind`'s collections made again if time has moved past what they hold (`collect`), as the
 * screen opens and whenever one of `reads` changes: what it reads them by, such as the title For
 * you is led by or the collection it shows. The last made show meanwhile. `reads` keeps its
 * length at each call.
 */
export function useHolding(kind: TitleKind, reads: readonly unknown[]): void {
  useEffect(() => collect(kind), [kind, ...reads]);
}

/** `useCollections` for owners outside React. */
export function collectionsOf(kind: TitleKind): Collections | null {
  collect(kind);

  return shown.get().made?.[kind].collections ?? null;
}

/**
 * Makes `kind`'s collections again for the lists that show, unless those that show are of the
 * metadata as it stands and still hold now: no title has passed New's 7 or 30 days, no metadata
 * they were made with has expired, the year hasn't turned and the clock hasn't gone back
 * (`validAt`). While some are being made for these lists nothing else starts, so however often
 * TMDB's metadata changes they are made; once they are, this runs again and makes the latest, or
 * again if time passed what they hold while they were made. They show only while their lists do.
 */
function collect(kind: TitleKind) {
  const now = shown.get();

  if (!now.made || now.made[kind].epoch !== languageEpoch) return;
  const { index } = now.lists;
  const kept = now.made[kind];
  const current = kept.version === metadataVersion.get() && kept.collections.validAt(Date.now());

  if (current || making.get(kind) === index) return;
  making.set(kind, index);
  void remake(kind, index);
}

/** Makes `kind`'s collections of `index` again, to show in place of those before while it shows. */
async function remake(kind: TitleKind, index: IndexedCatalogue) {
  const reading = readingLanguage();

  const shows = () => {
    const now = shown.get();

    return currentLanguage(reading) && now.made !== null && now.lists.index === index;
  };

  const made = await make(kind, index, metadataVersion.get(), shows, reading).finally(() => {
    if (making.get(kind) === index) making.delete(kind);
  });

  const now = shown.get();

  if (!made || !now.made || !shows()) return;
  const both = kind === "movie" ? { ...now.made, movie: made } : { ...now.made, series: made };
  shown.set({ ...now, made: both });
  collect(kind);
}

/**
 * `kind`'s collections of `index`, with TMDB's metadata as it stands, `version`: null once
 * `wanted` fails, which stops them at the next task.
 */
async function make(
  kind: TitleKind,
  index: IndexedCatalogue,
  version: number,
  wanted: () => boolean,
  reading: ReadingLanguage,
): Promise<Made | null> {
  // Collections are ranked and sorted a few slices per task so metadata updates don't block UI.
  const tk = tmdbKind(kind);

  const collections = await inTasks(
    madeSteps({
      kind,
      titles: kindOf(index, kind).titles,
      language: reading.language,
      metadata: (id) => metadata.get(tk, id),
      names: (id) => metadata.name(tk, id, reading.language),
      services: metadata.services(tk),
      expiresAt: (id) => metadata.expiresAt(tk, id),
      now: Date.now(),
    }),
    wanted,
  );

  return collections && { index, version, collections, epoch: reading.epoch };
}

/**
 * Collections with the lists Movies, Series and Home open on already sorted, a step each: All, 4K
 * and the rows of For you and New. Those of a genre, a service or titles like one are sorted when
 * first asked.
 */
function* madeSteps(source: CollectionSource): Steps<Collections> {
  const collections = yield* collectionSteps(source);
  yield;

  const opened = [
    "all" as const,
    "4k" as const,
    ...rowIds(collections, "for-you", null),
    ...rowIds(collections, "new", null),
  ];

  for (const id of opened) {
    yield;
    collections.list(id);
  }

  yield;
  collections.genres();

  return collections;
}

/** Genres or streaming services as tiles, most stocked first. */
export function tilesOf(made: Collections, of: "genres" | "services"): readonly CollectionTile[] {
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
}

/** How many titles of `kind` the lists hold: what search looks through. */
export const titleCount = (index: IndexedCatalogue, kind: TitleKind) =>
  kindOf(index, kind).titles.length;

/** Which of TMDB's names a search reads, and the time their age is judged at throughout. */
const namesNow = () => ({
  store: metadata,
  revision: metadata.revision(),
  language,
  at: Date.now(),
});

type Names = ReturnType<typeof namesNow>;

/**
 * Whether no title has a name at `now` that it lacked at `then`. Names that grow too old only go,
 * unless the clock is set back.
 */
const noNewNames = (then: Names, now: Names) =>
  then.store === now.store &&
  then.revision === now.revision &&
  then.language === now.language &&
  then.at <= now.at;

/** What one Search screen's last finished search of each kind matched, and by which names. */
export type KeptSearches = Map<
  TitleKind,
  { readonly matches: SearchMatches; readonly names: Names }
>;

/**
 * Titles of `kind` whose names hold every word of `query`, by any name TMDB gave them too: the
 * best `limit` of them, best first, and how many match in all. A larger `limit` over the same
 * index and metadata gives the same titles first, then the next best. A search that only narrows
 * the one in `kept` looks through its matches alone, while the lists and names are the same.
 * Works in slices that Search can cancel; one cancelled leaves `kept` as it was.
 */
export function* searchTitlesSteps(
  index: IndexedCatalogue,
  kind: TitleKind,
  query: string,
  limit: number,
  kept: KeptSearches = new Map(),
): Steps<{ readonly titles: Title[]; readonly total: number }> {
  const names = namesNow();
  const { language: viewerLanguage } = names;
  const tk = tmdbKind(kind);
  const last = kept.get(kind);

  const { matches, ...page } = yield* narrowingPageSteps(
    index,
    kind,
    query,
    last && noNewNames(last.names, names) ? last.matches : undefined,
    (title) => {
      if (!title.tmdbId) return "";
      const shown = metadata.name(tk, title.tmdbId, viewerLanguage, names.at);

      return {
        ...defined({ title: shown?.name, original: shown?.original }),
        names: metadata.searchAliases(tk, title.tmdbId, names.at),
      };
    },
    limit,
  );

  const titles: Title[] = [];
  const due = pacer();

  for (const title of page.titles) {
    if (due()) yield;
    titles.push(namedIn(title, viewerLanguage));
  }

  // Past the last pause, which one cancelled never gets to. A name that came meanwhile may be of
  // a title the search had passed.
  if (noNewNames(names, namesNow())) kept.set(kind, { matches, names });
  else kept.delete(kind);

  return { ...page, titles };
}

/** A title with TMDB's name for the viewer, once known, as collections show it. */
export function named(title: Title): Title {
  return namedIn(title, language);
}

function namedIn(title: Title, viewerLanguage: string): Title {
  if (!title.tmdbId) return title;
  const found = metadata.name(tmdbKind(title.kind), title.tmdbId, viewerLanguage);

  return found ? { ...title, title: found.name, originalTitle: found.original } : title;
}

/** The title a version belongs to, as the lists have it now, with TMDB's name once known. */
export function titleOf(
  index: IndexedCatalogue,
  kind: TitleKind,
  version: OwnedId,
): Title | undefined {
  const [found] = byIds(index, kind, [version]);

  return found && named(found);
}

/** How many answers of each sort below are kept in memory; the least recently used go first. */
const KEPT = 64;
const DAY = 24 * 60 * 60 * 1000;

/** A provider's saved facts younger than this show without asking again, while its lists stand. */
const PROVIDER_FRESH = DAY;

/** Retry a missing TMDB answer after a day; positive answers use the shared refresh policy. */
const MISSING_FRESH = DAY;

/** Keeps `value` as `key`'s, the most recently used, dropping the least recently used past KEPT. */
function keep<V>(map: Map<string, V>, key: string, value: V) {
  map.delete(key);
  map.set(key, value);

  for (const oldest of map.keys()) {
    if (map.size <= KEPT) return;
    map.delete(oldest);
  }
}

/** `key`'s value, now the most recently used. */
function used<V>(map: Map<string, V>, key: string): V | undefined {
  const found = map.get(key);

  if (found !== undefined) keep(map, key, found);

  return found;
}

interface Asked {
  readonly subscriptionId: string;
  readonly source: Source;
  readonly kind: TitleKind;
  /** The version asked about. */
  readonly id: string;
  readonly read: Promise<ProviderDetails>;
  /**
   * The subscription's lists that showed when it was asked: an answer counts for file facts only
   * while those are the lists that show. Never changed when the answer is used again.
   */
  readonly listing: OnDemandCatalogue | null;
  /** The answer, once it came. */
  value?: ProviderDetails;
}

/**
 * The provider's facts this run asked for, or is asking for, by login, kind and version. Only
 * these say where a title streams from: never a saved record. Those of a login replaced or removed
 * since go as the roster changes.
 */
const asked = new Map<string, Asked>();

/** When `id`'s movie and series lists came, while they show as loaded; null otherwise. */
function listedAt(id: string): number | null {
  const titles = members().find((member) => member.entry.id === id)?.titles;

  return titles?.kind === "ready" ? titles.fetchedAt : null;
}

const askedKey = (title: Title, source: Source) =>
  `${source.revision}|${title.kind}|${ownedKey(title)}`;

/**
 * The provider's facts of the version `title` names under `source`, asked once per sign-in: a
 * failed read is asked again next time. Saves the answer while its login may (`savable`).
 */
function askUnder(title: Title, source: Source): Promise<ProviderDetails> {
  const id = title.subscriptionId;
  const key = askedKey(title, source);
  const found = used(asked, key);

  if (found) return found.read;
  const listed = listedAt(id);
  const signal = AbortSignal.timeout(20_000);

  const read =
    title.kind === "movie"
      ? source.provider.movieDetails(title.id, signal)
      : source.provider.seriesDetails(title.id, signal);

  const listing = listedOf(members()).find((each) => each.subscriptionId === id)?.catalogue;

  const asking: Asked = {
    subscriptionId: id,
    source,
    kind: title.kind,
    id: title.id,
    read,
    listing: listing ?? null,
  };

  keep(asked, key, asking);
  factsChanged();
  read.then(
    (value) => {
      asking.value = value;

      if (asked.get(key) === asking) factsChanged();
      const saved = { at: Date.now(), listedAt: listed, value };
      void writeTitle(id, title.kind, title.id, saved, source, () => savable(id, source));
    },
    () => {
      if (asked.get(key) !== asking) return;
      asked.delete(key);
      factsChanged();
    },
  );

  return read;
}

/**
 * What `read` answers under `id`'s login, settled only while that login stands (`savable`).
 * Once it no longer does, `read` runs again under the login after it: the new password's, or the
 * same one when a change that would have replaced it failed; changes under way are waited for
 * first. Rejects once the subscription is removed, or when its login still doesn't stand after
 * every change, so nothing is read again under a login that can't answer.
 */
async function underLogin<A>(id: string, read: (source: Source) => Promise<A>): Promise<A> {
  let source = sourceOf(id);

  for (;;) {
    if (savable(id, source)) {
      try {
        const answer = await read(source);

        if (savable(id, source)) return answer;
      } catch (cause) {
        if (savable(id, source)) throw cause;
      }
    }

    if (currentSource(id) === source) await accountChanges();
    const next = sourceOf(id);

    if (next === source && !savable(id, source)) throw new AppFailure({ kind: "no-subscription" });
    source = next;
  }
}

/**
 * A title's details under `source`: the provider's facts of the version `title` names, with
 * TMDB's overview, cast and artwork when there is a key and TMDB knows the title. Saved facts
 * show at once through `show`, while `source` stands: this run's answer, or the saved one while it
 * is fresher than a day and its lists haven't come again since; else the provider is asked, the
 * saved facts showing meanwhile and staying when it fails. TMDB's answer is waited for only by
 * the result, with what it said before showing until then, and the result says where it stands.
 * Without `metadata` TMDB is neither asked nor waited for: the provider's facts are the result.
 */
async function detailsUnder(
  title: Title,
  source: Source,
  show: ((details: ShownDetails) => void) | undefined,
  reading: ReadingLanguage,
  metadata: boolean,
): Promise<ShownDetails> {
  if (!currentLanguage(reading)) throw retiredLanguage;
  const id = title.subscriptionId;
  const stands = () => savable(id, source);

  if (metadata && title.tmdbId) await readKey();
  // With no `show`, an answer this run already has makes the saved one no use. One still on its
  // way may fail, and the saved facts then stand in for it.
  const answered = !show && asked.get(askedKey(title, source))?.value;
  const saved = answered ? null : await readTitle(id, title.kind, title.id, source, stands);

  // Provider records belong to the source, not the presentation language. A retired
  // attempt must return before it can launch work or rejoin the current metadata map.
  if (!currentLanguage(reading) || !stands()) throw retiredLanguage;
  const about = metadata ? aboutOf(title, reading) : undefined;

  const shown = (raw: ProviderDetails, known: TitleAbout | null) =>
    title.kind === "movie"
      ? movieDetails(title, raw, known)
      : seriesDetails(title, raw, known, reading.language);

  const early = async (raw: ProviderDetails) => {
    const known = about && "now" in about ? await about.now : null;
    // Asking again only with a key to ask with; no TMDB id says so from the first.
    const since = about && "now" in about && client ? await about.asking : null;

    const standing = !(about && "now" in about)
      ? about
      : since === null
        ? undefined
        : ({ kind: "asking", savedAt: since } as const);

    if (show && stands() && currentLanguage(reading)) {
      show({ ...shown(raw, known), ...defined({ about: standing }) });
    }
  };

  const fresh = saved && Date.now() - saved.at < PROVIDER_FRESH && saved.listedAt === listedAt(id);

  const refresh =
    used(asked, askedKey(title, source))?.read ?? (fresh ? null : askUnder(title, source));

  if (saved) await early(saved.value);
  let raw = saved?.value;

  if (refresh) {
    try {
      raw = await refresh;
      await early(raw);
    } catch (cause) {
      if (!raw) throw cause;
    }
  }

  if (!raw) throw new AppFailure({ kind: "title-not-found", titleId: title.id });

  if (!about) return shown(raw, null);

  if (!("now" in about)) return { ...shown(raw, null), about };
  const told = await about.final;

  return { ...shown(raw, told.value), about: told.standing };
}

/**
 * A title's details, as `detailsUnder` reads them under its subscription's current login, read
 * again under a new password (`underLogin`). `show`, when given, has the facts already known
 * before the result: saved ones while the provider and TMDB are asked. Nothing of a login replaced
 * or removed since is shown or answered. `metadata: false` is for a caller that reads only the
 * listed title and its episodes: it answers once the provider has, and TMDB is never asked.
 */
export async function detailsOf(
  title: Title,
  show?: (details: ShownDetails) => void,
  { metadata = true }: { readonly metadata?: boolean } = {},
): Promise<ShownDetails> {
  if (title.adult) throw new AppFailure({ kind: "title-not-found", titleId: title.id });
  const check = () => admitTitle({ kind: title.kind, ...ownedId(title) });
  check();

  // A replaced language never answers through the old callback. A caller still waiting is
  // read again in the latest language, while login replacement keeps its existing authority.
  for (;;) {
    const reading = readingLanguage();

    try {
      const value = await underLogin(title.subscriptionId, (source) =>
        detailsUnder(
          title,
          source,
          show &&
            ((details) => {
              check();
              show(details);
            }),
          reading,
          metadata,
        ),
      );

      check();

      if (currentLanguage(reading)) return value;
    } catch (cause) {
      if (currentLanguage(reading)) throw cause;
    }
  }
}

/**
 * Where TMDB's part of a title's details stands, for details to say so: TMDB's answer, or why
 * the provider's facts show without it. Without a key, or when TMDB refused it or didn't answer,
 * what it said before shows while it is saved (`savedAt`, epoch milliseconds).
 */
export type AboutStanding =
  | { readonly kind: "tmdb" }
  /** The provider lists no TMDB id for the title. */
  | { readonly kind: "unlinked" }
  /** TMDB doesn't know the title. */
  | { readonly kind: "missing" }
  /** Neither the viewer nor the app has a TMDB key (`no-key`), TMDB refused it or didn't answer. */
  | { readonly kind: "no-key" | "refused" | "unavailable"; readonly savedAt: number | null }
  /** TMDB is asked again for an answer saved at `savedAt`, which shows meanwhile. */
  | { readonly kind: "asking"; readonly savedAt: number };

/** A title's details, and where TMDB's part of them stands once TMDB was waited for. */
export type ShownDetails = TitleDetails & { readonly about?: AboutStanding };

/** TMDB's answer to show, and where it stands. */
interface Told<A> {
  readonly value: A | null;
  readonly standing: AboutStanding;
}

/**
 * A TMDB answer: what is known without waiting for TMDB, `now`, and the answer to show in the
 * end, `final`. `now` is the saved one, of any age, until `final` settles; then `final`'s.
 */
interface Answer<A> {
  now: Promise<A | null>;
  /** When `now` was saved while it is too old and TMDB is asked again, else null. */
  asking: Promise<number | null>;
  readonly final: Promise<Told<A>>;
}

/**
 * `final` for a saved TMDB answer `kept`: itself while it is fresh, else TMDB's, which is saved,
 * as "missing" too. When TMDB doesn't answer, `kept`'s, or none: not `final`, so it is asked
 * again next time.
 */
async function fromTmdb<A>(
  kept: Saved<A | null> | null,
  answer: (signal: AbortSignal) => Promise<A>,
  write: (saved: Saved<A | null>) => Promise<void>,
): Promise<Told<A> & { readonly final: boolean }> {
  const told = (value: A | null): Told<A> => ({
    value,
    standing: value === null ? { kind: "missing" } : { kind: "tmdb" },
  });

  if (kept && Date.now() - kept.at < (kept.value === null ? MISSING_FRESH : TMDB_REFRESH_MS)) {
    return { ...told(kept.value), final: true };
  }

  try {
    const value = await answer(AbortSignal.timeout(20_000));
    void write({ at: Date.now(), value });

    return { ...told(value), final: true };
  } catch (cause) {
    if (!(cause instanceof TmdbError && cause.failure.kind === "missing")) {
      const shown = kept?.value ?? null;
      const refused = cause instanceof TmdbError && cause.failure.kind === "refused";

      return {
        value: shown,
        standing: {
          kind: cause === noKey ? "no-key" : refused ? "refused" : "unavailable",
          savedAt: shown === null ? null : (kept?.at ?? null),
        },
        final: false,
      };
    }

    void write({ at: Date.now(), value: null });

    return { ...told(null), final: true };
  }
}

/** Thrown in place of asking TMDB without a key: what it said before still shows. */
const noKey = Symbol("no TMDB key");

/** `key`'s TMDB answer, asked once until it is final (`fromTmdb`). */
function tmdbAnswer<A>(
  map: Map<string, Answer<A>>,
  key: string,
  saved: () => Promise<Saved<A | null> | null>,
  answer: (signal: AbortSignal) => Promise<A>,
  write: (saved: Saved<A | null>) => Promise<void>,
): Answer<A> {
  const found = used(map, key);

  if (found) return found;
  const kept = saved();

  const entry: Answer<A> = {
    now: kept.then((record) => record?.value ?? null),
    asking: kept.then((record) =>
      record && record.value !== null && Date.now() - record.at >= TMDB_REFRESH_MS
        ? record.at
        : null,
    ),
    final: kept
      .then((record) => fromTmdb(record, answer, write))
      .then(({ final, ...told }) => {
        if (final) {
          entry.now = Promise.resolve(told.value);
          entry.asking = Promise.resolve(null);
        } else if (map.get(key) === entry) map.delete(key);

        return told;
      }),
  };

  keep(map, key, entry);

  return entry;
}

/** What TMDB says of a title for the viewer, by kind, TMDB id and language. */
const abouts = new Map<string, Answer<TitleAbout>>();

/** TMDB's answer for `title`, or why there is none to ask for. */
function aboutOf(title: Title, reading: ReadingLanguage): Answer<TitleAbout> | AboutStanding {
  const { language } = reading;
  const { kind, tmdbId } = title;

  if (!tmdbId || title.adult) return { kind: "unlinked" };
  const asking = client;

  return tmdbAnswer(
    abouts,
    `${kind}|${tmdbId}|${language}`,
    () => readAbout(kind, tmdbId, language),
    (signal) => {
      if (!currentLanguage(reading)) throw retiredLanguage;

      if (!asking) throw noKey;

      return asking.about(tmdbKind(kind), tmdbId, language, signal);
    },
    (saved) =>
      currentLanguage(reading) && savesWith(asking)
        ? writeAbout(kind, tmdbId, language, saved)
        : Promise.resolve(),
  );
}

/**
 * What TMDB says of a season's episodes, by TMDB id, season and language. It is the same whichever
 * provider lists the series; the provider's episodes are those of the details read.
 */
const seasons = new Map<string, Answer<readonly EpisodeAbout[]>>();

/**
 * A season's episodes as its details list them, with TMDB's worked in where it answers. `show`,
 * when given, has them with what TMDB said before, while TMDB is asked. Rejects, showing nothing,
 * once the login the details were read under no longer stands: details of the login after it
 * bring their own season.
 */
export async function episodesOf(
  title: Title,
  season: Season,
  show?: (episodes: readonly EpisodeDetails[]) => void,
): Promise<readonly EpisodeDetails[]> {
  if (title.adult) throw new AppFailure({ kind: "title-not-found", titleId: title.id });
  const check = () => admitTitle({ kind: "series", ...ownedId(title) });
  check();
  const reading = readingLanguage();
  const { language } = reading;
  const { tmdbId } = title;
  const id = title.subscriptionId;
  const source = currentSource(id);
  const stands = () => source !== undefined && savable(id, source);

  if (tmdbId) await readKey();

  if (!tmdbId) return seasonEpisodes(season, []);
  const asking = client;
  const { number } = season;

  const answers = (language === "en" ? [language] : [language, "en"]).map((asked) =>
    tmdbAnswer(
      seasons,
      `${tmdbId}|${number}|${asked}`,
      () => readSeason(tmdbId, number, asked),
      (signal) => {
        if (!currentLanguage(reading)) throw retiredLanguage;

        if (!asking) throw noKey;

        return asking.season(tmdbId, number, asked, signal);
      },
      (saved) =>
        currentLanguage(reading) && savesWith(asking)
          ? writeSeason(tmdbId, number, asked, saved)
          : Promise.resolve(),
    ),
  );

  const worked = (told: readonly (readonly EpisodeAbout[] | null)[]) =>
    seasonEpisodes(
      season,
      told.map((each) => each ?? []),
    );

  if (show) {
    const now = await Promise.all(answers.map((answer) => answer.now));
    check();

    if (stands() && currentLanguage(reading)) show(worked(now));
  }

  const told = await Promise.all(answers.map((answer) => answer.final.then(({ value }) => value)));
  check();

  if (!stands()) throw new AppFailure({ kind: "no-subscription" });

  if (!currentLanguage(reading)) return episodesOf(title, season, show);

  return worked(told);
}

/** The listed row a file was looked up by: what its facts are checked against. No address. */
type FileRow = Pick<SavedFile, "kind" | "id" | "seriesId" | "name" | "container">;

/**
 * A movie's or an episode's file: where it streams from and, when the row it was looked up by
 * can be checked again later, where playback tells the languages of the tracks it could play in
 * it (`observed`). That is for a provider file AVPlayer opens as it is, never a format session,
 * a downloaded copy or a channel; telling unknown tracks is telling nothing.
 */
export type TitleFile = ProviderFile & {
  readonly admit?: () => void;
  readonly observed?: (tracks: ObservedFileTracks) => void;
};

/** Recognised entries in the latest raw lists, even before their index is ready. */
export function excludedTitle(
  ref: TitleRef | ({ readonly kind: "series" } & OwnedId),
): boolean | null {
  const kind = ref.kind === "episode" ? "series" : ref.kind;
  const id = ref.kind === "episode" ? ref.seriesId : ref.id;
  const member = members().find((each) => each.entry.id === ref.subscriptionId);
  const catalogue = member && shownOf(member.titles);

  if (!catalogue) return null;
  const policy = titlePolicy(catalogue);

  return policy.known[kind].has(id) ? policy[kind].has(id) : null;
}

/** Action admission never trusts a restored reference or an older rendered index. */
export function admitTitle(ref: TitleRef | ({ readonly kind: "series" } & OwnedId)): void {
  if (excludedTitle(ref)) {
    throw new AppFailure({ kind: "title-not-found", titleId: ref.id });
  }
}

/**
 * Where a movie or an episode streams from, by the file type its provider lists: a movie's in the
 * lists or this run's answer for its details, an episode's in this run's answer for its series'.
 * Asks the subscription that lists it, under its current login, which the address carries; never
 * a saved record. While the lists are made again with its subscription's in them, it waits for
 * them (`listedIndex`). A movie listed with its name and file type, and an episode, come with
 * `observed`, kept under the login that looked them up.
 */
export async function titleFile(ref: TitleRef, signal: AbortSignal): Promise<TitleFile> {
  admitTitle(ref);
  const index = await listedIndex(ref.subscriptionId, signal);
  admitTitle(ref);
  // The login that stands now, whichever was signed in while the lists were made again.
  const reading = sourceOf(ref.subscriptionId);
  const missing = new AppFailure({ kind: "title-not-found", titleId: ref.id });

  const answered = (title: Title) =>
    underLogin(ref.subscriptionId, async (source) => ({
      raw: await askUnder(title, source),
      source,
    }));

  if (ref.kind === "movie") {
    const title = titleOf(index, "movie", ref);

    if (!title) throw missing;
    const version = title.versions.find((each) => sameOwned(each, ref));

    if (version?.container) {
      const container = version.container;
      const name = version.name;
      const file = await reading.provider.titleFile("movie", ref.id, container, signal);
      admitTitle(ref);

      if (name === undefined) return { ...file, admit: () => admitTitle(ref) };
      const row: FileRow = { kind: "movie", id: ref.id, name, container };

      return {
        ...file,
        admit: () => admitTitle(ref),
        observed: observing(ref.subscriptionId, reading, row),
      };
    }

    const { raw, source } = await answered({ ...title, ...ownedId(ref) });
    admitTitle(ref);
    const file = await source.provider.titleFile("movie", ref.id, raw.container ?? "mp4", signal);
    admitTitle(ref);

    return { ...file, admit: () => admitTitle(ref) };
  }

  const series = { subscriptionId: ref.subscriptionId, id: ref.seriesId };
  const title = titleOf(index, "series", series);

  if (!title) throw missing;
  const { raw, source } = await answered({ ...title, ...series });
  admitTitle(ref);
  const episode = raw.episodes.find((each) => each.id === ref.id);

  if (!episode) throw missing;
  const file = await source.provider.titleFile("episode", ref.id, episode.container, signal);
  admitTitle(ref);

  const row: FileRow = {
    kind: "episode",
    id: episode.id,
    seriesId: ref.seriesId,
    name: episode.name,
    container: episode.container,
  };

  return {
    ...file,
    admit: () => admitTitle(ref),
    observed: observing(ref.subscriptionId, source, row),
  };
}

/** One subscription's file facts under one login: those saved, with what playback found since. */
interface Facts {
  readonly source: Source;
  /** By kind, series and file id (`fileKey`). */
  readonly files: Map<string, SavedFile>;
  /** Settles once the saved facts were read and taken in, or found missing. */
  readonly ready: Promise<void>;
}

/** File facts by subscription, each under the login it was read for. */
const facts = new Map<string, Facts>();

/**
 * Rises whenever file facts, this run's answers they are checked against, or whether their login
 * may keep them, change.
 */
const factsRevision = store(0);
const factsChanged = () => factsRevision.set((revision) => revision + 1);

/** The most files whose facts one subscription keeps in memory, as on disk. */
const FACT_FILES = 2048;

/** One key per file, whatever a provider's opaque ids hold: they may hold any separator. */
const fileKey = (file: Pick<SavedFile, "kind" | "id" | "seriesId">) =>
  JSON.stringify([file.kind, file.seriesId ?? null, file.id]);

/**
 * `id`'s file facts under `source`, its saved facts read once, in the subscription's turn on the
 * disk. A read that finishes once `source` no longer stands, or after these were replaced, takes
 * nothing in; should `source` stand again, as when a deletion fails, they are read again.
 */
function factsOf(id: string, source: Source): Facts {
  const known = facts.get(id);

  if (known?.source === source) return known;
  const files = new Map<string, SavedFile>();
  const stands = () => savable(id, source) && facts.get(id) === held;

  const held: Facts = {
    source,
    files,
    ready: readFiles(id, source, stands).then((saved) => {
      if (!stands()) {
        // Nothing is in them yet: `remember` waits for this.
        if (facts.get(id) === held) facts.delete(id);

        return;
      }

      if (!saved || saved.length === 0) return;

      // Oldest first, as `remember` keeps them, so the oldest go first past FACT_FILES.
      for (const file of saved.toSorted((a, b) => a.at - b.at)) files.set(fileKey(file), file);
      factsChanged();
    }),
  };

  facts.set(id, held);

  return held;
}

/** The login `id` is signed in with, while it may keep file facts (`savable`). */
function standingSource(id: string): Source | undefined {
  const source = currentSource(id);

  return source && savable(id, source) ? source : undefined;
}

/** `id`'s file facts under the login that stands now, if it may keep any. */
function standingFacts(id: string): Facts | undefined {
  const source = standingSource(id);

  return source && factsOf(id, source);
}

const sameTracks = (a: readonly (string | null)[], b: readonly (string | null)[]) =>
  a.length === b.length && a.every((language, at) => language === b[at]);

/**
 * Keeps what playback found in `row`'s file under `source`: once the saved facts were taken in,
 * so they never replace it, and only when it changes them. Nothing once `source` no longer stands.
 */
async function remember(id: string, source: Source, row: FileRow, tracks: ObservedFileTracks) {
  if (!savable(id, source)) return;
  const held = factsOf(id, source);
  await held.ready;

  if (!savable(id, source) || facts.get(id) !== held) return;
  const key = fileKey(row);
  const known = held.files.get(key);

  if (
    known &&
    known.name === row.name &&
    known.container === row.container &&
    sameTracks(known.audio, tracks.audio) &&
    sameTracks(known.subtitles, tracks.subtitles)
  ) {
    return;
  }

  held.files.delete(key);
  held.files.set(key, {
    ...row,
    audio: [...tracks.audio],
    subtitles: [...tracks.subtitles],
    at: Date.now(),
  });

  // The files found longest ago go first, as they do on disk.
  for (const oldest of held.files.keys()) {
    if (held.files.size <= FACT_FILES) break;
    held.files.delete(oldest);
  }

  factsChanged();
  void writeFiles(id, [...held.files.values()], source, () => {
    return savable(id, source) && facts.get(id) === held;
  });
}

/** `remember`, for one file looked up under `source`. */
const observing = (id: string, source: Source, row: FileRow) => (tracks: ObservedFileTracks) =>
  void remember(id, source, row, tracks);

type Showing = Exclude<Shown, { readonly made: null }>;

/** Each listed movie whose file facts are of the row the lists show now. */
function movieFiles(now: Showing): FilterFiles {
  const files = new Map<string, readonly FilterFile[]>();
  const { byId } = kindOf(now.lists.index, "movie");

  for (const { subscriptionId } of now.listed) {
    const held = standingFacts(subscriptionId);

    for (const file of held?.files.values() ?? []) {
      if (file.kind !== "movie") continue;
      const key = ownedKey({ subscriptionId, id: file.id });
      const version = byId.get(key)?.versions.find((each) => ownedKey(each) === key);

      if (!version || version.name !== file.name || version.container !== file.container) continue;
      files.set(key, [
        { tags: version.tags, tracks: { audio: file.audio, subtitles: file.subtitles } },
      ]);
    }
  }

  return files;
}

/**
 * Each series version this run has an answer for, asked under the login that stands and the
 * lists that show now: every episode it lists, with the facts of those whose row they are of. A
 * series with no episodes keeps its declared row. Nothing is asked for this.
 */
function seriesFiles(now: Showing): FilterFiles {
  const files = new Map<string, readonly FilterFile[]>();
  const { byId } = kindOf(now.lists.index, "series");

  for (const asking of asked.values()) {
    const details = asking.value;
    const { subscriptionId } = asking;
    const lists = now.listed.find((each) => each.subscriptionId === subscriptionId);

    if (
      asking.kind !== "series" ||
      !details ||
      !lists ||
      asking.listing !== lists.catalogue ||
      currentSource(subscriptionId) !== asking.source ||
      !savable(subscriptionId, asking.source)
    ) {
      continue;
    }

    const key = ownedKey({ subscriptionId, id: asking.id });
    const version = byId.get(key)?.versions.find((each) => ownedKey(each) === key);

    if (!version) continue;
    const held = standingFacts(subscriptionId);

    const episodes = details.episodes.map((episode): FilterFile => {
      const found = held?.files.get(
        fileKey({ kind: "episode", seriesId: asking.id, id: episode.id }),
      );

      return found && found.name === episode.name && found.container === episode.container
        ? { tags: version.tags, tracks: { audio: found.audio, subtitles: found.subtitles } }
        : { tags: version.tags };
    });

    files.set(key, episodes.length > 0 ? episodes : [{ tags: version.tags }]);
  }

  return files;
}

const NO_FILES: FilterFiles = new Map();

/**
 * What `filterFilesOf` last answered for each kind, and for which lists, facts and logins: the
 * standing login of each listed subscription, in the lists' order.
 */
const filesMade = new Map<
  TitleKind,
  {
    readonly shown: Shown;
    readonly revision: number;
    readonly standing: readonly (Source | undefined)[];
    readonly files: FilterFiles;
  }
>();

/**
 * The file facts of `kind` Browse's filters count, by version, for the lists that show: core's
 * FilterFiles, which fall back to each version's declared tags where a version has none here.
 * Reads saved facts from the phone the first time; never asks a provider.
 */
export function filterFilesOf(kind: TitleKind): FilterFiles {
  const now = shown.get();

  if (!now.made) return NO_FILES;
  // Read now, told or not: never a login's facts once it stopped standing, nor none once it stands.
  const standing = now.listed.map(({ subscriptionId }) => standingSource(subscriptionId));
  const kept = filesMade.get(kind);

  if (
    kept?.shown === now &&
    kept.revision === factsRevision.get() &&
    kept.standing.every((source, at) => source === standing[at])
  ) {
    return kept.files;
  }

  const files = kind === "movie" ? movieFiles(now) : seriesFiles(now);
  filesMade.set(kind, { shown: now, revision: factsRevision.get(), standing, files });

  return files;
}

/** Rises whenever what `filterFilesOf` answers may have changed, for screens to read it again. */
export const useFileFacts = () => useStore(factsRevision);

/** Drops this run's answers, and file facts, of logins replaced or removed since. */
function forgetLogins() {
  let changed = false;

  for (const [key, each] of asked) {
    if (currentSource(each.subscriptionId) === each.source) continue;
    asked.delete(key);
    changed = true;
  }

  for (const [id, held] of facts) {
    if (currentSource(id) === held.source) continue;
    facts.delete(id);
    changed = true;
  }

  if (changed) factsChanged();
}

onMediaPreferences(() => {
  const next = effectiveTitleLanguage();

  if (next === language) return;
  language = next;
  languageEpoch++;
  // Abort old metadata demand immediately, before the replacement index is ready. Cached
  // answers remain owned by the shared metadata store and keyed by their actual language.
  metadata.want([], language);
  abouts.clear();
  seasons.clear();
  relist();
});

onRoster(forgetLogins);

// A login still signed in that may no longer keep its facts, or may again after a failed deletion:
// they stay held, and screens read them again.
onSavable(factsChanged);

serveWatchlist(members);

onRoster(relist);

onReadingSaved(relist);

relist();

serveViewing({
  // As a title's file is looked up: once the lists show, waiting while its subscription's are
  // made again, and none when its subscription's titles aren't listed.
  series: (version) =>
    listedIndex(version.subscriptionId, AbortSignal.timeout(20_000)).then(
      (index) => titleOf(index, "series", version),
      (cause: unknown) => {
        if (cause instanceof AppFailure) return undefined;
        throw cause;
      },
    ),
  details: (title) => detailsOf(title, undefined, { metadata: false }),
});
