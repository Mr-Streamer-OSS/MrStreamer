import { preview } from "../preview/session.ts";
import { exampleLibrary } from "../preview/library.ts";
import { useSyncExternalStore } from "react";
import { store } from "../platform/store.ts";
import { currentLanguage, onLanguageChange } from "@mrstreamer/core/i18n";
import { sources } from "../bootstrap/sources.ts";
import { createAndroidMetadata } from "./metadata.ts";
import { libraryModel, type MetadataPort, type LibrarySource } from "./model.ts";

const revision = store(0);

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

  const made = libraryModel({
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
                    catalogue: () => reader.onDemandCatalogue(),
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

/** Rebind mounted screens after Settings changes metadata access. */
export function useLibraryModel(injected?: ReturnType<typeof libraryModel>) {
  useSyncExternalStore(revision.subscribe, revision.get);

  const browsing = useSyncExternalStore(preview.subscribe, preview.get);
  const active = injected ?? (browsing ? exampleLibrary : library());
  useSyncExternalStore(
    active.metadata?.subscribe ?? noSubscription,
    active.metadata?.revision ?? noRevision,
  );

  return active;
}

const noSubscription = () => () => {};
const noRevision = () => 0;
