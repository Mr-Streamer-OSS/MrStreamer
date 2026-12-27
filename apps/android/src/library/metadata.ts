import type { Json } from "@mrstreamer/contracts/json";
import type { TitleKind } from "@mrstreamer/contracts/ondemand";
import { defined } from "@mrstreamer/core/defined";
import {
  metadataStore,
  type MetadataFile,
  type MetadataStatus,
  type Wanted,
} from "@mrstreamer/core/metadata/store";
import { tmdb, TmdbError, type TmdbKind } from "@mrstreamer/core/metadata/tmdb";
import type { MetadataLookupState, MetadataPort } from "./model.ts";

// Android's TMDB metadata owner, reusing core's shared metadataStore and tmdb client as iOS does
// (apps/ios/src/titles.ts). Reads the app's built-in EXPO_PUBLIC_TMDB_KEY (and optional test
// override EXPO_PUBLIC_TMDB_API), caches answers in Paths.cache/tmdb.json, keeps cached facts on
// failure, and separates content revisions (which rebuild collections) from lookup status notices.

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

function lookupStateOf(hasClient: boolean, status: MetadataStatus): MetadataLookupState {
  if (!hasClient || status.wanted === 0) return "idle";

  if (status.refused) return "refused";

  if (status.fetching) return "fetching";

  return status.known < status.wanted ? "failed" : "ready";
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

  const client = tmdb({
    key,
    ...defined({ api: api || undefined, fetch: options.fetch }),
  });

  let contentRevision = 0;
  let lastWanted: readonly Wanted[] = [];
  let lastLanguage = "en";
  let lastLookupState: MetadataLookupState = "idle";
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of [...listeners]) listener();
  };

  const store = metadataStore({
    read: options.read ?? readCache,
    write: options.write ?? writeCache,
    client,
    region: options.region ?? deviceRegion(),
    ...defined({ now: options.now }),
    onChange: ({ content }) => {
      const nextState = lookupStateOf(true, store.status());
      const stateChanged = nextState !== lastLookupState;
      lastLookupState = nextState;

      if (content) contentRevision += 1;

      if (content || stateChanged) emit();
    },
  });

  const syncLookupState = () => {
    const nextState = lookupStateOf(true, store.status());

    if (nextState !== lastLookupState) {
      lastLookupState = nextState;
      emit();
    }
  };

  return {
    facts: {
      get: store.get,
      name: store.name,
      services: store.services,
      expiresAt: store.expiresAt,
    },
    revision: () => contentRevision,
    subscribe(listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    want(titles, language) {
      lastWanted = titles;
      lastLanguage = language;
      store.want(titles, language);
      syncLookupState();
    },
    lookupState: () => lastLookupState,
    retry() {
      if (lastWanted.length === 0) return;
      store.want(lastWanted, lastLanguage);
      syncLookupState();
    },
    async about(kind, id, language) {
      try {
        return await client.about(tmdbKind(kind), id, language);
      } catch (cause) {
        if (cause instanceof TmdbError && cause.failure.kind === "missing") return null;
        throw cause;
      }
    },
    close: () => store.close(),
  };
}
