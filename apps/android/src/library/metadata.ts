import type { Json } from "@mrstreamer/contracts/json";
import type { TitleKind } from "@mrstreamer/contracts/ondemand";
import { defined } from "@mrstreamer/core/defined";
import { TMDB_EXPIRE_MS } from "@mrstreamer/core/metadata/policy";
import { MetadataFile, metadataStore, type Wanted } from "@mrstreamer/core/metadata/store";
import { tmdb, TmdbError, type Tmdb, type TmdbKind } from "@mrstreamer/core/metadata/tmdb";
import { type } from "arktype";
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
  const raw = await file.text();

  try {
    return JSON.parse(raw) as Json;
  } catch (cause) {
    // Truncated or corrupt JSON in the cache file is rebuilt like an invalid schema,
    // while I/O failures from file.text() propagate so the file is preserved and retryable.
    if (cause instanceof SyntaxError) return null;
    throw cause;
  }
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

function sameWanted(a: readonly Wanted[], b: readonly Wanted[]): boolean {
  return (
    a.length === b.length &&
    a.every((item, index) => {
      const other = b[index];

      return (
        other !== undefined &&
        item.kind === other.kind &&
        item.tmdbId === other.tmdbId &&
        item.addedAt === other.addedAt
      );
    })
  );
}

function mergeMetadataFiles(
  diskRaw: Json,
  pending: MetadataFile | null,
  currentTime: number,
): Json {
  if (!pending) return diskRaw;
  const parsed = diskRaw === null ? null : MetadataFile()(diskRaw);

  if (!parsed || parsed instanceof type.errors) return pending;

  const entries: MetadataFile["entries"] = {};

  for (const [key, entry] of Object.entries(parsed.entries)) {
    if (currentTime - entry.at < TMDB_EXPIRE_MS) entries[key] = entry;
  }

  for (const [key, entry] of Object.entries(pending.entries)) {
    if (currentTime - entry.at >= TMDB_EXPIRE_MS) continue;
    const existing = entries[key];

    if (!existing) {
      entries[key] = entry;
      continue;
    }

    const newer = entry.at >= existing.at ? entry : existing;
    const older = entry.at >= existing.at ? existing : entry;

    if (newer.missing) {
      entries[key] = newer;
    } else {
      const names = older.names || newer.names ? { ...older.names, ...newer.names } : undefined;

      entries[key] = names ? { ...newer, names } : newer;
    }
  }

  const parsedServices =
    parsed.services && currentTime - parsed.services.at < TMDB_EXPIRE_MS ? parsed.services : null;

  const pendingServices =
    pending.services && currentTime - pending.services.at < TMDB_EXPIRE_MS
      ? pending.services
      : null;

  const services =
    pendingServices && (!parsedServices || pendingServices.at >= parsedServices.at)
      ? pendingServices
      : parsedServices;

  return { version: 1, entries, services };
}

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
  const now = options.now ?? Date.now;
  const region = options.region ?? deviceRegion();

  let contentRevision = 0;
  let hasContent = false;
  let cacheUnreadable = false;
  let refused = false;
  let titlesDone = false;
  let moviesSettled = false;
  let closed = false;
  let runToken = 0;
  let inFlightMovies = 0;
  let recovering: Promise<void> | null = null;
  let lastWanted: readonly Wanted[] = [];
  let lastLanguage = "en";
  let lastLookupState: MetadataLookupState = "idle";
  const wantedMovies = new Set<string>();
  const answeredMovies = new Set<string>();
  const cachedMissingMovies = new Map<string, number>();
  const failedMovies = new Set<string>();
  const settledFailedMovies = new Set<string>();
  const movieAttempts = new Map<string, number>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of [...listeners]) listener();
  };

  const MissingEntry = type({ missing: "true", at: "number" });

  function recordMissingFromCache(raw: Json) {
    if (!type.keywords.object.root.allows(raw) || Array.isArray(raw)) return;
    const entries = raw.entries;

    if (!type.keywords.object.root.allows(entries) || Array.isArray(entries)) return;
    const current = now();

    for (const [entryKey, entry] of Object.entries(entries)) {
      if (!entryKey.startsWith("movie:")) continue;

      // Most entries are movies TMDB knows: calling the type would build an error for each one.
      if (MissingEntry.allows(entry) && current - entry.at < TMDB_EXPIRE_MS) {
        cachedMissingMovies.set(entryKey.slice("movie:".length), entry.at);
      }
    }
  }

  function isKnownMovie(id: string): boolean {
    if (answeredMovies.has(id) || currentStore.store.get("movie", id) !== null) return true;
    const missingAt = cachedMissingMovies.get(id);

    return missingAt !== undefined && now() - missingAt < TMDB_EXPIRE_MS;
  }

  function hasUnansweredMovie(): boolean {
    for (const id of wantedMovies) {
      if (!isKnownMovie(id)) return true;
    }

    return false;
  }

  function allMoviesSettled(): boolean {
    if (inFlightMovies > 0) return false;

    for (const id of wantedMovies) {
      if (settledFailedMovies.has(id)) continue;

      if (failedMovies.has(id)) return false;

      if (!isKnownMovie(id)) return false;
    }

    return true;
  }

  function computeLookupState(): MetadataLookupState {
    if (wantedMovies.size === 0) return "idle";
    const status = currentStore.store.status();

    if (refused || status.refused) return "refused";

    if (moviesSettled || titlesDone || !status.fetching) {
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

  function updateMovieSettlement() {
    if (!moviesSettled && wantedMovies.size > 0 && allMoviesSettled()) {
      moviesSettled = true;
      syncLookupState();
    }
  }

  // Observe movie detail outcomes and the fetchTitles -> fetchServices boundary directly so movie
  // renewal failures, slow series and service crawls never hide a failed movie lookup on Home.
  const trackedClient: Tmdb = {
    ...rawClient,
    async details(kind, id, language, signal) {
      const token = runToken;

      if (kind === "movie") inFlightMovies += 1;

      try {
        const result = await rawClient.details(kind, id, language, signal);

        if (kind === "movie" && token === runToken)
          inFlightMovies = Math.max(0, inFlightMovies - 1);

        if (kind === "movie" && !signal?.aborted && token === runToken) {
          failedMovies.delete(id);
          settledFailedMovies.delete(id);
          movieAttempts.delete(id);
          cachedMissingMovies.delete(id);
          answeredMovies.add(id);
          updateMovieSettlement();
        }

        return result;
      } catch (cause) {
        if (kind === "movie" && token === runToken)
          inFlightMovies = Math.max(0, inFlightMovies - 1);

        if (signal?.aborted) throw cause;

        if (cause instanceof TmdbError && cause.failure.kind === "refused") {
          refused = true;
          syncLookupState();
          throw cause;
        }

        if (kind === "movie" && token === runToken) {
          if (cause instanceof TmdbError && cause.failure.kind === "missing") {
            failedMovies.delete(id);
            settledFailedMovies.delete(id);
            movieAttempts.delete(id);
            cachedMissingMovies.set(id, now());
            answeredMovies.add(id);
          } else if (!(cause instanceof TmdbError)) {
            // Core's ask() abandons unexpected non-TmdbError failures immediately without retrying.
            failedMovies.add(id);
            settledFailedMovies.add(id);
          } else {
            failedMovies.add(id);
            const tries = (movieAttempts.get(id) ?? 0) + 1;
            movieAttempts.set(id, tries);

            if (tries >= 3) settledFailedMovies.add(id);
          }

          updateMovieSettlement();
        }

        throw cause;
      }
    },
    services(kind, watchRegion, signal) {
      if (!signal?.aborted && !titlesDone) {
        titlesDone = true;
        moviesSettled = true;
        syncLookupState();
      }

      return rawClient.services(kind, watchRegion, signal);
    },
  };

  interface StoreHandle {
    readonly store: ReturnType<typeof metadataStore>;
    readonly snapshot: () => MetadataFile | null;
  }

  function makeStore(readSource: () => Promise<Json>): StoreHandle {
    let storeCanWrite = true;
    let lastSnapshot: MetadataFile | null = null;

    const created = metadataStore({
      read: async () => {
        try {
          const value = await readSource();
          recordMissingFromCache(value);
          cacheUnreadable = false;

          return value;
        } catch (cause) {
          storeCanWrite = false;
          cacheUnreadable = true;
          throw cause;
        }
      },
      write: async (contents) => {
        if (!storeCanWrite || cacheUnreadable) {
          lastSnapshot = structuredClone(contents);
          throw new Error("Metadata cache unreadable");
        }

        await rawWrite(contents);
      },
      client: trackedClient,
      region,
      ...defined({ now: options.now }),
      onChange: ({ content }) => {
        if (currentStore.store !== created) return;

        if (content) {
          hasContent = true;
          contentRevision += 1;
        }

        const status = created.status();

        if (!status.fetching) {
          titlesDone = true;
          moviesSettled = true;
        }

        const nextState = computeLookupState();
        const stateChanged = nextState !== lastLookupState;
        lastLookupState = nextState;

        if (content || stateChanged) emit();
      },
    });

    return { store: created, snapshot: () => lastSnapshot };
  }

  let currentStore = makeStore(rawRead);

  function beginDemand(titles: readonly Wanted[], language: string, forceRestart = false) {
    if (closed) return;

    // Identical demand while already running preserves movie/title settlement state.
    if (
      !forceRestart &&
      currentStore.store.status().fetching &&
      lastLanguage === language &&
      sameWanted(lastWanted, titles)
    ) {
      lastWanted = titles;
      currentStore.store.want(titles, language);

      return;
    }

    const languageChanged = lastLanguage !== language;
    lastWanted = titles;
    lastLanguage = language;
    wantedMovies.clear();

    for (const title of titles) {
      if (title.kind === "movie") wantedMovies.add(title.tmdbId);
    }

    if (languageChanged) {
      failedMovies.clear();
      settledFailedMovies.clear();
      answeredMovies.clear();
    } else {
      for (const id of [...failedMovies]) {
        if (!wantedMovies.has(id)) failedMovies.delete(id);
      }

      for (const id of [...settledFailedMovies]) {
        if (!wantedMovies.has(id)) settledFailedMovies.delete(id);
      }

      for (const id of [...answeredMovies]) {
        if (!wantedMovies.has(id)) answeredMovies.delete(id);
      }
    }

    runToken += 1;
    inFlightMovies = 0;
    movieAttempts.clear();

    if (forceRestart) {
      failedMovies.clear();
      settledFailedMovies.clear();
      titlesDone = false;
      moviesSettled = false;

      // Abort any in-progress services or series crawl so failed movies retry immediately.
      if (currentStore.store.status().fetching) currentStore.store.want([], language);
    } else if (titles.length > 0) {
      titlesDone = false;
      moviesSettled = false;
    }

    currentStore.store.want(titles, language);

    if (!currentStore.store.status().fetching) {
      titlesDone = true;
      moviesSettled = true;
    }

    syncLookupState();
  }

  function retryWithRecovery() {
    if (closed || lastWanted.length === 0) return;

    if (!cacheUnreadable) {
      beginDemand(lastWanted, lastLanguage, true);

      return;
    }

    if (recovering) return;

    // Re-read the cache file before permitting writes; merge any live in-memory answers from the
    // previous store with the recovered disk entries so neither earlier disk entries nor recent
    // lookups are lost.
    recovering = rawRead()
      .then(
        async (recovered) => {
          if (closed) return;
          const previous = currentStore;
          await previous.store.close().catch(() => undefined);

          if (closed) return;
          const pending = previous.snapshot();
          const merged = mergeMetadataFiles(recovered, pending, now());

          if (pending && (Object.keys(pending.entries).length > 0 || pending.services !== null)) {
            const parsed = MetadataFile()(merged);

            if (!(parsed instanceof type.errors)) {
              await rawWrite(parsed).catch(() => undefined);
            }
          }

          currentStore = makeStore(async () => merged);
          cacheUnreadable = false;
          beginDemand(lastWanted, lastLanguage, true);
        },
        () => {
          if (!closed) beginDemand(lastWanted, lastLanguage, true);
        },
      )
      .finally(() => {
        recovering = null;
      });
  }

  return {
    facts: {
      get: (kind, id) => (hasContent ? currentStore.store.get(kind, id) : null),
      name: (kind, id, lang) => (hasContent ? currentStore.store.name(kind, id, lang) : null),
      services: (kind) => (hasContent ? currentStore.store.services(kind) : []),
      expiresAt: (kind, id) => (hasContent ? currentStore.store.expiresAt(kind, id) : Infinity),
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
    retry: retryWithRecovery,
    async about(kind, id, language) {
      try {
        return await rawClient.about(tmdbKind(kind), id, language);
      } catch (cause) {
        if (cause instanceof TmdbError && cause.failure.kind === "missing") return null;
        throw cause;
      }
    },
    async close() {
      closed = true;

      if (recovering) await recovering.catch(() => undefined);
      await currentStore.store.close();
    },
  };
}
