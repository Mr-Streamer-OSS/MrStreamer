import { preview, isExample, playSource, providerRequired } from "../preview/session.ts";
import { onTvOrConnecting, playerOutput, type CastOutput } from "./output.ts";
import type { SubtitleModel } from "../subtitles/model.ts";
import { AppFailure, type AppError } from "@mrstreamer/contracts/errors";
import { withoutAddresses } from "@mrstreamer/core/provider";
import { store, type Store } from "../platform/store.ts";
import { intentKey, type PlayIntent } from "./intent.ts";
import type { Listed } from "./listed.ts";
import type {
  HoldRef,
  NativeFailure,
  NativePhase,
  NativePlayer,
  Observation,
  Release,
  Track,
} from "./native.ts";
import { mediaModel, type MediaModel, type MediaPersistence } from "./media.ts";
import type { Resolve } from "./resolve.ts";

/** No new attempt was created; callers must keep the current playback and route. */
export class PlaybackRefused extends Error {}

// The app's one player, for Watch, the mini player and whatever plays next: it turns an intent
// into one attempt at a time on the native player (modules/player). play() replaces what plays;
// each attempt has its own id, so an observation or a working out of its address that arrives
// after it was replaced changes nothing. Its state says what was observed, not what was asked.

/** Why an attempt doesn't play: its address couldn't be worked out, or the native player said. */
export type PlaybackFailure =
  | { readonly kind: "resolve"; readonly error: AppError }
  | { readonly kind: "native"; readonly failure: NativeFailure };

export type PlaybackPhase = "resolving" | Exclude<NativePhase, "stopped">;

/** What plays, without how far it is: this changes only when something about it does. */
export interface Playback {
  readonly kind: "playing";
  readonly intent: PlayIntent;
  readonly attempt: string;
  readonly phase: PlaybackPhase;
  readonly durationMs: number | null;
  readonly live: boolean;
  readonly seekable: boolean;
  readonly speed: number;
  readonly failure: PlaybackFailure | null;
  /** The tracks the media declares, with whether this phone decodes each. */
  readonly tracks: readonly Track[];
}

/** What plays and how far it is, which the native player tells every second while it plays. */
export interface Playing extends Playback {
  readonly positionMs: number;
  readonly bufferedMs: number;
}

export type PlayerState = { readonly kind: "idle" } | Playing;

export type PreviewState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "previewing";
      readonly attempt: string;
      readonly intent: PlayIntent;
      readonly phase: PlaybackPhase;
    };

export interface Preview {
  readonly attempt: string;
  /** Ends this preview only; no-op once replaced. */
  end(): Promise<void>;
}

/**
 * Where an attempt was when it paused, stopped, was replaced or ended: what history saves to
 * continue from.
 */
export interface Settled {
  readonly intent: PlayIntent;
  readonly phase: "paused" | "stopped" | "ended";
  readonly positionMs: number;
  readonly durationMs: number | null;
}

export interface PlayerOwner {
  readonly cast: CastOutput;
  /** Subtitle actions share this player; the native app attaches its protected-storage adapter. */
  subtitles?: SubtitleModel;
  readonly state: Store<PlayerState>;
  readonly previewState: Store<PreviewState>;
  preview(intent: PlayIntent): Preview | null;
  /** Ends only the preview, leaving viewer playback and media state alone. */
  endPreview(): Promise<void>;
  readonly media: MediaModel;
  /**
   * Plays `intent` in place of what plays, and returns its attempt. The player itself goes on with
   * an `attempt` whose listed address failed, under its id: what was chosen meanwhile still counts.
   */
  play(intent: PlayIntent, attempt?: string): string;
  /** Each answers false when nothing plays or the command doesn't apply, such as seeking live. */
  pause(): Promise<boolean>;
  resume(): Promise<boolean>;
  seek(positionMs: number): Promise<boolean>;
  stop(): Promise<void>;
  /**
   * Tries a failed attempt again as a new one, its address worked out afresh (a login changed
   * since is used) from where it was: a title, file or recording from the position it reached.
   * Nothing when nothing failed.
   */
  retry(): void;
  /**
   * Calls `listener` as each attempt pauses, stops, is replaced or ends, once per change: where
   * history saves it to continue from. Returns the unsubscribe.
   */
  onSettled(listener: (settled: Settled) => void): () => void;
  /**
   * Stops whatever holds a source or file `matches` names, as before removing a source or
   * deleting a download, and resolves with how each attempt holding one let go of it once the
   * native player says (none when nothing held one).
   */
  release(matches: (hold: HoldRef) => boolean): Promise<readonly Release[]>;
}

const holdOf = (intent: PlayIntent): HoldRef =>
  intent.kind === "file"
    ? { kind: "file", path: intent.path }
    : { kind: "source", sourceId: intent.sourceId };

/** `cause` as the app shows it, with no address that could hold a login. */
const failureOf = (cause: unknown): AppError =>
  cause instanceof AppFailure
    ? cause.error
    : {
        kind: "unexpected",
        detail: withoutAddresses(cause instanceof Error ? cause.message : String(cause)),
      };

interface Admitted {
  readonly intent: PlayIntent;
  /** Where its media's position 0 is in the intent: what a retry continues from. */
  readonly startMs: number;
  readonly preview: boolean;
  /** The phase and position it last settled at, so an unchanged settle isn't reported twice. */
  settled: string | null;
  /**
   * Whether it is at a loaded list's address that hasn't played yet, or failed before it did: only
   * a first try, which settles nothing. Null once it played, and for any other address.
   */
  firstTry: "open" | "failed" | null;
  /** Whether that failed, and its channel is played another way: nothing more of it is told. */
  over: boolean;
  readonly released: Promise<Release>;
  readonly settle: (release: Release) => void;
}

function admittedOf(intent: PlayIntent, startMs: number, preview = false): Admitted {
  let settle!: (release: Release) => void;
  const released = new Promise<Release>((resolve) => (settle = resolve));

  return {
    intent,
    startMs,
    preview,
    settled: null,
    firstTry: null,
    over: false,
    released,
    settle,
  };
}

/**
 * `intent` again from `positionMs` into the media an attempt of it played, which started at
 * `startMs` into the intent: a recording's media can begin before the moment it was asked from.
 */
function continued(intent: PlayIntent, positionMs: number, startMs: number): PlayIntent {
  switch (intent.kind) {
    case "live":
      return intent;
    case "catch-up":
      return { ...intent, from: (intent.from ?? intent.window.start) - startMs + positionMs };
    case "title":
    case "file":
      return { ...intent, resumeAt: positionMs };
  }
}

export function playerOwner(
  local: NativePlayer,
  resolve: Resolve,
  persistence?: MediaPersistence,
  listed?: Listed,
): PlayerOwner {
  const { native, cast: output } = playerOutput(local, resolve.canOverlap);
  const state = store<PlayerState>({ kind: "idle" });
  const previewState = store<PreviewState>({ kind: "idle" });
  const settledListeners = new Set<(settled: Settled) => void>();
  let attempts = 0;
  /** The attempt under way while its address is worked out. */
  let resolving: AbortController | null = null;
  /** What failed last, by `intentKey`: it is resolved, whatever a loaded list has for it. */
  let lastFailed: string | null = null;
  /** Attempts the native player was given, until it reports what they held released. */
  const admitted = new Map<string, Admitted>();

  const playing = () => {
    const now = state.get();

    return now.kind === "playing" ? now : null;
  };

  const cast: PlayerOwner["cast"] = {
    ...output,
    async select(tv) {
      const now = playing();

      if (!now || !resolve.refuses?.(now.intent)) return output.select(tv);
      owner.media.refuseOutput();

      return false;
    },
  };

  const update = (attempt: string, change: (now: Playing) => Playing) =>
    state.set((now) => (now.kind === "playing" && now.attempt === attempt ? change(now) : now));

  native.addListener("onState", (observation: Observation) => {
    const entry = admitted.get(observation.attempt);

    if (!entry || entry.over) return;
    const preview = previewState.get();

    if (observation.phase === "playing") entry.firstTry = null;

    if (observation.failure) {
      const { firstTry } = entry;
      const now = playing();
      lastFailed = intentKey(entry.intent);

      // One failure can be told more than once: only the first is weighed.
      if (firstTry) entry.firstTry = "failed";

      if (firstTry === "open" && now?.attempt === observation.attempt && now.phase !== "paused") {
        entry.over = true;
        void playResolved(observation.attempt, entry, observation.failure);

        return;
      }
    }

    if (preview.kind === "previewing" && preview.attempt === observation.attempt) {
      if (observation.phase === "stopped") previewState.set({ kind: "idle" });
      // Its position is told every second too, and nothing shows that.
      else if (observation.phase !== preview.phase)
        previewState.set({ ...preview, phase: observation.phase });

      return;
    }

    if (entry.preview) return;
    const { phase } = observation;
    const settles = phase === "paused" || phase === "stopped" || phase === "ended";
    const key = settles ? `${phase}@${observation.positionMs}` : null;

    if (settles && !entry.firstTry && entry.settled !== key) {
      entry.settled = key;

      const settled: Settled = {
        intent: entry.intent,
        phase,
        positionMs: observation.positionMs,
        durationMs: observation.durationMs,
      };

      for (const listener of settledListeners) listener(settled);
    } else entry.settled = key;

    if (phase === "stopped") {
      if (playing()?.attempt === observation.attempt) state.set({ kind: "idle" });

      return;
    }

    update(observation.attempt, (now) => ({
      ...now,
      phase,
      positionMs: observation.positionMs,
      durationMs: observation.durationMs,
      bufferedMs: observation.bufferedMs,
      live: observation.live,
      seekable: observation.seekable,
      speed: observation.speed,
      failure: observation.failure ? { kind: "native", failure: observation.failure } : null,
    }));
  });
  native.addListener("onTracks", ({ attempt, tracks }) =>
    update(attempt, (now) => ({ ...now, tracks })),
  );
  native.addListener("onReleased", (release: Release) => {
    admitted.get(release.attempt)?.settle(release);
    admitted.delete(release.attempt);
  });

  /** Forgets an attempt the native player failed or refused: what it still holds is unknown. */
  function abandon(attempt: string, intent: PlayIntent) {
    admitted.get(attempt)?.settle({ attempt, hold: holdOf(intent), outcome: "unconfirmed" });
    admitted.delete(attempt);
  }

  /** Lets go of a listed address that failed before it played, then resolves its channel. */
  async function playResolved(attempt: string, entry: Admitted, failure: NativeFailure) {
    // To the viewer it prepares still.
    update(attempt, (now) => ({ ...now, phase: "preparing" }));
    const stopped = await native.stop(attempt).catch(() => null);
    const release = stopped ? await entry.released : null;

    const now = playing();

    if (now?.attempt !== attempt) return;

    // Closed meanwhile from elsewhere, as its notification: that is a stop like any other.
    if (stopped === false) state.set({ kind: "idle" });
    else if (release && release.outcome !== "unconfirmed") {
      // From where the viewer moved a recording meanwhile, its start included. One that can't be
      // moved is at 0 wherever it was asked from.
      owner.play(
        now.seekable ? continued(entry.intent, now.positionMs, entry.startMs) : entry.intent,
        attempt,
      );
    } else {
      // Not let go of, as far as is known: what the native player tells of it counts again.
      entry.over = false;
      update(attempt, (now) => ({
        ...now,
        phase: "failed",
        failure: { kind: "native", failure },
      }));
    }
  }

  function endPreview() {
    const now = previewState.get();

    if (now.kind === "idle") return Promise.resolve();
    resolving?.abort();
    resolving = null;
    previewState.set({ kind: "idle" });

    return admitted.has(now.attempt) ? native.stop(now.attempt).then(() => {}) : Promise.resolve();
  }

  /** Ends the current attempt: its address stops being worked out, or the native player stops it. */
  async function end() {
    const previewEnded = endPreview();
    owner.media.cancelNext();
    resolving?.abort();
    resolving = null;
    const now = playing();
    state.set({ kind: "idle" });

    if (now && admitted.has(now.attempt)) await native.stop(now.attempt);
    await previewEnded;
  }

  /** Where `intent` plays from: a loaded list's address, unless it failed last, or resolved. */
  const address = (intent: PlayIntent, signal: AbortSignal) => {
    const first = intentKey(intent) === lastFailed ? null : listed?.(intent, signal);

    return first
      ? first.then((request) => request ?? resolve(intent, signal))
      : resolve(intent, signal);
  };

  const command = async (run: (attempt: string) => Promise<boolean>) => {
    const now = playing();

    return now && admitted.has(now.attempt) ? run(now.attempt) : false;
  };

  const owner: PlayerOwner = {
    cast,
    state,
    previewState,
    endPreview,
    preview(intent) {
      if (preview.get() || (intent.kind !== "file" && isExample(intent.sourceId))) return null;

      if (state.get().kind !== "idle" || owner.media.watching) return null;
      void endPreview();
      const controller = new AbortController();
      resolving = controller;
      const attempt = `preview-${++attempts}-${Date.now().toString(36)}`;
      previewState.set({ kind: "previewing", attempt, intent, phase: "resolving" });
      resolve(intent, controller.signal).then(
        async (request) => {
          if (resolving !== controller) return;
          resolving = null;
          admitted.set(attempt, admittedOf(intent, request.startMs, true));

          try {
            const accepted = await native.admit({
              ...request,
              attempt,
              title: intent.title,
              preview: true,
            });

            if (accepted === false) {
              abandon(attempt, intent);
              previewState.set((now) =>
                now.kind === "previewing" && now.attempt === attempt ? { kind: "idle" } : now,
              );
            }
          } catch {
            abandon(attempt, intent);
            previewState.set((now) =>
              now.kind === "previewing" && now.attempt === attempt
                ? { ...now, phase: "failed" }
                : now,
            );
          }
        },
        () => {
          if (resolving !== controller) return;
          resolving = null;
          previewState.set((now) =>
            now.kind === "previewing" && now.attempt === attempt
              ? { ...now, phase: "failed" }
              : now,
          );
        },
      );

      return {
        attempt,
        end: () => {
          const now = previewState.get();

          return now.kind === "previewing" && now.attempt === attempt
            ? endPreview()
            : Promise.resolve();
        },
      };
    },
    get media() {
      return media;
    },

    play(intent, attempt = `${++attempts}-${Date.now().toString(36)}`) {
      if (intent.kind !== "file" && providerRequired("play", playSource(intent))) return "";

      if (intent.kind === "catch-up" && onTvOrConnecting(cast.state.get())) {
        owner.media.refuseOutput();

        throw new PlaybackRefused();
      }

      void endPreview();
      owner.media.cancelNext();
      const before = playing();
      resolving?.abort();
      const controller = new AbortController();
      resolving = controller;

      // What played stops now, not once the new address is worked out: a failure to reach the
      // new one must not leave the old one playing under it.
      if (before && admitted.has(before.attempt)) void native.stop(before.attempt);
      state.set({
        kind: "playing",
        intent,
        attempt,
        phase: "resolving",
        positionMs: 0,
        durationMs: null,
        bufferedMs: 0,
        live: intent.kind === "live",
        seekable: false,
        speed: 1,
        failure: null,
        tracks: [],
      });

      const failed = (cause: unknown) =>
        update(attempt, (now) => ({
          ...now,
          phase: "failed",
          failure: { kind: "resolve", error: failureOf(cause) },
        }));

      address(intent, controller.signal).then(
        (request) => {
          if (resolving !== controller) return;
          resolving = null;
          admitted.set(attempt, {
            ...admittedOf(intent, request.startMs),
            firstTry: request.listed ? "open" : null,
          });
          native
            .admit({ ...request, attempt, title: intent.title })
            .then(() => {
              if (playing()?.attempt === attempt) owner.media.admitted(attempt);
            })
            .catch((cause: unknown) => {
              // Whatever the native player opened before it failed is unknown: say so.
              abandon(attempt, intent);
              failed(cause);
            });
        },
        (cause: unknown) => {
          if (resolving !== controller) return;
          resolving = null;
          failed(cause);
        },
      );

      return attempt;
    },

    pause: () => {
      owner.media.cancelNext();

      return command((attempt) => native.pause(attempt));
    },
    resume: () => command((attempt) => native.resume(attempt)),
    seek: (positionMs) => {
      owner.media.cancelNext();

      return command((attempt) => native.seek(attempt, positionMs));
    },
    stop: end,

    retry() {
      const now = playing();

      if (!now?.failure) return;
      const entry = admitted.get(now.attempt);

      // A failure before anything played starts the intent as it was asked.
      owner.play(
        entry && now.positionMs > 0
          ? continued(now.intent, now.positionMs, entry.startMs)
          : now.intent,
      );
    },

    onSettled(listener) {
      settledListeners.add(listener);

      return () => settledListeners.delete(listener);
    },

    async release(matches) {
      // Taken before stopping: a release reported while the stop is under way is still counted.
      const holding = [...admitted.values()].filter((entry) => matches(holdOf(entry.intent)));
      const preview = previewState.get();

      if (preview.kind === "previewing" && matches(holdOf(preview.intent))) await endPreview();
      const now = playing();

      if (now && matches(holdOf(now.intent))) await end();

      return Promise.all(holding.map((entry) => entry.released));
    },
  };

  const media = mediaModel(owner, native, persistence);

  return owner;
}
