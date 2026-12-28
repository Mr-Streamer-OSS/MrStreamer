import type { Viewing } from "@mrstreamer/contracts/viewing";
import type { Title } from "@mrstreamer/contracts/ondemand";
import { sameOwned } from "@mrstreamer/contracts/subscription";
import { draftOf } from "../live/model.ts";
import { sources } from "../bootstrap/sources.ts";
import { library } from "../library/runtime.ts";
import { libraryIntents, libraryViewing, type MediaIdentity } from "../library/intents.ts";
import { player } from "../player/instance.ts";
import { episodeRef } from "@mrstreamer/core/ondemand/details";
import { continuation } from "@mrstreamer/core/viewing/episodes";
import { resumePoint } from "@mrstreamer/core/viewing/continue";
import { readJsonStrict, writeJson } from "../platform/storage.ts";
import { store } from "../platform/store.ts";
import type { Settled } from "../player/player.ts";
import { titleWith } from "./titles.ts";
import { viewingOwner, titleRef } from "./viewing.ts";
import { isSaved, type Continuing } from "./model.ts";
import { t } from "./copy.ts";

export { watchlistRows, type WatchlistRow } from "./model.ts";

export type { SavedTitle } from "./viewing.ts";

const owners = () => {
  const state = sources.state.get();

  return state.kind === "ready" ? state.sources.map((s) => s.id) : [];
};

export const viewing = viewingOwner({ readJson: readJsonStrict, writeJson }, owners, library);

/** Designer renders this failure and invokes retry. A failed save never changes viewing.state. */
export const viewingFailure = store<{
  kind: "progress" | "watchlist" | "episode";
  message: string;
  target?: string;
  retry: () => void;
} | null>(null);

// Once the viewer dismisses a refused progress save, later refusals stay quiet until one is kept.
let progressQuiet = false;

function attempt(
  kind: "progress" | "watchlist" | "episode",
  message: string,
  work: () => Promise<Viewing | void>,
  target: string = kind,
) {
  const failure = { kind, message, target, retry: () => retry() };

  const retry = () => {
    void work().then(
      () => {
        if (kind === "progress") progressQuiet = false;

        if (viewingFailure.get()?.target === target) viewingFailure.set(null);
      },
      () => {
        if (kind !== "progress" || !progressQuiet) viewingFailure.set(failure);
      },
    );
  };

  retry();
}

/** The progress dialog's OK: it shows once until a save is kept again. */
export function acknowledgeProgress() {
  if (viewingFailure.get()?.kind !== "progress") return;
  progressQuiet = true;
  viewingFailure.set(null);
}

/** Which title a play was for: its provider, kind and the exact version or episode id. */
const playKey = (sourceId: string, media: "movie" | "episode", id: string) =>
  JSON.stringify([sourceId, media, id]);

let references = 0;
let cleanup: (() => void) | undefined;

/** The root calls once for the app lifetime; multiple callers share one observation owner. */
export function startViewing(): () => void {
  if (references++ === 0) {
    void viewing.read();

    const known = new Map<
      string,
      {
        media: MediaIdentity;
        episode: { season: number; number: number } | undefined;
        since: number;
      }
    >();

    /** What a tap last asked to play, by its `playKey`, until something starts. */
    let picked: string | undefined;
    /** What is on, as far as known: Next stays in its series. */
    let on: MediaIdentity | undefined;

    /** Saves where a channel or a known title is: a minute's checkpoint, or where it settled. */
    const save = ({
      intent,
      positionMs,
      durationMs,
    }: Pick<Settled, "intent" | "positionMs" | "durationMs">) => {
      const entry =
        intent.kind === "title"
          ? known.get(playKey(intent.sourceId, intent.media, intent.id))
          : undefined;

      if (intent.kind === "live" || intent.kind === "catch-up")
        attempt("progress", t("Your latest position could not be saved."), () =>
          viewing.recordWatch(intent),
        );
      else if (entry && durationMs && (entry.media.kind === "movie" || entry.episode))
        attempt("progress", t("Your latest position could not be saved."), () =>
          viewing.recordProgress(
            titleRef(entry.media, entry.episode),
            positionMs / 1000,
            durationMs / 1000,
            entry.since,
          ),
        );
    };

    const revision = store(0);

    type EpisodeState = Awaited<ReturnType<typeof viewing.episodes>>;

    const marks = new Map<string, { sourceId: string; state?: EpisodeState; failed?: boolean }>();
    const bump = () => revision.set((n) => n + 1);
    // The last kept episode mark, which Details offers to undo until it closes or another mark.
    const kept = store<{ message: string; undo: () => Promise<void> } | null>(null);

    let previousViewing = viewing.state.get();

    const stopState = viewing.state.subscribe(() => {
      const current = viewing.state.get();

      if (
        current.kind !== previousViewing.kind ||
        current.viewing?.sequence !== previousViewing.viewing?.sequence
      )
        marks.clear();
      previousViewing = current;
      bump();
    });

    const stopFailure = viewingFailure.subscribe(bump);
    const stopKept = kept.subscribe(bump);

    const authorities = () => new Map(owners().map((id) => [id, library().reader(id)]));
    let previousSources = authorities();

    const stopSources = sources.state.subscribe(() => {
      const current = authorities();

      if (
        current.size === previousSources.size &&
        [...current].every(
          ([id, reader]) => previousSources.has(id) && previousSources.get(id) === reader,
        )
      )
        return;

      for (const [key, cached] of marks) {
        if (
          !current.has(cached.sourceId) ||
          current.get(cached.sourceId) !== previousSources.get(cached.sourceId)
        )
          marks.delete(key);
      }

      previousSources = current;
      bump();
      void viewing.refresh().catch(() => undefined);
    });

    /** Share the selected version's saved episode facts across its rows and primary action. */
    function standing(title: Title) {
      const key = JSON.stringify([title.subscriptionId, title.id]);
      let cached = marks.get(key);

      if (!cached) {
        cached = { sourceId: title.subscriptionId };
        marks.set(key, cached);
        const reading = cached;
        // Defer publication until after the render that requested this shared series read.
        void Promise.resolve()
          .then(() => viewing.episodes(title))
          .then(
            (state) => {
              if (marks.get(key) !== reading) return;
              reading.state = state;
              bump();
            },
            () => {
              if (marks.get(key) !== reading) return;
              reading.failed = true;
              bump();
            },
          );
      }

      return cached;
    }

    const stopPort = libraryViewing.register({
      subscribe: revision.subscribe,
      snapshot: revision.get,
      play(media, episode) {
        picked = playKey(
          media.sourceId,
          media.kind,
          media.kind === "movie" ? media.version.id : media.episodeId,
        );
        known.set(picked, { media, episode, since: Date.now() });
      },
      watchlist(title) {
        if (viewing.state.get().kind === "reading")
          return { label: t("Add to Watchlist"), activate: () => {}, available: false };

        if (viewing.state.get().kind !== "ready")
          return {
            label: t("Couldn't read viewing history. Try again."),
            activate: () => {
              void viewing.read();
            },
          };
        const saved = isSaved(viewing.state.get().watchlist, title);

        return {
          label: t(saved ? "Remove from Watchlist" : "Add to Watchlist"),
          activate: () =>
            attempt(
              "watchlist",
              t("Couldn't save Watchlist. Nothing changed."),
              () => viewing.setWatchlist(title, !saved),
              `watchlist:${title.key}`,
            ),
        };
      },
      series(title, details) {
        const state = standing(title).state;

        if (!state) return undefined;
        const next = continuation(details, state.progress, state.marks);

        return next
          ? {
              episode: next.episode,
              resumeAt: resumePoint(next.resume) * 1000,
              resumed: !!next.resume,
            }
          : undefined;
      },
      episode(title, episode) {
        const key = JSON.stringify([title.subscriptionId, title.id]);
        const cached = standing(title);

        if (!cached.state)
          return { label: t("Mark watched"), activate: () => {}, available: false };

        const watched = cached.state.marks.some(
          (m) => m.season === episode.season && m.episode === episode.number && m.watched,
        );

        const label = `S${episode.season} E${episode.number}`;

        const activate = () => {
          kept.set(null);
          attempt(
            "episode",
            watched
              ? t("Couldn't save the episode mark. Nothing changed.")
              : t("Couldn't mark S{season} E{episode} watched. Nothing changed.", {
                  season: episode.season,
                  episode: episode.number,
                }),
            async () => {
              const mark = await viewing.markEpisode(episodeRef(episode), !watched);

              marks.clear();

              if (mark)
                kept.set({
                  message: t(
                    mark.watched ? "{episode} marked watched" : "{episode} marked unwatched",
                    { episode: label },
                  ),
                  undo: () =>
                    viewing.undoMark(title, mark.revision).then(() => {
                      marks.delete(key);
                      bump();
                    }),
                });
              bump();
            },
            JSON.stringify([
              "episode",
              episode.subscriptionId,
              episode.seriesId,
              episode.season,
              episode.number,
            ]),
          );
        };

        const action = { label: t(watched ? "Mark unwatched" : "Mark watched"), activate };

        return watched ? { ...action, detail: t("Watched") } : action;
      },
      notice() {
        const failed = viewingFailure.get();

        if (failed && failed.kind !== "progress")
          return {
            message: failed.message,
            failed: true,
            action: t("Try again"),
            run: failed.retry,
            dismiss: () => viewingFailure.set(null),
          };

        if ([...marks.values()].some((entry) => entry.failed))
          return {
            message: t("Couldn't read viewing history. Try again."),
            failed: true,
            action: t("Try again"),
            run: () => {
              marks.clear();

              if (viewing.state.get().kind !== "ready") void viewing.read();
              bump();
            },
            dismiss: () => {},
          };
        const mark = kept.get();

        if (!mark) return null;

        return {
          message: mark.message,
          failed: false,
          action: t("Undo"),
          run: () => {
            kept.set(null);
            attempt("episode", t("Couldn't undo. Nothing changed."), mark.undo);
          },
          dismiss: () => kept.set(null),
        };
      },
    });

    let observed: string | undefined;
    let lastCheckpoint = 0;

    const stopObservations = player.state.subscribe(() => {
      const now = player.state.get();

      if (now.kind !== "playing") {
        on = undefined;

        return;
      }

      const intent = now.intent;

      if (now.attempt !== observed) {
        observed = now.attempt;
        lastCheckpoint = 0;
        const before = on;
        const tapped = picked;
        on = undefined;
        picked = undefined;

        if (intent.kind === "title") {
          const key = playKey(intent.sourceId, intent.media, intent.id);
          const since = Date.now();

          const names = (media: MediaIdentity, episode?: { season: number; number: number }) => {
            on = media;
            known.set(key, { media, episode, since });
          };

          // The series Next or a retry goes on in. A tap names its own.
          const from =
            intent.media === "episode" &&
            tapped !== key &&
            before?.kind === "episode" &&
            before.sourceId === intent.sourceId
              ? before
              : undefined;

          const entry = known.get(key);

          // Several series can list the same file, so one played earlier can have left its entry.
          if (entry && (!from || sameOwned(entry.media.version, from.version)))
            names(entry.media, entry.episode);
          else if (intent.media === "movie") {
            const played = { subscriptionId: intent.sourceId, id: intent.id };
            const title = titleWith(library().made("movie"), played);
            const version = title?.versions.find((v) => sameOwned(v, played));

            if (title && version)
              names({
                kind: "movie",
                sourceId: intent.sourceId,
                titleKey: title.key,
                titleId: title.id,
                version,
              });
          } else {
            known.delete(key);
            // Until it is named, so that a retry goes on in the same series.
            on = from;

            // Next plays an episode of a series Play already read, so its numbers are at hand.
            const opened = library().playbackEpisode(
              intent.sourceId,
              intent.id,
              intent.container,
              from?.version.id,
            );

            if (opened)
              names(
                {
                  kind: "episode",
                  sourceId: intent.sourceId,
                  titleKey: opened.title.key,
                  titleId: opened.title.id,
                  version: opened.version,
                  episodeId: opened.episode.id,
                },
                opened.episode,
              );
            else {
              /** Names it by `media`'s series. False only when that is read and doesn't list it. */
              const read = async (media: MediaIdentity) => {
                const title = library().title("series", media.titleKey);

                if (!title) return false;

                const details = await library().details({ ...title, ...media.version }, undefined, {
                  metadata: false,
                });

                const current = player.state.get();

                if (
                  current.kind !== "playing" ||
                  current.attempt !== now.attempt ||
                  details.providerFailed ||
                  details.value?.kind !== "series"
                )
                  return true;

                const episode = details.value.seasons
                  .flatMap((season) => season.episodes)
                  .find((episode) => episode.id === intent.id);

                if (episode) names({ ...media, kind: "episode", episodeId: episode.id }, episode);

                return !!episode;
              };

              void (async () => {
                // Others are asked only once the series it goes on in doesn't list it: a failed
                // read of that one leaves it unnamed rather than under another.
                if (from && (await read(from))) return;

                const candidates = new Map(
                  [...known.values()].flatMap(({ media }) =>
                    media.kind === "episode" && media.sourceId === intent.sourceId
                      ? [[media.titleKey, media] as const]
                      : [],
                  ),
                );

                for (const media of candidates.values())
                  if (!from || !sameOwned(media.version, from.version)) void read(media);
              })();
            }
          }
        }
      }

      if (now.phase !== "playing" || now.positionMs - lastCheckpoint < 60_000) return;
      lastCheckpoint = now.positionMs;
      save(now);
    });

    const stopPlayer = player.onSettled(save);

    cleanup = () => {
      stopState();
      stopFailure();
      stopKept();
      stopSources();
      stopPort();
      stopPlayer();
      stopObservations();
      known.clear();
    };
  }

  let ended = false;

  return () => {
    if (ended) return;
    ended = true;

    if (--references === 0) {
      cleanup?.();
      cleanup = undefined;
      void viewing.dispose();
    }
  };
}

/** Resume resolves current details and its exact eligible version before invoking a registered handler. */
export async function resumeEntry(entry: Continuing) {
  const before = player.state.get();

  const superseded = () => {
    const now = player.state.get();

    return (
      ("attempt" in now ? now.attempt : null) !== ("attempt" in before ? before.attempt : null)
    );
  };

  try {
    const model = library();

    const version = entry.title.versions.find(
      (v) => v.subscriptionId === entry.version.subscriptionId && v.id === entry.version.id,
    );

    const reader = version && model.reader(version.subscriptionId);

    if (!version || !reader) return "details" as const;

    const details = await model.details({ ...entry.title, ...version }, undefined, {
      metadata: false,
    });

    if (superseded()) return "superseded" as const;

    if (details.providerFailed || !details.value || model.reader(version.subscriptionId) !== reader)
      return "details" as const;

    if (details.value.kind === "series") {
      const standing = await viewing.episodes(version);
      const next = continuation(details.value, standing.progress, standing.marks);
      const play = libraryIntents.state.get().play;

      if (superseded()) return "superseded" as const;

      if (!next || next.replay || !play || model.reader(version.subscriptionId) !== reader)
        return "details" as const;
      const episode = next.episode;
      const container = details.containers.get(episode.id);

      if (!container) return "details" as const;
      libraryViewing.state.get()?.play(
        {
          kind: "episode",
          sourceId: version.subscriptionId,
          titleKey: entry.title.key,
          titleId: entry.title.id,
          version,
          episodeId: episode.id,
        },
        episode,
      );
      play(
        {
          kind: "title",
          sourceId: version.subscriptionId,
          media: "episode",
          id: episode.id,
          container,
          title: episode.title,
          resumeAt: resumePoint(next.resume) * 1000,
        },
        {
          kind: "episode",
          sourceId: version.subscriptionId,
          titleKey: entry.title.key,
          titleId: entry.title.id,
          version,
          episodeId: episode.id,
        },
        details,
      );

      return "played" as const;
    }

    const container = version.container?.trim() || details.containers.get(version.id);
    const play = libraryIntents.state.get().play;

    if (!container || !play) return "details" as const;

    const media: MediaIdentity = {
      kind: "movie",
      sourceId: version.subscriptionId,
      titleKey: entry.title.key,
      titleId: entry.title.id,
      version,
    };

    libraryViewing.state.get()?.play(media);
    play(
      {
        kind: "title",
        sourceId: version.subscriptionId,
        media: "movie",
        id: version.id,
        container,
        title: entry.title.title,
        resumeAt: Math.max(0, (entry.progress?.position ?? 0) - 5) * 1000,
      },
      media,
      details,
    );

    return "played" as const;
  } catch {
    return superseded() ? ("superseded" as const) : ("details" as const);
  }
}

/** Explicit history deletion also clears Live favourites, keeping custom lists intact. */
export async function clearViewing(sourceId: string) {
  if (viewing.state.get().kind !== "ready") await viewing.read();
  await viewing.clear(sourceId);
  const live = (await import("../live/runtime.ts")).lists;

  if (live.state.get().kind !== "ready") live.read();
  const state = live.state.get();

  if (state.kind !== "ready") throw new Error("lists-read");
  const favourites = state.lists.find((list) => list.id === "favourites");

  if (!favourites) throw new Error("lists-read");
  const draft = draftOf(favourites, sources.state.get());
  live.commit({ ...draft, entries: draft.entries.filter((entry) => entry.sourceId !== sourceId) });
}
