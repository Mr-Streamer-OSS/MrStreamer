import { providerRequired } from "../preview/session.ts";
import { type } from "arktype";
import { episodesIn } from "@mrstreamer/mobile/series-download";
import { router } from "expo-router";
import { requireNativeModule } from "expo";
import { Alert, AppState, PermissionsAndroid, Platform } from "react-native";
import { sources } from "../bootstrap/sources.ts";
import { library } from "../library/runtime.ts";
import {
  libraryDownload,
  libraryDownloadRow,
  libraryDownloadToken,
} from "./library-presentation.ts";
import { libraryDownloads, libraryIntents, type DownloadIntent } from "../library/intents.ts";
import { player } from "../player/instance.ts";
import { store } from "../platform/store.ts";
import { refusalText, t } from "./copy.ts";
import { offlineNext } from "./offline-next.ts";
import { askReplace, type ReplacePrompt } from "./replace.ts";
import { seriesBusy, seriesDownloads, seriesOwner } from "./series.ts";
import {
  downloadState,
  Snapshot,
  type BulkTransferPort,
  type DownloadRow,
  type Action,
} from "./state.ts";

let owner: ReturnType<typeof createRuntime> | undefined;

function createRuntime() {
  const native = requireNativeModule<BulkTransferPort>("Transfers");
  /** Copies native was told to cancel or remove, until a read says whether it did. */
  const leaving = new Set<string>();
  const model = downloadState(native, () => leaving.clear());

  /** A library row's failed change. Its serial tells it from the one before, already on screen. */
  type Failure = {
    readonly serial: number;
    readonly kind: "read" | "write";
    readonly retry: () => void;
  };

  type TapError = Failure & { readonly media: DownloadIntent["media"] };

  type RowError = Failure & Pick<DownloadRow, "state" | "reason">;

  let askedNotifications = false;
  const tapErrors = new Map<string, TapError>();
  const rowErrors = new Map<string, RowError>();
  let failures = 0;
  const identity = (media: DownloadIntent["media"]) => JSON.stringify(media);
  const presentation = store(0);
  const prompt = store<ReplacePrompt | null>(null);

  /** Drop stale row and enqueue errors once durable state moves past the failed snapshot. */
  model.state.subscribe(() => {
    const rows = model.state.get().rows;

    for (const [id, error] of rowErrors) {
      const current = rows.find((entry) => entry.id === id);

      if (!current || current.state !== error.state || current.reason !== error.reason)
        rowErrors.delete(id);
    }

    for (const [key, error] of tapErrors) {
      if (libraryDownloadRow(rows, error.media)) tapErrors.delete(key);
    }
  });

  /** What a library row offers to try again: its copy's failed change, or without a copy its tap's. */
  function failureOf(
    media: DownloadIntent["media"],
    row: DownloadRow | undefined,
  ): Failure | undefined {
    if (!row) return tapErrors.get(identity(media));
    const error = rowErrors.get(row.id);

    return error?.state === row.state && error.reason === row.reason ? error : undefined;
  }

  function alertRefusal(reason: "playing" | "closing" | null) {
    if (!reason) return;
    Alert.alert(refusalText(reason));
  }

  /** Why a copy's file can't be removed now: it is playing, or a retired reader still holds it. */
  async function fileInUse(id: string): Promise<"playing" | "closing" | null> {
    const path = await native.filePath(id);

    if (!path) return null;
    const current = player.state.get();

    if (
      current.kind === "playing" &&
      current.intent.kind === "file" &&
      current.intent.path === path
    )
      return "playing";
    const release = await player.release((hold) => hold.kind === "file" && hold.path === path);

    return release.some((r) => r.outcome !== "file-closed") ? "closing" : null;
  }

  function tapAction(media: DownloadIntent["media"], operation: () => Promise<void>) {
    if (providerRequired("download", media.sourceId)) return;
    void model.change(async () => {
      try {
        await operation();
        tapErrors.delete(identity(media));
      } catch {
        tapErrors.set(identity(media), {
          serial: ++failures,
          kind: "write",
          media,
          retry: () => tapAction(media, operation),
        });
        throw new Error("write");
      } finally {
        presentation.set((value) => value + 1);
      }
    }, identity(media));
  }

  async function prepareAdmission() {
    if (Platform.OS === "android" && Number(Platform.Version) >= 33 && !askedNotifications) {
      askedNotifications = true;
      await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
    }

    await syncPlayer();
  }

  /** Files native added since the ledger was last read, whose rows then name their posters. */
  const admitted = new Set<string>();
  let cachingArtwork = false;

  /** Optional posters never delay a durable result; one worker bounds network concurrency. */
  async function cacheArtwork() {
    if (leases === 0 || cachingArtwork || admitted.size === 0 || model.stale()) return;

    const posters = model.state
      .get()
      .rows.flatMap(({ id, key, poster }) =>
        poster && admitted.has(key) ? [{ id, key, poster }] : [],
      );

    admitted.clear();
    cachingArtwork = true;
    // A series' episodes share one address, which can take 20 seconds to fail.
    const failed = new Set<string>();
    let saved = false;

    for (const { id, key, poster } of posters) {
      // Nothing uses Downloads any more, so the rest wait until something does.
      if (leases === 0) {
        admitted.add(key);
        continue;
      }

      // The copy can be gone by now, and a replaced one kept its picture.
      const wanted = model.state.get().rows.some((row) => row.id === id && !row.artwork);

      if (!wanted || failed.has(poster)) continue;

      try {
        await native.cacheArtwork(id, poster);
        saved = true;
      } catch {
        // Artwork is optional. Native refuses it too once its copy was removed, which the rows may
        // not show yet, and that says nothing about the address.
        if (!leaving.has(id) && model.state.get().rows.some((row) => row.id === id))
          failed.add(poster);
      }
    }

    cachingArtwork = false;

    if (saved) model.changed();

    if (leases > 0 && (saved || admitted.size > 0)) await refresh();
  }

  // Every read counts, also one another screen or a retry asked for.
  model.state.subscribe(() => void cacheArtwork());

  /** Reads the ledger, then saves the posters of what was added since. */
  async function refresh(restore = false) {
    await model.refresh(restore);
    // The state stays the same when an earlier read already had what was added.
    void cacheArtwork();
  }

  const admissionPort = {
    review: (files: string) => native.review(files),
    endReview: (token: string) => native.endReview(token),
    async admit(token: string, key: string, expected: string) {
      await prepareAdmission();

      try {
        const outcome = await native.admit(token, key, expected);

        if (outcome === "added" || outcome === "replaced") admitted.add(key);

        return outcome;
      } finally {
        // Also after a failure, which can follow a change native had already saved.
        model.changed();
      }
    },
  };

  /**
   * A tap's download, which can go by the details Library just showed. Whatever runs it again is a
   * Try again, on the title or in Downloads, and that always has a request of its own.
   */
  function tapped(intent: DownloadIntent) {
    let again = false;

    return () => {
      const reuse = !again;
      again = true;

      return enqueue(intent, reuse);
    };
  }

  async function enqueue({ media }: DownloadIntent, reuse: boolean) {
    const id = media.kind === "movie" ? media.titleId : media.episodeId;
    const title = library().title(media.kind === "movie" ? "movie" : "series", media.titleKey);

    if (!title) throw new Error("title");

    const details = await library().details(
      {
        ...title,
        subscriptionId: media.sourceId,
        id: media.titleId,
      },
      undefined,
      { metadata: false, ...(reuse ? { reuseFor: id } : { fresh: true }) },
    );

    const episode =
      media.kind === "episode" && details.value?.kind === "series"
        ? details.value.seasons
            .flatMap((season) => season.episodes)
            .find(
              (entry) => entry.id === media.episodeId && entry.subscriptionId === media.sourceId,
            )
        : undefined;

    const container = details.containers.get(id) ?? media.version.container;

    if (!container) throw new Error("container");
    const roster = sources.state.get();

    if (roster.kind !== "ready") throw new Error("source");
    const source = roster.sources.find((s) => s.id === media.sourceId);

    if (!source) throw new Error("source");

    await prepareAdmission();

    const series = details.value?.kind === "series" ? details.value : undefined;
    const seriesKey = series?.title?.key;

    const order =
      series && seriesKey
        ? episodesIn(series, media.version, { kind: "series" }).map((ref) => ref.id)
        : undefined;

    const copyId = await native.enqueue(
      JSON.stringify({
        key: JSON.stringify([media.sourceId, media.kind, id, container]),
        sourceId: media.sourceId,
        sourceLabel: source.label,
        kind: media.kind,
        mediaId: id,
        container,
        title: title.title,
        year: title.year,
        duration: episode?.duration ?? details.value?.duration ?? null,
        season: episode?.season,
        episode: episode?.number,
        episodeName: episode?.title,
        seriesKey,
        seriesId: seriesKey ? media.version.id : undefined,
        order,
      }),
    );

    if (title.posterUrl) {
      try {
        await native.cacheArtwork(copyId, title.posterUrl);
      } catch {
        /* The media stays queued when optional artwork cannot be saved. */
      }
    }
  }

  const held = new Set<string>();
  let authority = Promise.resolve();
  const unconfirmed = new Set<string>();
  let revision = 0;

  function syncPlayer(active = true) {
    const pass = ++revision;
    authority = authority
      .catch(() => {})
      .then(async () => {
        if (pass !== revision) return;
        const state = player.state.get();

        // Paused playback can still hold its provider connection open.
        const next =
          active &&
          state.kind === "playing" &&
          state.intent.kind !== "file" &&
          state.phase !== "failed" &&
          state.phase !== "ended" &&
          !state.failure
            ? state.intent.sourceId
            : undefined;

        if (next && !held.has(next)) {
          await native.blockSource(next, true);
          held.add(next);

          if (pass !== revision) return;
        }

        for (const previous of held) {
          if (pass !== revision) return;

          if (previous === next || unconfirmed.has(previous)) continue;

          const released = await player.release(
            (hold) => hold.kind === "source" && hold.sourceId === previous,
          );

          if (released.some((entry) => entry.outcome === "unconfirmed")) unconfirmed.add(previous);

          if (pass !== revision) return;

          if (unconfirmed.has(previous)) continue;
          await native.blockSource(previous, false);
          held.delete(previous);

          if (pass !== revision) return;
        }
      });

    return authority;
  }

  const removing = new Set<string>();
  const rowEpoch = new Map<string, number>();

  async function durableRow(id: string): Promise<DownloadRow | null | "unreadable"> {
    try {
      const parsed = Snapshot(JSON.parse(await native.snapshot()));

      if (parsed instanceof type.errors) return "unreadable";

      return parsed.rows.find((entry) => entry.id === id) ?? null;
    } catch {
      return "unreadable";
    }
  }

  async function runCommand(
    row: DownloadRow,
    action: Action,
    recordDetailsError = false,
  ): Promise<"playing" | "closing" | null> {
    if (providerRequired("download", row.sourceId)) return null;

    if (removing.has(row.id)) return null;
    removing.add(row.id);

    const hadRow = model.state.get().rows.some((entry) => entry.id === row.id);
    const epoch = rowEpoch.get(row.id) ?? 0;
    let refusal: "playing" | "closing" | null = null;

    const retry = async () => {
      if ((rowEpoch.get(row.id) ?? 0) !== epoch) {
        rowErrors.delete(row.id);
        presentation.set((value) => value + 1);
        await model.change(async () => {}, row.id);

        return;
      }

      let current = model.state.get().rows.find((entry) => entry.id === row.id);
      let stale = current ? current.state !== row.state || current.reason !== row.reason : hadRow;

      if (!stale && hadRow && (action === "remove" || action === "cancel")) {
        const durable = await durableRow(row.id);

        if (durable === "unreadable") {
          await model.refresh();

          return;
        }

        if (!durable || durable.state !== row.state || durable.reason !== row.reason) {
          stale = true;
        } else {
          current = durable;
        }
      }

      if (stale) {
        rowErrors.delete(row.id);
        presentation.set((value) => value + 1);
        await model.change(async () => {}, row.id);

        return;
      }

      alertRefusal(await runCommand(current ?? row, action, recordDetailsError));
    };

    try {
      await model.change(
        async () => {
          try {
            // Retry repeats the reader checks too, because playback may have changed.
            if (action === "remove" || action === "cancel") {
              const inUse = await fileInUse(row.id);

              if (inUse) {
                refusal = inUse;
                rowErrors.delete(row.id);

                return;
              }

              leaving.add(row.id);
            }

            await native.command(row.id, action);
            rowEpoch.set(row.id, (rowEpoch.get(row.id) ?? 0) + 1);
            rowErrors.delete(row.id);
          } catch (cause) {
            leaving.delete(row.id);

            if (recordDetailsError) {
              rowErrors.set(row.id, {
                serial: ++failures,
                state: row.state,
                reason: row.reason,
                kind: "write",
                retry: () => void retry(),
              });
            }

            throw cause;
          } finally {
            presentation.set((value) => value + 1);
          }
        },
        row.id,
        retry,
      );

      return refusal;
    } finally {
      removing.delete(row.id);
    }
  }

  async function openCopy(row: DownloadRow) {
    if (removing.has(row.id)) return;

    const currentBefore = model.state.get().rows.find((entry) => entry.id === row.id);

    if (!currentBefore || currentBefore.state !== "complete") {
      rowErrors.delete(row.id);
      presentation.set((value) => value + 1);

      return;
    }

    try {
      await downloads().playCopy(currentBefore);
      rowErrors.delete(row.id);
      presentation.set((value) => value + 1);
      router.push("/offline/play");
    } catch (cause) {
      if (cause instanceof Error && cause.message === "removing") return;

      // playCopy refreshes the native missing-file state before refusing.
      // Surface a localized failure when refresh could not establish a replacement state.
      const current = model.state.get().rows.find((entry) => entry.id === row.id);

      if (current?.state === "complete") {
        rowErrors.set(row.id, {
          serial: ++failures,
          state: current.state,
          reason: current.reason,
          kind: model.state.get().error === "read" ? "read" : "write",
          retry: () => void openCopy(current),
        });
        presentation.set((value) => value + 1);
      }
    }
  }

  let stop: (() => void) | undefined;
  let leases = 0;
  let visible = 0;
  let restored = false;

  function lease(screen: boolean) {
    leases++;

    if (screen) visible++;
    let released = false;

    return () => {
      if (released) return;
      released = true;

      if (screen) visible--;

      if (--leases === 0) stop?.();
    };
  }

  return {
    ...model,
    native,
    prompt,
    series() {
      return seriesDownloads(
        admissionPort,
        async (row) => (await fileInUse(row.id)) === null,
        refresh,
      );
    },
    start(screen = false) {
      if (stop) return lease(screen);

      const unregisterOffline = player.media?.registerOfflineNext(async (path) => {
        const parsed = Snapshot(JSON.parse(await native.snapshot()));

        if (parsed instanceof type.errors) return { kind: "read" };

        for (const row of parsed.rows) {
          if ((await native.filePath(row.id)) === path) return offlineNext(native, row);
        }

        return { kind: "last" };
      });

      const self = downloads();
      seriesOwner.set(self);

      const unregister = libraryIntents.register({
        download: (intent) => tapAction(intent.media, tapped(intent)),
      });

      const unregisterPresentation = libraryDownloads.register({
        snapshot: (media) => {
          const row = libraryDownloadRow(model.state.get().rows, media);
          const failure = failureOf(media, row)?.serial ?? "";

          return `${failure}:${row ? libraryDownloadToken(row) : ""}`;
        },
        subscribe: (listener) => {
          const first = model.state.subscribe(listener);
          const second = presentation.subscribe(listener);

          return () => {
            first();
            second();
          };
        },
        read: (media) => {
          const rows = model.state.get().rows;
          const failure = failureOf(media, libraryDownloadRow(rows, media));

          if (failure)
            return {
              text: t(
                failure.kind === "read" ? "Couldn't read downloads." : "Couldn't save that change.",
              ),
              label: t("Try again"),
              icon: "retry",
              quarters: 0,
              activate: failure.retry,
            };

          return libraryDownload(rows, media, (row, action) => {
            if (action === "open") {
              void openCopy(row);
            } else if (action === "replace") {
              if (providerRequired("download", row.sourceId)) return;
              askReplace(downloads(), row);
            } else {
              void runCommand(row, action, true).then(alertRefusal);
            }
          });
        },
      });

      const unsubscribe = player.state.subscribe(() => void syncPlayer().catch(() => {}));

      const app = AppState.addEventListener("change", (state) => {
        if (state === "active") void refresh();
      });

      const timer = setInterval(() => {
        void syncPlayer().catch(() => {});

        if (
          AppState.currentState === "active" &&
          // What a bulk download added is on none of these rows until a read of it succeeds.
          (visible > 0 ||
            seriesBusy.get() ||
            model.stale() ||
            model.state.get().rows.some((row) => row.state === "queued" || row.state === "running"))
        )
          void refresh();
      }, 1500);

      void refresh(!restored)
        .then(async () => {
          if (!restored) {
            held.clear();
            unconfirmed.clear();
          }

          restored = true;
          await syncPlayer(!!stop);
        })
        .catch(() => {});
      stop = () => {
        unregisterOffline?.();

        if (seriesOwner.get() === self) seriesOwner.set(undefined);

        unregister();
        unregisterPresentation();
        unsubscribe();
        app.remove();
        clearInterval(timer);
        stop = undefined;
        void syncPlayer(false).catch(() => {});
      };

      return lease(screen);
    },
    async replace(row: DownloadRow) {
      if (providerRequired("download", row.sourceId)) return "provider-required";

      // Native saves the series order it is sent, which a bulk download can have changed since
      // `row` was read. `row` still says what the viewer agreed to replace.
      const current = await durableRow(row.id);

      if (current === "unreadable") throw new Error("read");

      if (!current) {
        await refresh();

        return "skipped";
      }

      const review: unknown = JSON.parse(
        await native.review(JSON.stringify([{ ...current, artwork: undefined }])),
      );

      const parsed = type({ token: "string" })(review);

      if (parsed instanceof type.errors) throw new Error("review");

      try {
        const inUse = await fileInUse(row.id);

        if (inUse) return inUse;

        const outcome = await admissionPort.admit(
          parsed.token,
          row.key,
          row.reason === "file-changed" ? "changed" : "missing",
        );

        if (outcome === "replaced") {
          rowEpoch.set(row.id, (rowEpoch.get(row.id) ?? 0) + 1);
          rowErrors.delete(row.id);
        }

        return outcome;
      } finally {
        await native.endReview(parsed.token);
        await refresh();
      }
    },
    async playCopy(row: DownloadRow) {
      if (removing.has(row.id)) throw new Error("removing");
      let path: string;

      try {
        path = await native.path(row.id);
      } catch (cause) {
        await model.refresh();
        throw cause;
      }

      if (removing.has(row.id)) throw new Error("removing");
      player.play({ kind: "file", path, title: row.title });
    },
    command(row: DownloadRow, action: Action) {
      return runCommand(row, action);
    },
  };
}

/** The root calls startDownloads at cold launch, outside provider guards.
 * Each registration owns an idempotent lease; the last release stops subscriptions.
 */
export function startDownloads() {
  return downloads().start();
}

export function downloads() {
  return (owner ??= createRuntime());
}
