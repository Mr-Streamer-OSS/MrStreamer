import type { Json } from "@mrstreamer/contracts/json";
import type { TitleKind } from "@mrstreamer/contracts/ondemand";
import { defined } from "@mrstreamer/core/defined";
import { metadataStore, type MetadataFile, type Wanted } from "@mrstreamer/core/metadata/store";
import { tmdb, TmdbError, type Tmdb, type TmdbKind } from "@mrstreamer/core/metadata/tmdb";
import type { MetadataLookupState, MetadataPort } from "./model.ts";

// Android's TMDB metadata owner, reusing core's shared metadataStore and tmdb client as iOS does
// (apps/ios/src/titles.ts). Reads the app's built-in EXPO_PUBLIC_TMDB_KEY (and optional test
// override EXPO_PUBLIC_TMDB_API), caches answers in Paths.cache/tmdb.json, preserves unreadable
// cache files rather than overwriting them, tracks movie lookup outcomes independently of series
// and regional services crawls, and separates content revisions from lookup status notices.

const CACHE_FILE = "tmdb.json";
const CACHE_PENDING = "tmdb.json.next";

/** Read via literal property access so Expo/Metro inlines EXPO_PUBLIC_* at bundle time. */
const builtInKey = () => (process.env.EXPO_PUBLIC_TMDB_KEY ?? "").trim();
const tmdbApi = () => (process.env.EXPO_PUBLIC_TMDB_API ?? "").trim() || undefined;

function deviceRegion(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().locale;

    return new Intl.Locale(resolved).region ?? "US";
  } catch {
    return "US";
  }
}

async function readCache(): Promise<Json> {
  const { File, Paths } = await import("expo-file-system");
  const file = new File(Paths.cache, CACHE_FILE);

  if (!file.exists) return null;

  return JSON.parse(await file.text()) as Json;
}

async function writeCache(contents: MetadataFile): Promise<void> {
  const { File, Paths } = await import("expo-file-system");
  const file = new File(Paths.cache, CACHE_FILE);
  const pending = new File(Paths.cache, CACHE_PENDING);

  if (!pending.exists) pending.create();
  await pending.write(JSON.stringify(contents));
  await pending.move(file, { overwrite: true });
}

const tmdbKind = (kind: TitleKind): TmdbKind => (kind === "movie" ? "movie" : "tv");

export interface AndroidMetadataOptions {
  readonly key?: string;
  readonly api?: string | undefined;
  readonly region?: string;
  readonly fetch?: typeof fetch;
  readonly read?: () => Promise<Json>;
  readonly write?: (file: MetadataFile) => Promise<void>;
  readonly now?: () => number;
}

/**
 * Creates a TMDB MetadataPort backed by core's metadataStore. Returns undefined when no key is
 * configured and no custom key was passed, so builds without a key perform no TMDB requests.
 */
export function createAndroidMetadata(
  options: AndroidMetadataOptions = {},
): MetadataPort | undefined {
  const key = (options.key ?? builtInKey()).trim();

  if (!key) return undefined;
  const api = options.api !== undefined ? options.api : tmdbApi();

  const rawClient = tmdb({
    key,
    ...defined({ api: api || undefined, fetch: options.fetch }),
  });

  const rawRead = options.read ?? readCache;
  const rawWrite = options.write ?? writeCache;

  let contentRevision = 0;
  let hasContent = false;
  let cacheUnreadable = false;
  let refused = false;
  let titlesDone = false;
  let lastWanted: readonly Wanted[] = [];
  let lastLanguage = "en";
  let lastLookupState: MetadataLookupState = "idle";
  const wantedMovies = new Set<string>();
  const answeredMovies = new Set<string>();
  const failedMovies = new Set<string>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of [...listeners]) listener();
  };

  function hasUnansweredMovie(): boolean {
    for (const id of wantedMovies) {
      if (!answeredMovies.has(id) && store.get("movie", id) === null) return true;
    }

    return false;
  }

  function computeLookupState(): MetadataLookupState {
    if (wantedMovies.size === 0) return "idle";
    const status = store.status();

    if (refused || status.refused) return "refused";

    if (titlesDone || !status.fetching) {
      if (failedMovies.size > 0 || hasUnansweredMovie()) return "failed";

      return "ready";
    }

    return "fetching";
  }

  function syncLookupState() {
    const nextState = computeLookupState();

    if (nextState !== lastLookupState) {
      lastLookupState = nextState;
      emit();
    }
  }

  // Observe movie detail outcomes and the fetchTitles -> fetchServices boundary directly so movie
  // renewal failures and service-crawl delays never hide a failed movie lookup on Home.
  const trackedClient: Tmdb = {
    ...rawClient,
    async details(kind, id, language, signal) {
      try {
        const result = await rawClient.details(kind, id, language, signal);

        if (kind === "movie" && !signal?.aborted) {
          failedMovies.delete(id);
          answeredMovies.add(id);
        }

        return result;
      } catch (cause) {
        if (signal?.aborted) throw cause;

        if (cause instanceof TmdbError && cause.failure.kind === "refused") {
          refused = true;
          syncLookupState();
          throw cause;
        }

        if (kind === "movie") {
          if (cause instanceof TmdbError && cause.failure.kind === "missing") {
            failedMovies.delete(id);
            answeredMovies.add(id);
          } else {
            failedMovies.add(id);
          }
        }

        throw cause;
      }
    },
    services(kind, region, signal) {
      if (!signal?.aborted && !titlesDone) {
        titlesDone = true;
        syncLookupState();
      }

      return rawClient.services(kind, region, signal);
    },
  };

  const store = metadataStore({
    read: async () => {
      try {
        const value = await rawRead();
        cacheUnreadable = false;

        return value;
      } catch (cause) {
        cacheUnreadable = true;
        throw cause;
      }
    },
    write: async (contents) => {
      if (cacheUnreadable) throw new Error("Metadata cache unreadable");

      await rawWrite(contents);
    },
    client: trackedClient,
    region: options.region ?? deviceRegion(),
    ...defined({ now: options.now }),
    onChange: ({ content }) => {
      if (content) {
        hasContent = true;
        contentRevision += 1;
      }

      const status = store.status();

      if (!status.fetching) titlesDone = true;

      const nextState = computeLookupState();
      const stateChanged = nextState !== lastLookupState;
      lastLookupState = nextState;

      if (content || stateChanged) emit();
    },
  });

  function beginDemand(titles: readonly Wanted[], language: string, forceRestart = false) {
    lastWanted = titles;
    lastLanguage = language;
    wantedMovies.clear();

    for (const title of titles) {
      if (title.kind === "movie") wantedMovies.add(title.tmdbId);
    }

    for (const id of [...failedMovies]) {
      if (!wantedMovies.has(id)) failedMovies.delete(id);
    }

    for (const id of [...answeredMovies]) {
      if (!wantedMovies.has(id)) answeredMovies.delete(id);
    }

    if (forceRestart) {
      failedMovies.clear();
      titlesDone = false;

      if (cacheUnreadable) {
        void rawRead().then(
          () => {
            cacheUnreadable = false;
          },
          () => {},
        );
      }

      // Abort any in-progress services crawl so failed movies are retried immediately.
      if (store.status().fetching) store.want([], language);
    } else if (titles.length > 0) {
      titlesDone = false;
    }

    store.want(titles, language);

    if (!store.status().fetching) titlesDone = true;
    syncLookupState();
  }

  return {
    facts: {
      get: (kind, id) => (hasContent ? store.get(kind, id) : null),
      name: (kind, id, lang) => (hasContent ? store.name(kind, id, lang) : null),
      services: (kind) => (hasContent ? store.services(kind) : []),
      expiresAt: (kind, id) => (hasContent ? store.expiresAt(kind, id) : Infinity),
    },
    revision: () => contentRevision,
    subscribe(listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    want(titles, language) {
      beginDemand(titles, language, false);
    },
    lookupState: () => lastLookupState,
    retry() {
      if (lastWanted.length === 0) return;
      beginDemand(lastWanted, lastLanguage, true);
    },
    async about(kind, id, language) {
      try {
        return await rawClient.about(tmdbKind(kind), id, language);
      } catch (cause) {
        if (cause instanceof TmdbError && cause.failure.kind === "missing") return null;
        throw cause;
      }
    },
    close: () => store.close(),
  };
}
