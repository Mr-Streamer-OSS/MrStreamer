import { preview } from "../preview/session.ts";
import { exampleLibrary } from "../preview/library.ts";
import { useEffect, useSyncExternalStore } from "react";
import { store } from "../platform/store.ts";
import type { OwnedId } from "@mrstreamer/contracts/subscription";
import { currentLanguage, onLanguageChange } from "@mrstreamer/core/i18n";
import { sources } from "../bootstrap/sources.ts";
import type { OnDemandReader } from "../connect/sources.ts";
import { createAndroidMetadata } from "./metadata.ts";
import { libraryModel, type MetadataPort, type LibrarySource } from "./model.ts";

const revision = store(0);

/** Whether a screen that shows titles has opened, from then on. */
const opened = store(false);

/**
 * Resolves once source `id`'s channels are listed or failed, it is gone, or a screen that shows
 * titles opens; rejects once `signal` aborts. The app opens on Live, and the movie and series
 * lists, several times longer than the channels, would share the connection and the JS thread.
 */
function channelsFirst(id: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();

    const loading = () => {
      const state = sources.state.get();

      return (
        state.kind === "ready" &&
        state.sources.some((source) => source.id === id && source.channels.kind === "loading")
      );
    };

    const end = () => {
      for (const stop of stops) stop();
      signal.removeEventListener("abort", abort);
    };

    const abort = () => {
      end();
      reject(signal.reason);
    };

    const check = () => {
      if (loading() && !opened.get()) return;
      end();
      resolve();
    };

    const stops = [sources.state.subscribe(check), opened.subscribe(check)];
    signal.addEventListener("abort", abort);
    check();
  });
}

/** Undefined means use default env-backed TMDB metadata; null means explicitly disabled. */
let metadataOverride: MetadataPort | null | undefined;
let ownedMetadata: MetadataPort | undefined;
let model: ReturnType<typeof libraryModel> | undefined;
let stop: (() => void) | undefined;

function teardown() {
  model?.dispose();
  model = undefined;
  stop?.();
  stop = undefined;

  if (ownedMetadata) {
    const closing = ownedMetadata;
    ownedMetadata = undefined;
    void closing.close?.().catch(() => undefined);
  }
}

/** Settings owns consent/key changes. Replacing the port also replaces all in-memory metadata. */
export function setLibraryMetadata(port: MetadataPort | undefined) {
  metadataOverride = port ?? null;
  teardown();
  revision.set((n) => n + 1);
}

/** Restores the default built-in TMDB metadata port (used by tests after overriding). */
export function resetLibraryMetadata() {
  metadataOverride = undefined;
  teardown();
  revision.set((n) => n + 1);
}

function resolveMetadata(): MetadataPort | undefined {
  if (metadataOverride !== undefined) return metadataOverride ?? undefined;

  return (ownedMetadata ??= createAndroidMetadata());
}

/** Starts on first library screen; source replacement/removal immediately rebuilds its lists. */
export function library() {
  if (model) return model;

  /** Aborted once another refresh begins or the library is replaced, which end its waits. */
  let reading = new AbortController();

  const listed = libraryModel({
    language: () => currentLanguage().locale.split("-")[0]!,
    metadata: resolveMetadata(),
    sources: () => {
      const state = sources.state.get();

      return state.kind !== "ready"
        ? []
        : state.sources.flatMap<LibrarySource>((source) => {
            if (source.kind === "m3u") return [];
            const reader = sources.onDemand(source.id);

            return reader
              ? [
                  {
                    id: source.id,
                    label: source.label,
                    reader,
                    catalogue: async () => {
                      const { signal } = reading;
                      await channelsFirst(source.id, signal);
                      signal.throwIfAborted();

                      return reader.onDemandCatalogue();
                    },
                    details: (kind: "movie" | "series", id: string) =>
                      kind === "movie" ? reader.movieDetails(id) : reader.seriesDetails(id),
                  },
                ]
              : [
                  {
                    id: source.id,
                    label: source.label,
                    needsLogin: true,
                    catalogue: async () => {
                      throw new Error("Login unavailable");
                    },
                    details: async () => {
                      throw new Error("Login unavailable");
                    },
                  },
                ];
          });
    },
  });

  const made: typeof listed = {
    ...listed,
    refresh() {
      reading.abort();
      reading = new AbortController();

      return listed.refresh();
    },
    dispose() {
      reading.abort();
      listed.dispose();
    },
  };

  model = made;

  const identities = () => {
    const state = sources.state.get();

    return new Map(
      state.kind === "ready"
        ? state.sources
            .filter((s) => s.kind === "xtream")
            .map((s) => [s.id, sources.onDemand(s.id)] as const)
        : [],
    );
  };

  let previous = identities();

  const stopSources = sources.state.subscribe(() => {
    const next = identities();

    if (
      next.size === previous.size &&
      [...next].every(([id, reader]) => previous.has(id) && previous.get(id) === reader)
    )
      return;
    previous = next;
    void made.refresh();
  });

  const stopLanguage = onLanguageChange(() => {
    made.syncMetadata();
  });

  stop = () => {
    stopSources();
    stopLanguage();
  };

  void made.refresh();

  return made;
}

/** The library once something started it, for what reads from it but must not start its reads. */
export const startedLibrary = () => model;

/** What `read` answers, or null once it fails or `signal` aborts, whichever is first. */
function whileWanted<T>(read: Promise<T>, signal: AbortSignal): Promise<T | null> {
  return new Promise((resolve) => {
    const end = (value: T | null) => {
      signal.removeEventListener("abort", stop);
      resolve(value);
    };

    const stop = () => end(null);
    signal.addEventListener("abort", stop);
    read.then(end, stop);
  });
}

/**
 * Movie version `owned` as `reader`'s login lists it: in the lists that show, else in those a
 * refresh is reading now, which asking the provider ourselves would stop. Null when neither has it,
 * another login took over or `signal` aborted.
 */
export async function listedMovie(owned: OwnedId, reader: OnDemandReader, signal: AbortSignal) {
  let read: ReturnType<ReturnType<typeof libraryModel>["reading"]>;

  // Another refresh, or another library, can take over while this waits.
  while (model && !signal.aborted) {
    const shown = model.listing("movie", owned, reader);

    if (shown) return shown;
    const next = model.reading(reader);

    if (!next || next === read) return null;
    read = next;
    const lists = await whileWanted(read, signal);
    const movie = lists?.movies.find(({ id }) => id === owned.id);

    if (movie) return movie;
  }

  return null;
}

/** Rebind mounted screens after Settings changes metadata access. */
export function useLibraryModel(injected?: ReturnType<typeof libraryModel>) {
  useSyncExternalStore(revision.subscribe, revision.get);

  const browsing = useSyncExternalStore(preview.subscribe, preview.get);
  const active = injected ?? (browsing ? exampleLibrary : library());
  const own = !injected && !browsing;

  useEffect(() => {
    if (own) opened.set(true);
  }, [own]);

  useSyncExternalStore(
    active.metadata?.subscribe ?? noSubscription,
    active.metadata?.revision ?? noRevision,
  );

  return active;
}

const noSubscription = () => () => {};
const noRevision = () => 0;
