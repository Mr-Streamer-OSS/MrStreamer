import type { Title, TitleKind, TitleDetails } from "@mrstreamer/contracts/ondemand";
import { ownedKey, sameOwned, type OwnedId } from "@mrstreamer/contracts/subscription";
import { adultIn } from "@mrstreamer/core/adult";
import type { OnDemandCatalogue, ProviderDetails, ProviderTitle } from "@mrstreamer/core/provider";
import {
  indexCatalogue,
  indexSteps,
  kindOf,
  narrowingPageSteps,
  type CatalogueSource,
  type IndexedCatalogue,
  type SearchMatches,
} from "@mrstreamer/core/ondemand/catalogue";
import {
  collections,
  collectionRows,
  collectionSteps,
  rowIds,
  type Collections,
  type CollectionSource,
  type ServiceTitles,
} from "@mrstreamer/core/ondemand/collections";
import { movieDetails, seriesDetails } from "@mrstreamer/core/ondemand/details";
import type { TitleAbout, TitleMetadata } from "@mrstreamer/core/metadata/tmdb";
import type { metadataStore, Wanted } from "@mrstreamer/core/metadata/store";
import { TMDB_EXPIRE_MS } from "@mrstreamer/core/metadata/policy";
import { finish, pacer, type Steps } from "@mrstreamer/core/steps";
import type { OnDemandReader } from "../connect/sources.ts";
import { store } from "../platform/store.ts";
import { inTasks } from "../platform/tasks.ts";

export interface LibrarySource {
  readonly id: string;
  readonly label: string;
  readonly needsLogin?: boolean;
  /** Stable identity of the signed-in reader, independent of catalogue updates. */
  readonly reader?: object;
  catalogue(): Promise<OnDemandCatalogue>;
  details(kind: TitleKind, id: string): Promise<ProviderDetails>;
}

/** What one Search screen's last finished search of each kind matched. */
export type KeptSearches = Map<TitleKind, SearchMatches>;

export type MetadataLookupState = "idle" | "fetching" | "ready" | "failed" | "refused";

/**
 * Supplies TMDB metadata when access is configured. No port means no network and no retry.
 * Publish every facts change through subscribe and advance revision before notifying listeners.
 */
export interface MetadataPort {
  readonly facts?: Pick<ReturnType<typeof metadataStore>, "get" | "name" | "services"> &
    Partial<Pick<ReturnType<typeof metadataStore>, "expiresAt">>;
  revision(): number;
  subscribe(listener: () => void): () => void;
  about(kind: TitleKind, id: string, language: string): Promise<TitleAbout | null>;
  /** Declares the non-adult titles currently listed so background lookups can enrich them. */
  want?(titles: readonly Wanted[], language: string): void;
  /** Current background lookup state; changes notify subscribe without advancing revision. */
  lookupState?(): MetadataLookupState;
  /** Retries any un-fetched titles after a lookup failure, keeping cached facts intact. */
  retry?(): void;
  /** Flushes and stops background work when the port is replaced or disposed. */
  close?(): Promise<void>;
}

export interface ListState {
  readonly loading: boolean;
  readonly failures: readonly string[];
  readonly needsLogin: readonly string[];
  readonly revision: number;
}

export interface DetailState {
  readonly value: TitleDetails | null;
  /** Containers by exact stream id, from this selected version's provider details. */
  readonly containers: ReadonlyMap<string, string>;
  readonly providerFailed: boolean;
  readonly metadataFailed: boolean;
}

/** One read of a version's details from its provider. */
interface DetailsRead {
  readonly reader: object | undefined;
  /** How often its source's lists had arrived when it began. */
  readonly listings: number;
  readonly at: number;
  readonly value: Promise<ProviderDetails>;
}

/** How long details stand for the file they name, as on desktop. */
const DETAILS_MS = 24 * 60 * 60_000;

/** The type of each file of `title` that its provider's details name one for, by stream id. */
function containersIn(
  title: Title,
  details: ProviderDetails | undefined,
): ReadonlyMap<string, string> {
  const files =
    title.kind === "movie"
      ? [{ id: title.id, container: details?.container }]
      : (details?.episodes ?? []);

  return new Map(
    files.flatMap((file) => (file.container?.trim() ? [[file.id, file.container]] : [])),
  );
}

/** One source's lists, and the login that read them. */
interface Listed extends CatalogueSource {
  readonly reader: object | undefined;
}

const sameLogin = (a: Listed, b: Listed) =>
  a.subscriptionId === b.subscriptionId && a.reader === b.reader;

/** A kind's collections, and the metadata revision they were made with. */
interface Made {
  readonly revision: number;
  readonly value: Collections;
}

/** What screens read, changed as one: the index, the lists it was made of and its collections. */
interface Shown {
  readonly lists: readonly Listed[];
  readonly index: IndexedCatalogue;
  readonly movie: Made;
  readonly series: Made;
}

const sameLists = (a: readonly Listed[], b: readonly Listed[]) =>
  a.length === b.length &&
  a.every((each, at) => sameLogin(each, b[at]!) && each.catalogue === b[at]!.catalogue);

/** The ids listed for adults, by the first row of each, as the index reads them. */
function* adultsSteps(
  categories: OnDemandCatalogue["movieCategories"],
  rows: OnDemandCatalogue["movies"],
): Steps<ReadonlySet<string>> {
  const due = pacer();
  const isAdult = adultIn(categories);
  const seen = new Set<string>();
  const adults = new Set<string>();

  for (const row of rows) {
    if (due()) yield;

    if (seen.has(row.id)) continue;
    seen.add(row.id);

    if (isAdult(row)) adults.add(row.id);
  }

  return adults;
}

/** Whether `next` keeps for adults a title that one of `lasts` listed as any other. */
function* restrictsSteps(
  lasts: ReadonlySet<OnDemandCatalogue>,
  next: OnDemandCatalogue,
): Steps<boolean> {
  if (lasts.size === 0) return false;
  const due = pacer();

  for (const [rows, categories] of [
    ["movies", "movieCategories"],
    ["series", "seriesCategories"],
  ] as const) {
    const now = yield* adultsSteps(next[categories], next[rows]);

    for (const last of now.size > 0 ? lasts : []) {
      const before = yield* adultsSteps(last[categories], last[rows]);

      for (const { id } of last[rows]) {
        if (due()) yield;

        if (now.has(id) && !before.has(id)) return true;
      }
    }
  }

  return false;
}

/**
 * How far apart metadata or the time alone has collections made again, after a first time at once:
 * titles a provider added in a row leave New as closely together. Core tells of metadata as often.
 */
const AGAIN_MS = 3000;

/** Collections with every list a tab or Home opens on already sorted, each in a step of its own. */
function* openedSteps(source: CollectionSource): Steps<Collections> {
  const made = yield* collectionSteps(source);

  const opened = new Set([
    "all" as const,
    "4k" as const,
    "popular" as const,
    ...rowIds(made, "for-you", null),
    ...rowIds(made, "new", null),
  ]);

  for (const id of opened) {
    yield;
    made.list(id);
  }

  yield;
  made.genres();

  return made;
}

export function libraryModel(options: {
  sources(): readonly LibrarySource[];
  language(): string;
  metadata?: MetadataPort | undefined;
  now?: () => number;
}) {
  const state = store<ListState>({ loading: true, failures: [], needsLogin: [], revision: 0 });
  const kept = new Map<string, Listed>();
  const abouts = new Map<string, { at: number; value: TitleAbout | null }>();
  const provided = new Map<string, ProviderDetails>();

  const providedReaders = new Map<string, object | undefined>();

  /** Each version's read under way, which is the one that began last. */
  const pending = new Map<string, DetailsRead>();

  /** The read `provided` is of, while no later one began: that one can fail, or be under way. */
  const latest = new Map<string, DetailsRead>();

  /** How often each source's lists arrived. New lists can give a file another type. */
  const listings = new Map<string, number>();

  /** The lists the refresh under way reads, by the reader of the login that asks for them. */
  const reads = new Map<object, Promise<OnDemandCatalogue>>();

  const now = options.now ?? Date.now;
  let generation = 0;
  let disposed = false;

  /** The sources' lists: not those of a login since replaced, but of one gone missing. */
  const listed = (): Listed[] =>
    options.sources().flatMap(({ id, reader }) => {
      const each = kept.get(id);

      return each && (reader === undefined || reader === each.reader) ? [each] : [];
    });

  const revision = () => options.metadata?.revision() ?? 0;

  function sourceFor(index: IndexedCatalogue, kind: TitleKind): CollectionSource {
    const facts = options.metadata?.facts;
    const tmdbKind = kind === "movie" ? "movie" : "tv";
    let lastId: string | undefined;
    let lastExpiry = Infinity;

    const expiryOf = (id?: string) => {
      if (!facts?.expiresAt) return Infinity;
      const at = facts.expiresAt(tmdbKind, id);

      if (id !== undefined) {
        lastId = id;
        lastExpiry = at;
      }

      return at;
    };

    return {
      kind,
      titles: kindOf(index, kind).titles,
      language: index.language,
      metadata: (id): TitleMetadata | null => {
        if (!facts) return null;

        if (facts.expiresAt && id === lastId && lastExpiry === Infinity) return null;

        return facts.get(tmdbKind, id);
      },
      names: (id) => {
        if (!facts) return null;

        if (facts.expiresAt && id === lastId && lastExpiry === Infinity) return null;

        return facts.name(tmdbKind, id, index.language);
      },
      services: facts?.services(tmdbKind) ?? ([] satisfies readonly ServiceTitles[]),
      expiresAt: expiryOf,
      now: now(),
    };
  }

  const holds = (made: Made) => made.revision === revision() && made.value.validAt(now());

  let empty: Shown | null = null;

  /** What shows of no lists at all, which takes no work. */
  function nothing(): Shown {
    const language = options.language();

    if (empty?.index.language === language && holds(empty.movie) && holds(empty.series))
      return empty;
    const index = indexCatalogue([], language);

    const none = (kind: TitleKind): Made => ({
      revision: revision(),
      value: collections(sourceFor(index, kind)),
    });

    return (empty = { lists: [], index, movie: none("movie"), series: none("series") });
  }

  let shown = nothing();

  /** Tells screens that what shows changed. */
  const tell = () => state.set((s) => ({ ...s, revision: s.revision + 1 }));

  /** Whether these are still the lists the sources have, and the viewer's language. */
  const stands = (lists: readonly Listed[], language: string) =>
    language === options.language() && sameLists(lists, listed());

  const listsStand = () => stands(shown.lists, shown.index.language);

  /** The lists that show whose login a source still has: not one removed, or since replaced. */
  function allowed() {
    const now = listed();

    return shown.lists.filter((each) => now.some((other) => sameLogin(each, other)));
  }

  /** `kind`'s collections of `index`: those that show while they hold, else made again. */
  async function make(index: IndexedCatalogue, kind: TitleKind, wanted: () => boolean) {
    const before = shown.index === index ? shown[kind] : null;

    if (before && holds(before)) return before;
    const read = revision();
    // Finished whatever metadata arrives meanwhile, so answers that keep coming never hold back
    // what they show; a later read has them made again.
    const value = await inTasks(openedSteps(sourceFor(index, kind)), wanted);

    return value && { revision: read, value };
  }

  /** Has the lists show as they are now. Work on lists or a language since replaced starts over. */
  async function workOut() {
    while (!disposed) {
      const lists = listed();
      const language = options.language();
      const wanted = () => !disposed && stands(lists, language);

      if (lists.length === 0) {
        shown = nothing();

        return;
      }

      const index = listsStand() ? shown.index : await inTasks(indexSteps(lists, language), wanted);

      const movie = index && (await make(index, "movie", wanted));
      const series = movie && (await make(index, "series", wanted));

      if (!movie || !series || !wanted()) continue;
      shown = { lists, index, movie, series };

      return;
    }
  }

  let working: Promise<boolean> | null = null;

  /** Runs after the same lists were made again: metadata or time has them wait for it. */
  let resting: ReturnType<typeof setTimeout> | undefined;

  /**
   * Brings what shows up to date in tasks, one piece of work at a time, whoever asks. False when
   * it fails, and what showed stays.
   */
  function settle(): Promise<boolean> {
    working ??= (async () => {
      const { index } = shown;

      try {
        await workOut();
      } catch {
        return false;
      } finally {
        // Before anyone is told: a listener that finds this out of date starts another.
        working = null;
      }

      if (disposed) return false;

      if (shown.index === index) {
        clearTimeout(resting);
        resting = setTimeout(() => {
          resting = undefined;
          showing();
        }, AGAIN_MS);
      }

      tell();

      return true;
    })();

    return working;
  }

  /**
   * What the lists show, never worked out while a screen draws: what showed before stays until
   * the newer is ready. The titles of a source removed, or of a login since replaced, don't:
   * nothing shows until the rest are ready.
   */
  function showing(): Shown {
    if (!listsStand() || (!resting && !(holds(shown.movie) && holds(shown.series)))) void settle();

    return allowed().length === shown.lists.length ? shown : nothing();
  }

  let asking: ReturnType<typeof setTimeout> | undefined;

  /**
   * Asks the metadata port for the non-adult titles that show and a source still lists, newest
   * first, in the language they are worked out in. While that isn't the viewer's it asks for
   * nothing, or for none once a source is `gone`, whose titles would go on being asked for.
   */
  function ask(gone = false) {
    clearTimeout(asking);
    const language = options.language();
    const speaks = shown.index.language === language;

    if (!options.metadata?.want || !(speaks || gone)) return;
    const asked = speaks ? allowed() : [];
    const ids = new Set(asked.map((each) => each.subscriptionId));
    const wanted: Wanted[] = [];

    for (const kind of ["movie", "series"] as const) {
      const tmdbKind = kind === "movie" ? "movie" : "tv";

      for (const title of kindOf(shown.index, kind).titles) {
        if (
          title.tmdbId &&
          !title.adult &&
          title.versions.some((version) => ids.has(version.subscriptionId))
        )
          wanted.push({ kind: tmdbKind, tmdbId: title.tmdbId, addedAt: title.addedAt ?? 0 });
      }
    }

    options.metadata.want(wanted, language);
  }

  /** Asks after the render pass that shows the titles. */
  function askSoon() {
    clearTimeout(asking);
    asking = setTimeout(() => ask(), 0);
  }

  /** Asks in the viewer's language, once the lists are worked out in it; a refresh asks itself. */
  function syncMetadata() {
    if (shown.index.language === options.language()) ask();
    else
      void settle().then((made) => {
        if (made && !state.get().loading) askSoon();
      });
  }

  const catalogue = () => showing().index;
  const made = (kind: TitleKind) => showing()[kind].value;

  /**
   * What `search` finds, in steps a newer query can stop. A search that only narrows the one in
   * `kept` looks through its matches alone, while the lists are the same; one stopped leaves
   * `kept` as it was. Search reads no TMDB names here, so metadata changes nothing it matches.
   */
  function* searchSteps(
    kind: TitleKind,
    query: string,
    pages = 1,
    kept: KeptSearches = new Map(),
  ): Steps<{ readonly titles: Title[]; readonly total: number }> {
    const { matches, ...page } = yield* narrowingPageSteps(
      catalogue(),
      kind,
      query,
      kept.get(kind),
      undefined,
      Math.max(1, pages) * 20,
    );

    kept.set(kind, matches);

    return page;
  }

  return {
    state,
    metadata: options.metadata,
    syncMetadata,
    dispose() {
      disposed = true;
      generation += 1;
      clearTimeout(resting);
      clearTimeout(asking);
    },
    reader(id: string) {
      return options.sources().find((s) => s.id === id)?.reader;
    },
    made,
    sourceLabel(id: string) {
      return options.sources().find((source) => source.id === id)?.label;
    },
    async refresh() {
      const run = ++generation;
      clearTimeout(asking);
      state.set((s) => ({ ...s, loading: true }));
      const active = options.sources();
      const standing = listed();
      let gone = false;

      for (const [id, each] of kept) {
        if (standing.includes(each)) continue;
        kept.delete(id);
        gone = true;
      }

      if (gone) ask(true);
      reads.clear();

      const read = await Promise.all(
        active.map(async (source) => {
          const { id, reader } = source;

          try {
            const asked = source.catalogue();

            if (reader) reads.set(reader, asked);
            const next = await asked;
            listings.set(id, (listings.get(id) ?? 0) + 1);

            // Refreshes that follow each other can have lists newer than those that show.
            const before = [...shown.lists, ...kept.values()].flatMap((each) =>
              each.subscriptionId === id ? [each.catalogue] : [],
            );

            const restricts = await inTasks(
              restrictsSteps(new Set(before), next),
              () => run === generation,
            );

            if (run !== generation) return true;
            kept.set(id, { subscriptionId: id, reader, catalogue: next });

            // As on iOS: a title that is only for adults now leaves with the lists that show it.
            if (restricts) {
              shown = nothing();
              tell();
            }

            return true;
          } catch {
            return false;
          }
        }),
      );

      if (run !== generation) return;
      const had = new Set(listed().map((each) => each.subscriptionId));
      // Loading ends with the lists ready to show, not with the work of them still to come. What
      // metadata changes in the same lists doesn't hold it up.
      const made = listsStand() || (await settle());

      if (run !== generation) return;

      if (!made) {
        // As after a read that failed, each login's lists are those that show, for a refresh to
        // try again.
        for (const [id, each] of kept) {
          const last = shown.lists.find((other) => sameLogin(each, other));

          if (last) kept.set(id, last);
          else kept.delete(id);
        }
      }

      reads.clear();
      state.set((s) => ({
        loading: false,
        failures: active
          .filter(({ id }, at) => !read[at] || (!made && had.has(id)))
          .map(({ label }) => label),
        needsLogin: active.filter((source) => source.needsLogin).map(({ label }) => label),
        revision: s.revision + 1,
      }));

      // What shows stays asked for when the work on its lists failed, unless it had to go.
      if (made || shown.lists.length === 0) askSoon();
    },
    /** The browse tabs that have titles, in their order. */
    tabs(kind: TitleKind) {
      const c = made(kind);

      return (
        [
          ["for-you", collectionRows(c, "for-you", null).length > 0],
          ["new", collectionRows(c, "new", null).length > 0],
          ["genres", c.genres().length > 0],
          ["services", c.services().length > 0],
          ["4k", c.size("4k") > 0],
          ["all", c.size("all") > 0],
        ] as const
      ).flatMap(([tab, shown]) => (shown ? [tab] : []));
    },
    /**
     * Exact episode identity from details already opened by Library, with its source still present.
     * Several opened versions can list the same file: only the one with id `playing` answers when
     * that is given, so another never takes its place.
     */
    playbackEpisode(sourceId: string, id: string, container: string, playing?: string) {
      const source = options.sources().find((source) => source.id === sourceId);

      if (!source) return null;

      for (const title of kindOf(catalogue(), "series").titles) {
        for (const version of title.versions.filter(
          (version) =>
            version.subscriptionId === sourceId &&
            (playing === undefined || version.id === playing),
        )) {
          const key = `series:${sourceId}:${version.id}`;

          if (providedReaders.get(key) !== source.reader) continue;

          const episode = provided
            .get(key)
            ?.episodes.find((episode) => episode.id === id && episode.container === container);

          if (episode) return { title, version, episode };
        }
      }

      return null;
    },
    /**
     * What its provider calls version `owned`, and its TMDB id, in the lists `reader` gave that
     * show: another login's can have another title under the same id. It starts no work, and still
     * answers while another source's removal or new login has screens show nothing.
     */
    listing(
      kind: TitleKind,
      owned: OwnedId,
      reader: OnDemandReader,
    ): Pick<ProviderTitle, "name" | "tmdbId"> | null {
      if (!shown.lists.some((each) => each.reader === reader)) return null;
      const title = kindOf(shown.index, kind).byId.get(ownedKey(owned));
      // The title's own name can be another version's.
      const name = title?.versions.find((version) => sameOwned(version, owned))?.name;

      return title && name !== undefined ? { name, tmdbId: title.tmdbId } : null;
    },
    /** The lists the refresh under way reads from `reader`, which fail when that does. */
    reading: (reader: OnDemandReader) => reads.get(reader),
    title(kind: TitleKind, key: string) {
      return kindOf(catalogue(), kind).titles.find((t) => t.key === key);
    },
    search: (kind: TitleKind, query: string, pages = 1) => finish(searchSteps(kind, query, pages)),
    searchSteps,
    /** Reads the names a first search needs, which that search goes on from where this stopped. */
    *searchNamesSteps(): Steps<void> {
      const { movies, series } = catalogue();

      yield* movies.searchNamesSteps();
      yield* series.searchNamesSteps();
    },
    /**
     * What the provider, and TMDB unless `metadata` is false, say of a title's version. With
     * `reuseFor`, a file's stream id, the provider isn't asked again while its last answer stands:
     * one from this login, since its lists last arrived and within a day, that names that file's
     * type. With `fresh` it is asked even while another read is under way.
     */
    async details(
      title: Title,
      onUpdate?: (state: DetailState) => void,
      detailOptions?: {
        readonly metadata?: boolean;
        readonly reuseFor?: string;
        readonly fresh?: boolean;
      },
    ): Promise<DetailState> {
      const language = options.language();
      const key = `${title.kind}:${title.subscriptionId}:${title.id}`;
      const source = options.sources().find((s) => s.id === title.subscriptionId);
      const listing = listings.get(title.subscriptionId) ?? 0;

      /** Whether a read is of the lists and login its source has now. */
      const current = (read: DetailsRead | undefined): read is DetailsRead =>
        read !== undefined && read.reader === source?.reader && read.listings === listing;

      const reusable = (file: string) => {
        const read = latest.get(key);

        if (!current(read)) return false;
        const age = now() - read.at;

        // As on desktop, a read from later than now is due: the clock was set back since.
        return age >= 0 && age < DETAILS_MS && containersIn(title, provided.get(key)).has(file);
      };

      const stands = () =>
        options.sources().some((s) => s.id === title.subscriptionId && s.reader === source?.reader);

      let providerFailed = false;
      /** What this call's own read answered. */
      let own: ProviderDetails | undefined;

      try {
        if (!source) throw new Error("Source removed");
        const file = detailOptions?.reuseFor;

        if (file === undefined || !reusable(file)) {
          let read = pending.get(key);

          if (detailOptions?.fresh || !current(read)) {
            read = {
              reader: source.reader,
              listings: listing,
              at: now(),
              value: source.details(title.kind, title.id),
            };

            pending.set(key, read);
            latest.delete(key);
          }

          try {
            const value = await read.value;

            if (!stands()) throw new Error("Source changed");
            own = value;

            // Only the read that began last is kept, whichever answers first and whether or not
            // it fails: one from before can be of older lists.
            if (pending.get(key) === read) {
              provided.set(key, value);
              providedReaders.set(key, source.reader);
              latest.set(key, read);
            }
          } finally {
            if (pending.get(key) === read) pending.delete(key);
          }
        }
      } catch {
        providerFailed = true;
      }

      const aboutKey = `${language}:${title.kind}:${title.tmdbId}`;
      let metadataFailed = false;

      const result = (): DetailState => {
        const saved = abouts.get(aboutKey);
        const about = saved && now() - saved.at < TMDB_EXPIRE_MS ? saved.value : null;
        // While a later read is under way, or once it failed, the call it overtook has its own.
        const details = latest.has(key) ? provided.get(key) : (own ?? provided.get(key));

        const facts = details ?? {
          originalName: null,
          plot: null,
          genres: [],
          cast: [],
          directors: [],
          releaseDate: null,
          duration: null,
          posterUrl: null,
          backdropUrl: null,
          seasons: [],
          episodes: [],
          container: null,
        };

        return {
          containers: containersIn(title, details),
          value:
            title.kind === "movie"
              ? movieDetails(title, facts, about)
              : seriesDetails(title, facts, about, language),
          providerFailed,
          metadataFailed,
        };
      };

      if (stands()) onUpdate?.(result());

      const enrich = detailOptions?.metadata !== false;

      if (enrich && options.metadata && title.tmdbId && !title.adult) {
        try {
          const value = await options.metadata.about(title.kind, title.tmdbId, language);

          if (stands()) abouts.set(aboutKey, { at: now(), value });
        } catch {
          metadataFailed = true;
        }
      }

      return result();
    },
  };
}

export type LibraryModel = ReturnType<typeof libraryModel>;
