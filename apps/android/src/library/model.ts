import type { Title, TitleKind, TitleDetails } from "@mrstreamer/contracts/ondemand";
import type { OnDemandCatalogue, ProviderDetails } from "@mrstreamer/core/provider";
import { indexCatalogue, kindOf, searchPage } from "@mrstreamer/core/ondemand/catalogue";
import {
  collections,
  collectionRows,
  type ServiceTitles,
} from "@mrstreamer/core/ondemand/collections";
import { movieDetails, seriesDetails } from "@mrstreamer/core/ondemand/details";
import type { TitleAbout, TitleMetadata } from "@mrstreamer/core/metadata/tmdb";
import type { metadataStore, Wanted } from "@mrstreamer/core/metadata/store";
import { TMDB_EXPIRE_MS } from "@mrstreamer/core/metadata/policy";
import { store } from "../platform/store.ts";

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

  let indexed: ReturnType<typeof indexCatalogue> | undefined;
  let indexedLists: readonly { subscriptionId: string; catalogue: OnDemandCatalogue }[] = [];

  function catalogue() {
    const language = options.language();

    const lists = options.sources().flatMap((s) => {
      const catalogue = kept.get(s.id);

      return catalogue ? [{ subscriptionId: s.id, catalogue }] : [];
    });

    if (
      !indexed ||
      indexed.language !== language ||
      lists.length !== indexedLists.length ||
      lists.some(
        (s, i) =>
          s.subscriptionId !== indexedLists[i]?.subscriptionId ||
          s.catalogue !== indexedLists[i]?.catalogue,
      )
    ) {
      indexed = indexCatalogue(lists, language);
      indexedLists = lists;
    }

    return indexed;
  }

  const madeCache = new Map<
    TitleKind,
    {
      index: ReturnType<typeof indexCatalogue>;
      revision: number;
      value: ReturnType<typeof collections>;
    }
  >();

  function made(kind: TitleKind) {
    const index = catalogue();
    const revision = options.metadata?.revision() ?? 0;
    const cached = madeCache.get(kind);

    if (cached?.index === index && cached.revision === revision && cached.value.validAt(now()))
      return cached.value;
    const language = options.language();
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

    const value = collections({
      kind,
      titles: kindOf(index, kind).titles,
      language,
      metadata: (id): TitleMetadata | null => {
        if (!facts) return null;

        if (facts.expiresAt && id === lastId && lastExpiry === Infinity) return null;

        return facts.get(tmdbKind, id);
      },
      names: (id) => {
        if (!facts) return null;

        if (facts.expiresAt && id === lastId && lastExpiry === Infinity) return null;

        return facts.name(tmdbKind, id, language);
      },
      services: facts?.services(tmdbKind) ?? ([] satisfies readonly ServiceTitles[]),
      expiresAt: expiryOf,
      now: now(),
    });

    madeCache.set(kind, { index, revision, value });

    return value;
  }

  /** Sends non-adult listed titles with TMDB ids to the metadata port, newest first. */
  function syncMetadata() {
    if (!options.metadata?.want) return;

    if (kept.size === 0) {
      options.metadata.want([], options.language());

      return;
    }

    const index = catalogue();
    const wanted: Wanted[] = [];

    for (const kind of ["movie", "series"] as const) {
      const tmdbKind = kind === "movie" ? "movie" : "tv";

      for (const title of kindOf(index, kind).titles) {
        if (title.tmdbId && !title.adult)
          wanted.push({ kind: tmdbKind, tmdbId: title.tmdbId, addedAt: title.addedAt ?? 0 });
      }
    }

    options.metadata.want(wanted, options.language());
  }

  return {
    state,
    metadata: options.metadata,
    syncMetadata,
    dispose() {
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

      if (run === generation) {
        state.set((s) => ({
          loading: false,
          failures: results.filter((s): s is string => s !== null),
          needsLogin: active.filter((s) => s.needsLogin).map((s) => s.label),
          revision: s.revision + 1,
        }));

        if (options.metadata?.want) {
          // Defer metadata demand until after the lists' render pass completes.
          metadataTimer = setTimeout(() => {
            metadataTimer = undefined;

            if (run === generation) syncMetadata();
          }, 0);
        }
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
          ["4k", c.size("4k") > 0],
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
    search(kind: TitleKind, query: string, pages = 1) {
      return searchPage(catalogue(), kind, query, undefined, Math.max(1, pages) * 20);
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
