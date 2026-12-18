// Picture and sound adjustments: the viewer's sound timing, leveling, aspect, crop and zoom for
// everything that plays on this computer. They are kept in the viewing preferences and apply at
// once to what plays, live channels, titles and downloads alike; sound.ts applies the sound part
// to the media elements the engines play in, and an adjusted <Picture> the picture part. Earlier
// sound (`soundAdvanceMs`) is stored beside `playbackAdjustments` so 0.0.24 still reads the rest.
//
// The query cache owns what is saved. This holds what plays: the latest choice, while it is saved,
// and the saved one otherwise. A choice that can't be saved goes back to the saved one and stays
// as `failed`, to say so and to try again.
//
// A receiver on the network plays the stream as sent: none of this reaches it, and
// `useAdjustmentsRefusal` says so while one has playback.
import type { QueryClient } from "@tanstack/react-query";
import { createStore, useStore } from "zustand";
import {
  DEFAULT_PLAYBACK_ADJUSTMENTS,
  soundTimingMs,
  splitSoundTiming,
  type PlaybackAdjustments,
  type Preferences,
} from "@mrstreamer/contracts/preferences";
import { t } from "@mrstreamer/core/i18n";
import { appError, describeError } from "../lib/errors.ts";
import { readPreferences, updatePreferences } from "../lib/preferences.ts";
import { profileOwner, currentProfile } from "../lib/ipc.ts";
import { receiverName, receiverOf, useOutput } from "./output.ts";
import { setSound } from "./sound.ts";

/** Whether the active local playback route can play sound earlier than the picture. */
export type SoundAdvanceSupport =
  | { readonly supported: true }
  | { readonly supported: false; readonly reason: "hls" | "recording" | "stream" };

export type PlaybackAdjustmentsChange = Partial<PlaybackAdjustments> & {
  readonly soundAdvanceMs?: number;
};

interface ResolvedSettings {
  readonly adjustments: PlaybackAdjustments;
  readonly soundAdvanceMs: number;
}

export interface AdjustmentsState {
  /** What plays now: the latest choice while it is saved, the saved one otherwise. */
  readonly adjustments: PlaybackAdjustments;
  /** Earlier-sound setting in milliseconds (0..SOUND_ADVANCE_MAX_MS), kept beside `adjustments`. */
  readonly soundAdvanceMs: number;
  /**
   * The last choice that could not be saved and what went wrong, translated. Playback went back to
   * the saved adjustments. Null once another choice is made.
   */
  readonly failed: {
    readonly kind: "save" | "sound";
    readonly owner: ReturnType<typeof profileOwner>;
    readonly adjustments: PlaybackAdjustments;
    readonly soundAdvanceMs: number;
    readonly message: string;
  } | null;
}

const DEFAULT_SETTINGS: ResolvedSettings = {
  adjustments: DEFAULT_PLAYBACK_ADJUSTMENTS,
  soundAdvanceMs: 0,
};

const store = createStore<AdjustmentsState>(() => ({
  ...DEFAULT_SETTINGS,
  failed: null,
}));

const advanceListeners = new Set<(soundAdvanceMs: number) => void>();

/** The choice on its way to the file; only its own answer may settle it. */
let pending: ResolvedSettings | null = null;
let owner = profileOwner();
let operation = 0;

function play(
  settings: ResolvedSettings,
  identity: number,
  captured: ReturnType<typeof profileOwner>,
): Promise<void> {
  const previousAdvance = store.getState().soundAdvanceMs;
  store.setState({
    adjustments: settings.adjustments,
    soundAdvanceMs: settings.soundAdvanceMs,
  });

  const promise = setSound(
    { ...settings.adjustments, soundAdvanceMs: settings.soundAdvanceMs },
    (cause) => {
      if (identity !== operation || !currentProfile(captured)) return;

      // Keep an unsaved choice retryable across playback lifecycle failures and recovery.
      if (store.getState().failed?.kind === "save") return;

      if (cause === null) {
        if (store.getState().failed?.kind === "sound") store.setState({ failed: null });
      } else {
        store.setState({
          failed: {
            kind: "sound",
            owner: captured,
            adjustments: settings.adjustments,
            soundAdvanceMs: settings.soundAdvanceMs,
            message: describeError(appError(cause)),
          },
        });
      }
    },
  );

  if (previousAdvance !== settings.soundAdvanceMs) {
    for (const listener of advanceListeners) listener(settings.soundAdvanceMs);
  }

  return promise;
}

function saved(preferences: Preferences | undefined): ResolvedSettings {
  const base = preferences?.playbackAdjustments ?? DEFAULT_PLAYBACK_ADJUSTMENTS;
  const { soundDelayMs, soundAdvanceMs } = splitSoundTiming(soundTimingMs(preferences));

  return {
    adjustments: { ...base, soundDelayMs },
    soundAdvanceMs,
  };
}

/** Reads the adjustments in a component. */
export function usePlaybackAdjustments<T>(selector: (state: AdjustmentsState) => T): T {
  return useStore(store, selector);
}

/** The active profile's earlier-sound setting in milliseconds (0 when delay or stream-native). */
export function currentSoundAdvanceMs(): number {
  return store.getState().soundAdvanceMs;
}

/** Subscribes to changes in the active earlier-sound setting (for engines that shift packets). */
export function onSoundAdvanceChange(listener: (soundAdvanceMs: number) => void): () => void {
  advanceListeners.add(listener);

  return () => {
    advanceListeners.delete(listener);
  };
}

/** Composition applies saved adjustments, unless a newer choice awaits its answer. */
export function hydratePlaybackAdjustments(preferences: Preferences): void {
  if (!currentProfile(owner)) {
    owner = profileOwner();
    pending = null;
    store.setState({ failed: null });
  }

  const captured = profileOwner();

  if (!pending) {
    const identity = ++operation;
    const next = saved(preferences);
    void play(next, identity, captured).catch((cause: unknown) => {
      if (identity !== operation || !currentProfile(captured) || pending) return;

      if (store.getState().failed?.kind === "save") return;

      store.setState({
        failed: {
          kind: "sound",
          owner: captured,
          adjustments: next.adjustments,
          soundAdvanceMs: next.soundAdvanceMs,
          message: describeError(appError(cause)),
        },
      });
    });
  }
}

/**
 * Changes some adjustments, which play at once and are saved. Resolves when that is settled;
 * a failure shows as `failed` rather than rejecting.
 */
export async function adjustPlayback(
  change: PlaybackAdjustmentsChange,
  client?: QueryClient,
): Promise<void> {
  const captured = profileOwner();
  const identity = ++operation;
  const state = store.getState();

  const previous: ResolvedSettings = {
    adjustments: state.adjustments,
    soundAdvanceMs: state.soundAdvanceMs,
  };

  const { soundAdvanceMs: nextAdvanceChange, ...adjustmentChange } = change;

  const timingChanged =
    adjustmentChange.soundDelayMs !== undefined || nextAdvanceChange !== undefined;

  let soundDelayMs = adjustmentChange.soundDelayMs ?? previous.adjustments.soundDelayMs;
  let soundAdvanceMs = nextAdvanceChange ?? previous.soundAdvanceMs;

  if (adjustmentChange.soundDelayMs !== undefined && adjustmentChange.soundDelayMs > 0) {
    soundAdvanceMs = 0;
  } else if (nextAdvanceChange !== undefined && nextAdvanceChange > 0) {
    soundDelayMs = 0;
  }

  const next: ResolvedSettings = {
    adjustments: { ...previous.adjustments, ...adjustmentChange, soundDelayMs },
    soundAdvanceMs,
  };

  owner = captured;
  pending = next;
  store.setState({ failed: null });

  let saving = false;

  try {
    await play(next, identity, captured);

    if (identity !== operation || !currentProfile(captured)) return;
    saving = true;

    const patch: Partial<Preferences> = timingChanged
      ? { playbackAdjustments: next.adjustments, soundAdvanceMs: next.soundAdvanceMs }
      : { playbackAdjustments: next.adjustments };

    const preferences = await updatePreferences(patch, client, captured);

    if (identity !== operation || pending !== next || !currentProfile(captured)) return;
    await play(saved(preferences), identity, captured);

    if (identity === operation && pending === next && currentProfile(captured)) pending = null;
  } catch (cause) {
    if (identity !== operation || pending !== next || !currentProfile(captured)) return;
    // A write can fail after it reached the file; take what is saved now, if it can be read.
    const readback = await readPreferences(client).catch(() => undefined);

    if (identity !== operation || pending !== next || !currentProfile(captured)) return;
    pending = null;
    const restored = readback ? saved(readback) : previous;

    const landed =
      restored.adjustments.soundDelayMs === next.adjustments.soundDelayMs &&
      restored.soundAdvanceMs === next.soundAdvanceMs &&
      restored.adjustments.leveling === next.adjustments.leveling &&
      restored.adjustments.aspect === next.adjustments.aspect &&
      restored.adjustments.crop === next.adjustments.crop &&
      restored.adjustments.zoom === next.adjustments.zoom;

    store.setState({
      failed:
        landed && saving
          ? null
          : {
              kind: saving ? "save" : "sound",
              owner: captured,
              adjustments: next.adjustments,
              soundAdvanceMs: next.soundAdvanceMs,
              message: describeError(appError(cause)),
            },
    });
    await play(restored, identity, captured).catch((cause: unknown) => {
      if (identity !== operation || !currentProfile(captured)) return;

      if (store.getState().failed?.kind === "save") return;
      store.setState({
        failed: {
          kind: "sound",
          owner: captured,
          adjustments: next.adjustments,
          soundAdvanceMs: next.soundAdvanceMs,
          message: describeError(appError(cause)),
        },
      });
    });
  }
}

/** Back to the stream's own timing, loudness and picture. */
export function resetPlayback(client?: QueryClient): Promise<void> {
  return adjustPlayback({ ...DEFAULT_PLAYBACK_ADJUSTMENTS, soundAdvanceMs: 0 }, client);
}

/** Tries the choice that could not be saved again; nothing while none failed. */
export async function retryPlayback(client?: QueryClient): Promise<void> {
  const { failed } = store.getState();

  if (failed && currentProfile(failed.owner)) {
    await adjustPlayback({ ...failed.adjustments, soundAdvanceMs: failed.soundAdvanceMs }, client);
  }
}

/**
 * Why the adjustments don't apply to what plays now, "Living Room TV plays the stream as sent",
 * or null while playback is this computer's.
 */
export function useAdjustmentsRefusal(): string | null {
  const receiver = useOutput((state) => receiverOf(state.status.output));

  return receiver && t("{receiver} plays the stream as sent", { receiver: receiverName(receiver) });
}
