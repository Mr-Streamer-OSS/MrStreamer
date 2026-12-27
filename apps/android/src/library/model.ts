import type { Title, TitleKind, TitleDetails } from "@mrstreamer/contracts/ondemand";
import type { OnDemandCatalogue, ProviderDetails } from "@mrstreamer/core/provider";
import {
  indexCatalogue,
  indexSteps,
  kindOf,
  searchPageSteps,
  type CatalogueSource,
  type IndexedCatalogue,
} from "@mrstreamer/core/ondemand/catalogue";
import {
  collections,
  collectionRows,
  collectionSort,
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
import { finish, type Steps } from "@mrstreamer/core/steps";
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

/** A kind's collections, and the metadata revision they were made with. */
interface Made {
  readonly revision: number;
  readonly value: Collections;
}

/** What screens read, changed as one: the index, the lists it was made of and its collections. */
interface Shown {
  readonly lists: readonly CatalogueSource[];
  readonly index: IndexedCatalogue;
  readonly movie: Made;
  readonly series: Made;
}

const sameLists = (a: readonly CatalogueSource[], b: readonly CatalogueSource[]) =>
  a.length === b.length &&
  a.every(
    (each, at) =>
      each.subscriptionId === b[at]?.subscriptionId && each.catalogue === b[at].catalogue,
  );

/** Collections with every list a tab or Home opens on already sorted, each in a step of its own. */
function* openedSteps(source: CollectionSource): Steps<Collections> {
  const made = yield* collectionSteps(source);

  for (const id of ["all", "4k", "popular"] as const) {
    yield;
    made.list(id, collectionSort(id));
  }

  for (const id of new Set([...rowIds(made, "for-you", null), ...rowIds(made, "new", null)])) {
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
  const kept = new Map<string, OnDemandCatalogue>();
  const abouts = new Map<string, { at: number; value: TitleAbout | null }>();
  const provided = new Map<string, ProviderDetails>();

  const providedReaders = new Map<string, object | undefined>();

  const pending = new Map<
    string,
    { reader: object | undefined; value: Promise<ProviderDetails> }
  >();

  const now = options.now ?? Date.now;
  let generation = 0;
  let metadataTimer: ReturnType<typeof setTimeout> | undefined;

  const listed = (): CatalogueSource[] =>
    options.sources().flatMap((s) => {
      const catalogue = kept.get(s.id);

      return catalogue ? [{ subscriptionId: s.id, catalogue }] : [];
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

  /** What shows of no lists at all, which takes no work. */
  function nothing(): Shown {
    const index = indexCatalogue([], options.language());

    const none = (kind: TitleKind): Made => ({
      revision: revision(),
      value: collections(sourceFor(index, kind)),
    });

    return { lists: [], index, movie: none("movie"), series: none("series") };
  }

  let shown = nothing();
  let working: Promise<void> | null = null;
  let disposed = false;

  /** How the refresh ended whose lists are being worked out, told once they show. */
  let ended: Pick<ListState, "loading" | "failures" | "needsLogin"> | null = null;

  /** Whether these are still the lists the sources have, and the viewer's language. */
  const stands = (lists: readonly CatalogueSource[], language: string) =>
    language === options.language() && sameLists(lists, listed());

  const holds = (made: Made) => made.revision === revision() && made.value.validAt(now());

  const current = () =>
    stands(shown.lists, shown.index.language) && holds(shown.movie) && holds(shown.series);

  /** `kind`'s collections of `index`: those that show while they hold, else made again. */
  async function make(index: IndexedCatalogue, kind: TitleKind, wanted: () => boolean) {
    const before = shown.index === index ? shown[kind] : null;

    if (before && holds(before)) return before;
    const read = revision();

    // The first collections of new lists are finished whatever metadata arrives meanwhile, so
    // answers that keep coming can't hold the titles back; the next read has them made again.
    const value = await inTasks(
      openedSteps(sourceFor(index, kind)),
      () => wanted() && (!before || read === revision()),
    );

    return value && { revision: read, value };
  }

  /** What the lists show now. Work on what was replaced meanwhile stops, and starts over. */
  async function workOut(): Promise<Shown | null> {
    while (!disposed) {
      const lists = listed();
      const language = options.language();

      if (lists.length === 0) return nothing();
      const wanted = () => !disposed && stands(lists, language);

      const index = stands(shown.lists, shown.index.language)
        ? shown.index
        : await inTasks(indexSteps(lists, language), wanted);

      const movie = index && (await make(index, "movie", wanted));
      const series = movie && (await make(index, "series", wanted));

      if (movie && series && wanted()) return { lists, index, movie, series };
    }

    return null;
  }

  function publish() {
    const end = ended;
    ended = null;
    state.set((s) => ({ ...s, ...end, revision: s.revision + 1 }));
  }

  /** Brings what shows up to date in tasks: one piece of work at a time, whoever asks. */
  function settle(): Promise<void> {
    working ??= (async () => {
      let next: Shown | null;

      try {
        next = await workOut();
      } finally {
        // Before anyone is told: a listener that finds this out of date already starts another.
        working = null;
      }

      if (!next) return;
      shown = next;
      publish();
    })();

    return working;
  }

  /**
   * What the lists show, never worked out while a screen draws: what showed before stays until
   * the newer is ready. A removed source's titles don't: nothing shows until the rest are ready.
   */
  function showing(): Shown {
    if (!current()) void settle();
    const ids = new Set(options.sources().map((s) => s.id));

    return shown.lists.every((each) => ids.has(each.subscriptionId)) ? shown : nothing();
  }

  /**
   * Sends non-adult listed titles with TMDB ids to the metadata port, newest first: those of the
   * lists last worked out that a source still lists, so a removed source's leave demand at once.
   */
  function syncMetadata() {
    if (!options.metadata?.want) return;
    const wanted: Wanted[] = [];

    for (const kind of ["movie", "series"] as const) {
      const tmdbKind = kind === "movie" ? "movie" : "tv";

      for (const title of kindOf(shown.index, kind).titles) {
        if (
          title.tmdbId &&
          !title.adult &&
          title.versions.some((version) => kept.has(version.subscriptionId))
        )
          wanted.push({ kind: tmdbKind, tmdbId: title.tmdbId, addedAt: title.addedAt ?? 0 });
      }
    }

    options.metadata.want(wanted, options.language());
  }

  const catalogue = () => showing().index;
  const made = (kind: TitleKind) => showing()[kind].value;

  const searchSteps = (kind: TitleKind, query: string, pages = 1) =>
    searchPageSteps(catalogue(), kind, query, undefined, Math.max(1, pages) * 20);

  return {
    state,
    metadata: options.metadata,
    syncMetadata,
    dispose() {
      disposed = true;
      generation += 1;

      if (metadataTimer !== undefined) {
        clearTimeout(metadataTimer);
        metadataTimer = undefined;
      }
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

      if (metadataTimer !== undefined) {
        clearTimeout(metadataTimer);
        metadataTimer = undefined;
      }

      ended = null;
      state.set((s) => ({ ...s, loading: true }));
      const active = options.sources();
      let removed = false;

      for (const id of kept.keys()) {
        if (!active.some((s) => s.id === id)) {
          kept.delete(id);
          removed = true;
        }
      }

      if (removed) syncMetadata();

      const results = await Promise.all(
        active.map(async (source) => {
          try {
            const result = await source.catalogue();

            if (run === generation && options.sources().some((s) => s.id === source.id))
              kept.set(source.id, result);

            return null;
          } catch {
            return source.label;
          }
        }),
      );

      if (run !== generation) return;
      ended = {
        loading: false,
        failures: results.filter((s): s is string => s !== null),
        needsLogin: active.filter((s) => s.needsLogin).map((s) => s.label),
      };

      // Loading ends with the lists ready to show, not with the work of them still to come.
      if (current()) publish();
      else await settle();

      if (run === generation && options.metadata?.want) {
        // Defer metadata demand until after the lists' render pass completes.
        metadataTimer = setTimeout(() => {
          metadataTimer = undefined;

          if (run === generation) syncMetadata();
        }, 0);
      }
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
          // The list the tab opens on, which is sorted already.
          ["4k", c.list("4k", collectionSort("4k")).length > 0],
          ["all", c.size("all") > 0],
        ] as const
      ).flatMap(([tab, shown]) => (shown ? [tab] : []));
    },
    /** Exact episode identity from details already opened by Library, with its source still present. */
    playbackEpisode(sourceId: string, id: string, container: string) {
      const source = options.sources().find((source) => source.id === sourceId);

      if (!source) return null;

      for (const title of kindOf(catalogue(), "series").titles) {
        for (const version of title.versions.filter(
          (version) => version.subscriptionId === sourceId,
        )) {
          const key = `series:${sourceId}:${version.id}`;

          if (providedReaders.get(key) !== source.reader) continue;

          const episode = provided
            .get(key)
            ?.episodes.find((episode) => episode.id === id && episode.container === container);

          if (episode) return { title, episode };
        }
      }

      return null;
    },
    title(kind: TitleKind, key: string) {
      return kindOf(catalogue(), kind).titles.find((t) => t.key === key);
    },
    search: (kind: TitleKind, query: string, pages = 1) => finish(searchSteps(kind, query, pages)),
    /** What `search` finds, in steps a newer query can stop. */
    searchSteps,
    /** Reads the names a first search needs, which that search goes on from where this stopped. */
    *searchNamesSteps(): Steps<void> {
      const { movies, series } = catalogue();

      yield* movies.searchNamesSteps();
      yield* series.searchNamesSteps();
    },
    async details(
      title: Title,
      onUpdate?: (state: DetailState) => void,
      detailOptions?: { readonly metadata?: boolean },
    ): Promise<DetailState> {
      const language = options.language();
      const key = `${title.kind}:${title.subscriptionId}:${title.id}`;
      const source = options.sources().find((s) => s.id === title.subscriptionId);

      const stands = () =>
        options.sources().some((s) => s.id === title.subscriptionId && s.reader === source?.reader);

      let providerFailed = false;

      try {
        if (!source) throw new Error("Source removed");
        let read = pending.get(key);

        if (!read || read.reader !== source.reader) {
          read = { reader: source.reader, value: source.details(title.kind, title.id) };
          pending.set(key, read);
        }

        try {
          const value = await read.value;

          if (!stands()) throw new Error("Source changed");
          provided.set(key, value);
          providedReaders.set(key, source.reader);
        } finally {
          if (pending.get(key) === read) pending.delete(key);
        }
      } catch {
        providerFailed = true;
      }

      const aboutKey = `${language}:${title.kind}:${title.tmdbId}`;
      let metadataFailed = false;

      const result = (): DetailState => {
        const saved = abouts.get(aboutKey);
        const about = saved && now() - saved.at < TMDB_EXPIRE_MS ? saved.value : null;
        const details = provided.get(key);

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

        const files =
          title.kind === "movie"
            ? [{ id: title.id, container: details?.container }]
            : (details?.episodes ?? []);

        return {
          containers: new Map(
            files.flatMap((file) => (file.container?.trim() ? [[file.id, file.container]] : [])),
          ),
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
