import { playSource, providerRequired } from "../preview/session.ts";
import type { TitleVersion } from "@mrstreamer/contracts/ondemand";
import type { PlayIntent } from "../player/intent.ts";
import { store } from "../platform/store.ts";
import type { DetailState } from "./model.ts";

/** Provider ids stay opaque. A series action always names an episode as well as its version. */
export type MediaIdentity = {
  readonly sourceId: string;
  readonly titleKey: string;
  readonly titleId: string;
  readonly version: TitleVersion;
} & ({ readonly kind: "movie" } | { readonly kind: "episode"; readonly episodeId: string });

export interface DownloadIntent {
  readonly action: "download";
  readonly media: MediaIdentity;
}

export interface IntentHandlers {
  /** `details` are the version's own, read by this same tap: Play then doesn't read them again. */
  readonly play?: (
    intent: PlayIntent,
    media?: MediaIdentity,
    details?: DetailState,
  ) => void | Promise<void>;
  readonly download?: (intent: DownloadIntent) => void;
}

/** Feature owners register here. Unregistering an older owner cannot remove its successor. */
export function intentRegistry(
  admit?: (sourceId: string | undefined, action: "play" | "download") => boolean,
) {
  const state = store<IntentHandlers>({});

  return {
    state,
    register(registered: IntentHandlers) {
      const { play, download } = registered;
      const handlers = { ...registered };

      // Forwards the caller's exact arguments, so owners see the same call they were made.
      if (admit && play)
        handlers.play = (...args) =>
          args[0].kind === "file" || admit(playSource(args[0]), "play") ? play(...args) : undefined;

      if (admit && download)
        handlers.download = (intent) => {
          if (admit(intent.media.sourceId, "download")) download(intent);
        };

      state.set((current) => ({ ...current, ...handlers }));

      return () => {
        const next = { ...state.get() };

        for (const action of ["play", "download"] as const) {
          if (handlers[action] && next[action] === handlers[action]) delete next[action];
        }

        state.set(next);
      };
    },
  };
}

export const libraryIntents = intentRegistry(
  (sourceId, action) => !providerRequired(action, sourceId),
);

/** Downloads owns the words and actions; Library only renders this optional presentation. */
export interface DownloadPresentation {
  readonly text: string;
  readonly label: string;
  readonly icon: "done" | "stop" | "empty" | "retry";
  /** The quarters of the ring around its icon that are lit, 0 to 4: the first as bytes arrive. */
  readonly quarters: number;
  readonly activate: () => void;
}

export interface DownloadPresentationAdapter {
  readonly read: (media: MediaIdentity) => DownloadPresentation | undefined;
  readonly subscribe: (listener: () => void) => () => void;
  /** `media`'s change token for useSyncExternalStore: equal strings mean nothing to redraw. */
  readonly snapshot: (media: MediaIdentity) => string;
}

/** Single-adapter store whose unregister removes only the registration it came from. */
export function adapterRegistry<T>() {
  const state = store<T | undefined>(undefined);

  return {
    state,
    register(adapter: T) {
      state.set(adapter);

      return () => {
        if (state.get() === adapter) state.set(undefined);
      };
    },
  };
}

export const libraryDownloads = adapterRegistry<DownloadPresentationAdapter>();

/**
 * A line Details docks above the navigation bar: a kept episode mark with Undo, or a refused one
 * with Try again. Details dismisses it when it closes.
 */
export interface ViewingNotice {
  readonly message: string;
  readonly failed: boolean;
  readonly action: string;
  run(): void;
  dismiss(): void;
}

/** Viewing owns persistence and failure presentation; Library exposes current title/episode facts. */
export interface ViewingPresentationAdapter {
  subscribe(listener: () => void): () => void;
  snapshot(): number;
  watchlist(title: import("@mrstreamer/contracts/ondemand").Title): {
    label: string;
    activate(): void;
    available?: boolean;
  };
  /** An episode's mark, hidden while its saved state is unavailable. */
  episode(
    title: import("@mrstreamer/contracts/ondemand").Title,
    episode: import("@mrstreamer/contracts/ondemand").Episode,
  ): { label: string; activate(): void; detail?: string; available?: boolean };
  /** The primary series action, absent until the selected version's saved history is readable. */
  series?(
    title: import("@mrstreamer/contracts/ondemand").Title,
    details: import("@mrstreamer/contracts/ondemand").SeriesDetails,
  ):
    | {
        episode: import("@mrstreamer/contracts/ondemand").Episode;
        resumeAt: number;
        resumed: boolean;
      }
    | undefined;
  notice(): ViewingNotice | null;
  /** Names what is about to start. Only Play calls it, as it admits a tap, never the tap itself. */
  play(media: MediaIdentity, episode?: { season: number; number: number }): void;
}

export const libraryViewing = adapterRegistry<ViewingPresentationAdapter>();
