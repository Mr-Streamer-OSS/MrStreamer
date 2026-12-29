// Downloads through the real main runtime: the fake provider at the HTTP boundary, ffprobe and
// the loopback proxy for copies, and a disk that can fail the way a full or missing one does.
// Their folders, pictures and queue have files of their own beside this one.
import { type as arkType } from "arktype";
import { JsonValue } from "../../../packages/contracts/src/json-value.ts";
import { randomUUID } from "node:crypto";
import * as files from "node:fs/promises";
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { basename, join } from "node:path";
import { Writable } from "node:stream";
import { defined } from "@mrstreamer/core/defined";
import { AppFailure, type AppError } from "@mrstreamer/contracts/errors";
import { Failed } from "@mrstreamer/core/failure";
import {
  transfer,
  type TransferRequest,
  fileDisk,
  type Disk,
} from "../src/main/downloads/transfer.ts";
import type { DownloadFailure } from "@mrstreamer/contracts/downloads";
import type { TitleRef } from "@mrstreamer/contracts/ondemand";
import { setLanguage } from "@mrstreamer/core/i18n";
import { playlistGroupId } from "@mrstreamer/core/playlist/import";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { OperationObserver, OperationOutcome } from "../src/main/analytics/operations.ts";
import type { AnalyticsFailure } from "@mrstreamer/contracts/analytics";
import { resourceKey } from "../src/main/playback/source-identity.ts";
import { Database, databaseLayer } from "../src/main/platform/database.ts";
import { DownloadStore, downloadStoreLayer } from "../src/main/platform/downloads-store.ts";
import { Profiles } from "../src/main/platform/profile-store.ts";
import { copyProgress } from "../src/main/platform/profile-copy-progress.ts";
import { fixture } from "./fake-provider.ts";
import { startFakeTmdb } from "./fake-tmdb.ts";
import { collect, demoLogin, fakeProvider, promised, runtimeFor, tempDir } from "./support.ts";
import {
  CHANGES,
  DECODERS,
  FILM,
  LONG,
  actualFiles,
  app,
  connected,
  copyOf,
  cutsHost,
  digest,
  episode,
  hasTools,
  mappedFilm,
  movie,
  playlistHost,
  read,
  seriesDetailsHold,
  serveSubdl,
  useMovedClock,
  withCopies,
  written,
} from "./downloads-app.ts";

vi.mock("node:fs/promises", { spy: true });

vi.mock("node:stream/promises", { spy: true });

describe.skipIf(!hasTools)("transfer identity callback failures", () => {
  const advice = {
    kind: "keychain-refused",
    portal: "open",
  } satisfies AppError;

  it.each([
    { name: "Failed advice", cause: new Failed({ error: advice }), error: advice },
    { name: "AppFailure advice", cause: new AppFailure(advice), error: advice },
    {
      name: "ordinary Error",
      cause: new Error("Identity could not be saved"),
      error: { kind: "unexpected", detail: "Identity could not be saved" },
    },
    {
      name: "primitive cause",
      cause: "Identity storage unavailable",
      error: { kind: "unexpected", detail: "Identity storage unavailable" },
    },
  ])("keeps the partial on initial $name and transfers it on retry", async ({ cause, error }) => {
    const provider = await fakeProvider({ slotReleaseMs: 0 });

    const film = provider.titles.movies.find((each) =>
      each.name.startsWith("TEST | Long subtitles"),
    )!;

    const bytes = fixture(film.fixture!);
    const part = join(await tempDir(), "media.part");
    const before = Buffer.from("Earlier partial file");
    await writeFile(part, before);
    let refusing = true;

    const request: TransferRequest = {
      url: `${provider.url}/movie/demo/demo/${film.id}.${film.container}`,
      headers: {},
      request: fetch,
      userAgent: "MR Streamer test",
      part,
      known: null,
      signal: new AbortController().signal,
      progress: () => {},
      identify: () => {
        if (refusing) throw cause;
      },
    };

    expect(await transfer(request)).toEqual({ kind: "failed", failure: { kind: "app", error } });
    expect(await readFile(part)).toEqual(before);
    refusing = false;
    expect(await transfer(request)).toMatchObject({ kind: "complete", size: bytes.length });
    expect(digest(await readFile(part))).toBe(digest(bytes));
  });
});

describe.skipIf(!hasTools)("downloads", () => {
  it("downloads a movie and an episode, then plays the copies with no provider request", async () => {
    const { provider, dataDir, subscriptionId, downloads, playback, find } = await connected();
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    const show = episode(provider, subscriptionId);
    const first = await downloads.add(film.ref);
    const second = await downloads.add(show.ref);
    expect(first).toMatchObject({
      title: { kind: "movie", id: film.ref.id },
      subscription: { id: subscriptionId },
    });
    expect(second).toMatchObject({
      episodeName: expect.any(String),
      title: { season: 1, episode: 2 },
    });
    // Asking again answers the same download.
    expect((await downloads.add(film.ref)).id).toBe(first.id);
    await vi.waitFor(
      async () => {
        expect((await find(first.id))?.status.kind).toBe("complete");
        expect((await find(second.id))?.status.kind).toBe("complete");
      },
      { timeout: LONG },
    );
    expect(digest(await copyOf(dataDir, first.id))).toBe(digest(film.bytes));
    expect(digest(await copyOf(dataDir, second.id))).toBe(digest(show.bytes));
    const listed = await find(first.id);
    expect(listed).toMatchObject({
      size: film.bytes.length,
      posterUrl: expect.stringMatching(/^mrstreamer:\/\/download\//),
    });
    expect(provider.mostFilesAtOnce()).toBe(1);

    const asked = provider.fileRequests();

    const copy = await playback.openCopy(
      {
        id: first.id,
        path: join(dataDir, "downloads", first.id, "media.mkv"),
        container: "mkv",
        title: first.title,
        progress: null,
      },
      DECODERS,
    );

    expect(copy.audio.length).toBe(2);
    expect(copy.subtitles.length).toBeGreaterThan(0);
    expect(await read(copy.url, 0)).toBeGreaterThan(0);
    expect(await read(copy.url, 2)).toBeGreaterThan(0);
    await downloads.recordProgress(first.id, 3, 10);
    // Opened again at once, it says where it was left before any list has told of it.
    const again = await playback.openCopy(await downloads.copy(first.id), DECODERS);
    expect(again.progress).toEqual({ position: 3, duration: 10 });
    expect((await find(first.id))?.progress).toEqual({ position: 3, duration: 10 });
    expect(provider.fileRequests()).toBe(asked);
    await playback.close(again.sessionId);
  }, 60_000);

  it("goes on from the partial file after a restart when the provider proves it is the same file", async () => {
    const { provider, dataDir, subscriptionId, downloads, find, quit } = await connected();
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    provider.stallMovieFile(film.id, 200_000, 60_000);
    const queued = await downloads.add(film.ref);
    await vi.waitFor(
      async () => {
        const status = (await find(queued.id))?.status;
        expect(status).toMatchObject({ kind: "transferring", received: 200_000 });
      },
      { timeout: LONG },
    );
    await written(dataDir, queued.id, 200_000);
    await quit();
    const sentBefore = provider.fileBytes();
    await vi.waitFor(() => expect(provider.activeStreams()).toBe(0));

    const again = await app(dataDir);
    await vi.waitFor(
      async () => expect((await again.find(queued.id))?.status.kind).toBe("complete"),
      { timeout: LONG },
    );
    expect(digest(await copyOf(dataDir, queued.id))).toBe(digest(film.bytes));
    // Only the rest was sent again.
    expect(provider.fileBytes() - sentBefore).toBe(film.bytes.length - 200_000);
  }, 60_000);

  it("starts again, and says so, when the file was replaced or the provider ignores ranges", async () => {
    for (const options of [{}, { wholeFiles: true }]) {
      const { provider, dataDir, subscriptionId, downloads, find, quit } = await connected(options);
      const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
      provider.stallMovieFile(film.id, 200_000, 60_000);
      const queued = await downloads.add(film.ref);
      await vi.waitFor(
        async () => {
          expect((await find(queued.id))?.status).toMatchObject({ received: 200_000 });
        },
        { timeout: LONG },
      );
      await written(dataDir, queued.id, 200_000);
      await quit();
      const replacement = fixture("title-long-subs.mkv");

      if (!options.wholeFiles) provider.replaceMovieFile(film.id, replacement);
      provider.stallMovieFile(film.id, Number.MAX_SAFE_INTEGER, 0);
      const sentBefore = provider.fileBytes();
      const again = await app(dataDir);
      await vi.waitFor(
        async () => expect((await again.find(queued.id))?.status.kind).toBe("complete"),
        { timeout: LONG },
      );
      // The whole file again from its first byte, never the old bytes with new ones after them.
      const copy = options.wholeFiles ? film.bytes : replacement;
      expect(digest(await copyOf(dataDir, queued.id))).toBe(digest(copy));
      expect(provider.fileBytes() - sentBefore).toBe(copy.length);
    }
  }, 120_000);

  it("keeps a partial file the old file's until a replacement is written over it, through a full disk or a crash", async () => {
    const { provider, dataDir, subscriptionId, downloads, find, quit } = await connected();
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    provider.stallMovieFile(film.id, 200_000, 60_000);
    const queued = await downloads.add(film.ref);
    await vi.waitFor(
      async () => expect((await find(queued.id))?.status).toMatchObject({ received: 200_000 }),
      { timeout: LONG },
    );
    await written(dataDir, queued.id, 200_000);
    await quit();
    await vi.waitFor(() => expect(provider.activeStreams()).toBe(0));
    // As long as the first, of other bytes: only its mark tells it apart.
    const replacement = Buffer.from(film.bytes);
    replacement.fill(0xab, 0, 200_000);
    provider.replaceMovieFile(film.id, replacement);
    provider.stallMovieFile(film.id, Number.MAX_SAFE_INTEGER, 0);

    // The app stops as the replacement is about to be written, before the partial was emptied,
    // as a crash would: a start from what was on disk then takes the replacement whole.
    const writing = Promise.withResolvers<void>();

    const crashing = await app(dataDir, {
      ...fileDisk,
      write: () => {
        writing.resolve();

        return new Writable({ write: () => {} });
      },
    });

    await writing.promise;
    const crashed = await tempDir();
    await cp(dataDir, crashed, { recursive: true });
    await crashing.quit();
    const recovered = await app(crashed);
    await vi.waitFor(
      async () => expect((await recovered.find(queued.id))?.status.kind).toBe("complete"),
      { timeout: LONG },
    );
    expect(digest(await copyOf(crashed, queued.id))).toBe(digest(replacement));
    await recovered.quit();

    // No room for the replacement: the partial stays the old file's, and Retry takes the new one.
    let free = 0;
    const full = await app(dataDir, { ...fileDisk, free: async () => free });
    await vi.waitFor(
      async () =>
        expect((await full.find(queued.id))?.status).toMatchObject({
          kind: "failed",
          failure: { kind: "disk-full" },
        }),
      { timeout: LONG },
    );
    free = Number.MAX_SAFE_INTEGER;
    await full.downloads.retry(queued.id);
    await vi.waitFor(
      async () => expect((await full.find(queued.id))?.status.kind).toBe("complete"),
      { timeout: LONG },
    );
    expect(digest(await copyOf(dataDir, queued.id))).toBe(digest(replacement));
  }, 90_000);

  it("gives the connection to playback of its subscription, waits, then finishes", async () => {
    const { provider, dataDir, subscriptionId, downloads, playback, onDemand, find } =
      await connected();

    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    const other = movie(provider, subscriptionId, "TEST | Index at the end");
    provider.stallMovieFile(film.id, 200_000, 60_000);
    const queued = await downloads.add(film.ref);
    await vi.waitFor(
      async () => {
        expect((await find(queued.id))?.status).toMatchObject({
          kind: "transferring",
          received: 200_000,
        });
      },
      { timeout: LONG },
    );
    // One connection allowed: the stream opens only because the download gave its own back.
    const file = await onDemand.file(other.ref);
    const playing = await playback.openTitle(other.ref, file.url, DECODERS, file);
    expect(await read(playing.url, 0)).toBeGreaterThan(0);
    expect((await find(queued.id))?.status.kind).toBe("waiting");
    expect(provider.mostFilesAtOnce()).toBe(1);
    // Going on from wherever its partial file ended, it is sent the rest without a pause.
    provider.stallMovieFile(film.id, Number.MAX_SAFE_INTEGER, 0);
    await playback.close(playing.sessionId);
    await vi.waitFor(async () => expect((await find(queued.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    expect(digest(await copyOf(dataDir, queued.id))).toBe(digest(film.bytes));
    expect(provider.mostFilesAtOnce()).toBe(1);
  }, 60_000);

  it("fails an open whose download hasn't closed its partial file in time, and opens once it has", async () => {
    // The first partial file closes only when the test lets it; it keeps none of its bytes.
    const closing = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let held = true;

    const disk: Disk = {
      ...fileDisk,
      write: (path, start) => {
        if (!held) return fileDisk.write(path, start);
        held = false;

        return new Writable({
          write: (_chunk, _encoding, done) => done(),
          destroy: (error, done) => {
            closing.resolve();
            void closed.promise.then(() => done(error));
          },
        });
      },
    };

    const { provider, dataDir, subscriptionId, downloads, playback, onDemand, find } =
      await connected({}, disk);

    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    const other = movie(provider, subscriptionId, "TEST | Index at the end");
    provider.stallMovieFile(film.id, 200_000, 60_000);
    const queued = await downloads.add(film.ref);
    await vi.waitFor(
      async () => expect((await find(queued.id))?.status).toMatchObject({ received: 200_000 }),
      { timeout: LONG },
    );
    const asked = provider.fileRequests();
    const file = await onDemand.file(other.ref);
    // The open waits 10 s for the partial file to close: the clock is moved on past that.
    useMovedClock();

    const refused = expect(
      playback.openTitle(other.ref, file.url, DECODERS, file),
    ).rejects.toMatchObject({ error: { kind: "stream", failure: { kind: "network" } } });

    await closing.promise;

    try {
      await vi.advanceTimersByTimeAsync(10_000);
      // The provider hears nothing of the stream while the download's file is still open.
      await refused;
      expect(provider.fileRequests()).toBe(asked);
    } finally {
      closed.resolve();
    }

    // Asked again once it closed, it plays.
    const playing = await playback.openTitle(other.ref, file.url, DECODERS, file);
    expect(await read(playing.url, 0)).toBeGreaterThan(0);
    expect(provider.mostFilesAtOnce()).toBe(1);
    provider.stallMovieFile(film.id, Number.MAX_SAFE_INTEGER, 0);
    await playback.close(playing.sessionId);
    await vi.waitFor(async () => expect((await find(queued.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    expect(digest(await copyOf(dataDir, queued.id))).toBe(digest(film.bytes));
  }, 60_000);

  it("cancels mid-request and while queued, leaving nothing, and retries a failed one", async () => {
    const { provider, dataDir, subscriptionId, downloads, find } = await connected();
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    const next = movie(provider, subscriptionId, "TEST | Index at the end");
    const broken = movie(provider, subscriptionId, "TEST | Missing file");
    provider.stallMovieFile(film.id, 200_000, 60_000);
    const running = await downloads.add(film.ref);
    const waiting = await downloads.add(next.ref);
    await vi.waitFor(
      async () => {
        expect((await find(running.id))?.status.kind).toBe("transferring");
        expect((await find(waiting.id))?.status.kind).toBe("queued");
      },
      { timeout: LONG },
    );
    await downloads.remove(waiting.id);
    await downloads.remove(running.id);
    // The request ended with the cancel.
    await vi.waitFor(() => expect(provider.activeStreams()).toBe(0));
    expect((await downloads.list()).items).toEqual([]);
    expect(await readdir(join(dataDir, "downloads"))).toEqual([]);

    const failing = await downloads.add(broken.ref);
    await vi.waitFor(
      async () => {
        expect((await find(failing.id))?.status).toMatchObject({
          kind: "failed",
          failure: { kind: "stream", failure: { kind: "unavailable" } },
        });
      },
      { timeout: LONG },
    );
    const asked = provider.fileRequests();
    await downloads.retry(failing.id);
    await vi.waitFor(
      async () => {
        expect(provider.fileRequests()).toBeGreaterThan(asked);
        expect((await find(failing.id))?.status.kind).toBe("failed");
      },
      { timeout: LONG },
    );
  }, 60_000);

  it("tells of a failed download added again while its subscription plays", async () => {
    const { provider, subscriptionId, runtime, downloads, playback, onDemand, find } =
      await connected();

    const broken = movie(provider, subscriptionId, "TEST | Missing file");
    const other = movie(provider, subscriptionId, "TEST | Index at the end");
    const failing = await downloads.add(broken.ref);
    await vi.waitFor(async () => expect((await find(failing.id))?.status.kind).toBe("failed"), {
      timeout: LONG,
    });
    const file = await onDemand.file(other.ref);
    const playing = await playback.openTitle(other.ref, file.url, DECODERS, file);
    const told = await collect(runtime, downloads.changes);
    // Playback holds the subscription, so no start of the download tells of it instead.
    const again = await downloads.add(broken.ref);
    expect(again).toMatchObject({ id: failing.id, status: { kind: "waiting" } });
    await vi.waitFor(() =>
      expect(told.at(-1)?.items).toMatchObject([{ id: failing.id, status: { kind: "waiting" } }]),
    );
    await playback.close(playing.sessionId);
  }, 60_000);

  it("fails on a full disk or a missing folder, and never makes a copy of the partial", async () => {
    // The error the disk fails each write with, and the room it says it has: the file system's
    // where null. One start serves each case, the download retried after the disk changes.
    let fails: { code: string; message: string } | null = {
      code: "ENOSPC",
      message: "no space left on device",
    };

    let free: number | null = null;

    const disk: Disk = {
      ...fileDisk,
      free: async (dir) => free ?? fileDisk.free(dir),
      write: (path, start) => {
        const failure = fails;

        if (!failure) return fileDisk.write(path, start);

        return new Writable({
          write: (_chunk, _encoding, done) =>
            done(Object.assign(new Error(failure.message), { code: failure.code })),
        });
      },
    };

    const { provider, subscriptionId, downloads, find } = await connected({}, disk);
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const queued = await downloads.add(film.ref);

    const failsWith = (failure: DownloadFailure) =>
      vi.waitFor(
        async () => expect((await find(queued.id))?.status).toEqual({ kind: "failed", failure }),
        { timeout: LONG },
      );

    await failsWith({ kind: "disk-full", needed: null });

    // Too little room for the file, known before a byte of it is written.
    fails = null;
    free = 1000;
    await downloads.retry(queued.id);
    await failsWith({ kind: "disk-full", needed: film.bytes.length - 1000 });

    free = null;
    fails = { code: "ENOENT", message: "no such file or directory" };
    await downloads.retry(queued.id);
    await failsWith({ kind: "folder", detail: expect.any(String) });
    const items = (await downloads.list()).items;
    expect(items.every((item) => item.status.kind !== "complete")).toBe(true);
  }, 60_000);

  it("reports refused startup completion recovery and recovers the same copy on restart", async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, dataDir, find, playback, subtitles } = started;
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await downloads.recordProgress(done.id, 3, 10);
    const copy = await downloads.copy(done.id);
    const session = await playback.openCopy(copy, DECODERS);
    await subtitles.timing(session.sessionId, { offset: -2, speed: 1 });
    const keptSubtitles = await subtitles.saved(session.sessionId);
    expect(keptSubtitles).not.toBeNull();
    await playback.close(session.sessionId);
    await started.quit();

    // The file was renamed, but the app stopped before its completion reached the inventory.
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));
    onTestFinished(() => db.close());
    db.prepare(
      "update downloads set record = json_set(record, '$.state', 'queued') where id = ?",
    ).run(done.id);
    db.exec(`create trigger refuse_recovery before insert on downloads
      begin select raise(abort, 'recovery inventory refused'); end`);
    const sent = provider.fileBytes();
    const refused = await app(dataDir);

    const failure = {
      error: { kind: "unexpected", detail: expect.stringContaining("recovery inventory refused") },
    };

    await expect(refused.downloads.list()).rejects.toMatchObject(failure);
    expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
    await refused.quit();

    // Another start still reports the refusal; it must not have claimed durable completion.
    const stillRefused = await app(dataDir);
    await expect(stillRefused.downloads.list()).rejects.toMatchObject(failure);
    await stillRefused.quit();
    db.exec("drop trigger refuse_recovery");

    const recovered = await app(dataDir);
    expect((await recovered.downloads.list()).items).toMatchObject([
      { id: done.id, status: { kind: "complete" }, progress: { position: 3, duration: 10 } },
    ]);
    expect(await recovered.downloads.copy(done.id)).toEqual(copy);
    const played = await recovered.playback.openCopy(copy, DECODERS);
    expect(await recovered.subtitles.saved(played.sessionId)).toEqual(keptSubtitles);
    await recovered.playback.close(played.sessionId);
    expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
    await recovered.quit();

    const again = await app(dataDir);
    expect((await again.downloads.list()).items).toMatchObject([
      { id: done.id, status: { kind: "complete" }, progress: { position: 3, duration: 10 } },
    ]);
    expect(await again.downloads.copy(done.id)).toEqual(copy);
    expect(provider.fileBytes()).toBe(sent);
    await again.quit();
  }, 60_000);

  it("refuses account removal while the startup inventory is unreadable and retries after repair", async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, dataDir, find } = started;
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await started.quit();

    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      db.exec("alter table downloads rename column record to unreadable");
      const refused = await app(dataDir);

      try {
        await expect(refused.downloads.list()).rejects.toMatchObject({
          error: { kind: "unexpected" },
        });
        await expect(refused.roster.remove(subscriptionId, false)).rejects.toMatchObject({
          error: { kind: "unexpected" },
        });
        expect((await refused.subscriptions.list()).map((each) => each.id)).toContain(
          subscriptionId,
        );
        expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
      } finally {
        await refused.quit();
        db.exec("alter table downloads rename column unreadable to record");
      }
    } finally {
      db.close();
    }

    const recovered = await app(dataDir);
    expect((await recovered.downloads.list()).items).toMatchObject([
      { id: done.id, status: { kind: "complete" } },
    ]);
    await recovered.roster.remove(subscriptionId, false);
    expect(await recovered.subscriptions.list()).toEqual([]);
    expect((await recovered.downloads.list()).items).toMatchObject([
      { id: done.id, status: { kind: "complete" } },
    ]);
    expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
    await recovered.quit();
  }, 60_000);

  it("refuses account removal until startup recovery can save, then removes only unfinished downloads", async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, dataDir, find } = started;
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });

    const otherProvider = await fakeProvider({ slotReleaseMs: 0 });
    const other = await started.subscriptions.add(demoLogin(otherProvider));
    await started.onDemand.refresh(other.id);
    const otherFilm = movie(otherProvider, other.id, "TEST | Index at the end");
    const otherDone = await downloads.add(otherFilm.ref);
    await vi.waitFor(async () => expect((await find(otherDone.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });

    const held = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    provider.stallMovieFile(held.id, 30_000, 60_000);
    const unfinished = await downloads.add(held.ref);
    await downloads.pause(unfinished.id);
    await started.quit();

    // A completed rename whose inventory save was interrupted, beside a genuinely unfinished row.
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));
    onTestFinished(() => db.close());
    db.prepare(
      "update downloads set record = json_set(record, '$.state', 'queued') where id = ?",
    ).run(done.id);
    db.exec(`create trigger refuse_recovery before insert on downloads
      begin select raise(abort, 'recovery inventory refused'); end`);

    const refused = await app(dataDir);

    const failure = {
      error: { kind: "unexpected", detail: expect.stringContaining("recovery inventory refused") },
    };

    await expect(refused.downloads.list()).rejects.toMatchObject(failure);

    const removal = await refused.roster.remove(subscriptionId, true).then(
      () => "removed",
      (cause: unknown) => cause,
    );

    expect(removal).toMatchObject(failure);
    expect((await refused.subscriptions.list()).map((each) => each.id)).toContain(subscriptionId);
    expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
    expect(digest(await copyOf(dataDir, otherDone.id))).toBe(digest(otherFilm.bytes));
    await refused.quit();
    db.exec("drop trigger refuse_recovery");

    const retry = await app(dataDir);
    expect((await retry.downloads.list()).items.map((each) => each.id)).toEqual(
      expect.arrayContaining([done.id, otherDone.id, unfinished.id]),
    );
    await retry.roster.remove(subscriptionId, true);
    expect((await retry.subscriptions.list()).map((each) => each.id)).toEqual([other.id]);
    expect((await retry.downloads.list()).items.map((each) => each.id).sort()).toEqual(
      [done.id, otherDone.id].sort(),
    );
    await expect(stat(join(dataDir, "downloads", unfinished.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await retry.quit();

    const again = await app(dataDir);
    expect((await again.subscriptions.list()).map((each) => each.id)).toEqual([other.id]);
    const items = (await again.downloads.list()).items;
    expect(items.map((each) => each.id).sort()).toEqual([done.id, otherDone.id].sort());
    expect(items.every((each) => each.status.kind === "complete")).toBe(true);
    expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
    expect(digest(await copyOf(dataDir, otherDone.id))).toBe(digest(otherFilm.bytes));
    await again.quit();
  }, 60_000);

  it("keeps account removal retryable when a late admitted download refuses cleanup", async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, dataDir, find } = started;
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    const otherProvider = await fakeProvider({ slotReleaseMs: 0 });
    const other = await started.subscriptions.add(demoLogin(otherProvider));
    await started.onDemand.refresh(other.id);
    const otherFilm = movie(otherProvider, other.id, "TEST | Index at the end");
    const otherDone = await downloads.add(otherFilm.ref);
    await vi.waitFor(async () => expect((await find(otherDone.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await started.quit();

    // Recover a completed rename before exercising removal beside ordinary unfinished copies.
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      db.prepare(
        "update downloads set record = json_set(record, '$.state', 'queued') where id = ?",
      ).run(done.id);
    } finally {
      db.close();
    }

    const tmdb = await startFakeTmdb();
    onTestFinished(() => tmdb.close());
    const current = await app(dataDir, undefined, tmdb);
    expect((await current.find(done.id))?.status.kind).toBe("complete");
    const firstFilm = movie(provider, subscriptionId, "TEST | Two sound tracks");
    const lateFilm = movie(provider, subscriptionId, "TEST | Old AVI");
    provider.stallMovieFile(firstFilm.id, 30_000, 60_000);
    provider.stallMovieFile(lateFilm.id, 30_000, 60_000);
    const first = await current.downloads.add(firstFilm.ref);
    await current.downloads.pause(first.id);
    const firstDrain = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const lateDrain = Promise.withResolvers<void>();
    const releaseLate = Promise.withResolvers<void>();
    let lateId: string | undefined;

    const fault = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
      if (String(path) === join(dataDir, "downloads", first.id)) {
        firstDrain.resolve();
        await releaseFirst.promise;
      }

      if (lateId && String(path) === join(dataDir, "downloads", lateId)) {
        lateDrain.resolve();
        await releaseLate.promise;
        throw Object.assign(new Error("late cleanup denied"), { code: "EACCES" });
      }

      return actualFiles.rm(path, options);
    });

    try {
      const removal = current.roster.remove(subscriptionId, true).then(
        () => "removed",
        (cause: unknown) => cause,
      );

      await firstDrain.promise;
      const late = await current.downloads.add(lateFilm.ref);
      lateId = late.id;
      await current.downloads.pause(late.id);
      // Start lookup while saved, finish while the mandatory final drain excludes the source.
      tmdb.failSeasons("hold");
      const asked = tmdb.seasonRequests().length;
      const adding = current.downloads.add(episode(provider, subscriptionId).ref);
      void adding.catch(() => {});
      await vi.waitFor(() => expect(tmdb.seasonRequests().length).toBeGreaterThan(asked));
      releaseFirst.resolve();
      await lateDrain.promise;
      tmdb.failSeasons(null);
      await expect(adding).rejects.toMatchObject({ error: { kind: "no-subscription" } });
      await expect(current.downloads.add(firstFilm.ref)).rejects.toMatchObject({
        error: { kind: "no-subscription" },
      });
      releaseLate.resolve();
      expect(await removal).toMatchObject({ error: { kind: "unexpected" } });
      expect((await current.subscriptions.list()).map((each) => each.id).sort()).toEqual(
        [subscriptionId, other.id].sort(),
      );
      expect(await current.subscriptions.sourceOf(subscriptionId)).toMatchObject({
        id: subscriptionId,
      });
      expect((await current.find(late.id))?.status.kind).toBe("failed");
      expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
      expect(digest(await copyOf(dataDir, otherDone.id))).toBe(digest(otherFilm.bytes));
      fault.mockRestore();
      await current.roster.remove(subscriptionId, true);
      expect((await current.subscriptions.list()).map((each) => each.id)).toEqual([other.id]);

      for (const id of [first.id, late.id])
        await expect(stat(join(dataDir, "downloads", id))).rejects.toMatchObject({
          code: "ENOENT",
        });
    } finally {
      releaseFirst.resolve();
      releaseLate.resolve();
      tmdb.failSeasons(null);
      fault.mockRestore();
      await current.quit();
    }

    const again = await app(dataDir);

    try {
      expect((await again.subscriptions.list()).map((each) => each.id)).toEqual([other.id]);
      const items = (await again.downloads.list()).items;
      expect(items.map((each) => each.id).sort()).toEqual([done.id, otherDone.id].sort());
      expect(items.every((each) => each.status.kind === "complete")).toBe(true);
      expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
      expect(digest(await copyOf(dataDir, otherDone.id))).toBe(digest(otherFilm.bytes));
    } finally {
      await again.quit();
    }
  }, 60_000);

  it("lists incomplete downloads without seeding personal progress", async () => {
    const { provider, subscriptionId, downloads, dataDir, runtime } = await connected();
    await (await promised(runtime, Profiles)).active();
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    provider.stallMovieFile(film.id, 200_000, 60_000);
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      db.exec("create table profile_copy_progress (unreadable text)");
      const queued = await downloads.add(film.ref);
      db.exec("drop table profile_copy_progress");
      db.exec("begin immediate");

      try {
        expect(
          (await downloads.list()).items.find((item) => item.id === queued.id)?.progress,
        ).toBeNull();
      } finally {
        db.exec("rollback");
      }
    } finally {
      db.close();
    }
  });

  it("migrates personal copy positions once, separates exact copies, and retries refused writes", async () => {
    const { provider, dataDir, subscriptionId, downloads, find, quit } = await connected();
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await quit();
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    // What an earlier build kept in the download record, written as its inventory saves it.
    const legacy = (to: DatabaseSync) =>
      to
        .prepare(
          "update downloads set record = json_set(record, '$.progress', json(?)) where id = ?",
        )
        .run(JSON.stringify({ position: 4, duration: 8, at: Date.now() }), done.id);

    const other = randomUUID();
    legacy(db);
    db.prepare(
      "insert into downloads (id, added_at, record) select ?, added_at, json_set(record, '$.id', ?) from downloads where id = ?",
    ).run(other, other, done.id);
    // The upgrade fixture has no personal table, as in the previous release.
    db.exec("drop table if exists profile_copy_progress");
    db.close();
    await cp(join(dataDir, "downloads", done.id), join(dataDir, "downloads", other), {
      recursive: true,
    });
    const again = await app(dataDir);
    expect((await again.downloads.copy(done.id)).progress).toEqual({ position: 4, duration: 8 });
    await again.downloads.recordProgress(done.id, 0, 8);
    expect((await again.downloads.copy(other)).progress).toEqual({ position: 4, duration: 8 });
    const lock = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      lock.exec("begin immediate");
      await expect(again.downloads.recordProgress(done.id, 6, 8)).rejects.toMatchObject({
        error: { kind: "unexpected" },
      });
    } finally {
      lock.exec("rollback");
      lock.close();
    }

    expect((await again.downloads.copy(done.id)).progress).toEqual({ position: 0, duration: 8 });
    await again.downloads.recordProgress(other, 7, 8);
    await again.roster.remove(subscriptionId, true);
    await again.quit();
    // A background inventory writer still holding the upgrade's document saves it later.
    const inventory = new DatabaseSync(join(dataDir, "mrstreamer.db"));
    legacy(inventory);
    inventory.close();
    const last = await app(dataDir);
    onTestFinished(last.quit);
    expect((await last.downloads.copy(done.id)).progress).toEqual({ position: 0, duration: 8 });
    expect((await last.downloads.copy(other)).progress).toEqual({ position: 7, duration: 8 });
    expect((await last.find(done.id))?.progress).toEqual({ position: 0, duration: 8 });
  }, 60_000);

  it("lists every copy's own position, whatever deleted copies left behind", async () => {
    const kept = { position: 40, duration: 90 };
    const zero = { position: 0, duration: 90 };
    const { dataDir, ids } = await withCopies([kept, null, zero, kept, null]);
    const { downloads, quit } = await app(dataDir);

    const listed = async () =>
      (await downloads.list()).items.map((item) => [item.id, item.progress] as const);

    expect(await listed()).toEqual([
      [ids[0], kept],
      [ids[1], null],
      [ids[2], zero],
      [ids[3], kept],
      [ids[4], null],
    ]);
    await downloads.recordProgress(ids[3]!, 7, 80);
    await downloads.recordProgress(ids[4]!, 0, 80);
    await downloads.recordProgress(ids[0]!, 55, 90);
    await downloads.remove(ids[0]!);
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));
    // A position no build can read, of a copy that is gone: nothing asks for it.
    db.prepare("update profile_copy_progress set position = 'gone' where copy_id = ?").run(ids[0]!);
    db.close();
    expect(await listed()).toEqual([
      [ids[1], null],
      [ids[2], zero],
      [ids[3], { position: 7, duration: 80 }],
      [ids[4], { position: 0, duration: 80 }],
    ]);
    await quit();
  });

  it("fails the list while positions of an earlier build can't be kept, then lists them", async () => {
    const kept = { position: 40, duration: 90 };
    const { dataDir } = await withCopies([kept, null, kept]);
    const { downloads } = await app(dataDir);
    const lock = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      // The table is there, as after an earlier list; its rows aren't.
      await downloads.list();
      lock.exec("delete from profile_copy_progress");
      lock.exec("begin immediate");
      await expect(downloads.list()).rejects.toMatchObject({ error: { kind: "unexpected" } });
      lock.exec("rollback");
    } finally {
      lock.close();
    }

    expect((await downloads.list()).items.map((item) => item.progress)).toEqual([kept, null, kept]);
  });

  it("keeps no copy's earlier position while another's can't be read or written", async () => {
    const kept = { position: 40, duration: 90 };
    const { dataDir, ids } = await withCopies([kept, kept]);
    const { downloads } = await app(dataDir);
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));
    onTestFinished(() => db.close());

    const refused = async () => {
      await expect(downloads.list()).rejects.toMatchObject({ error: { kind: "unexpected" } });

      return db
        .prepare("select copy_id from profile_copy_progress order by copy_id")
        .all()
        .map((row) => row["copy_id"]);
    };

    const listed = async () => (await downloads.list()).items.map((item) => item.progress);
    await downloads.list();

    // The first copy's row can't be read, the second has none yet.
    db.prepare("delete from profile_copy_progress where copy_id = ?").run(ids[1]!);
    db.exec("update profile_copy_progress set position = 'broken'");
    expect(await refused()).toEqual([ids[0]]);
    db.exec("update profile_copy_progress set position = 40");
    expect(await listed()).toEqual([kept, kept]);

    // Neither has one, and the second's can't be written.
    db.exec("delete from profile_copy_progress");
    db.exec(
      `create trigger refuse before insert on profile_copy_progress when new.copy_id = '${ids[1]!}'
      begin select raise(abort, 'refused'); end`,
    );
    expect(await refused()).toEqual([]);
    db.exec("drop trigger refuse");
    expect(await listed()).toEqual([kept, kept]);
  });

  it("asks the database no more for many copies than for one", async () => {
    const asked = async (copies: number) => {
      const { dataDir } = await withCopies(Array.from({ length: copies }, () => null));
      const { downloads } = await app(dataDir);
      // The first list keeps each copy's position; every later one only reads them.
      await downloads.list();
      const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");

      try {
        expect((await downloads.list()).items).toHaveLength(copies);

        return prepare.mock.calls.length;
      } finally {
        prepare.mockRestore();
      }
    };

    expect(await asked(60)).toBe(await asked(1));
  });

  it("ends unfinished downloads with their subscription and keeps its copies playable after a restart", async () => {
    const { provider, dataDir, subscriptionId, downloads, roster, find, quit } = await connected();
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const held = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await downloads.recordProgress(done.id, 4, 8);
    provider.stallMovieFile(held.id, 200_000, 60_000);
    const unfinished = await downloads.add(held.ref);
    await vi.waitFor(
      async () => expect((await find(unfinished.id))?.status.kind).toBe("transferring"),
      { timeout: LONG },
    );
    await roster.remove(subscriptionId, true);
    await vi.waitFor(() => expect(provider.activeStreams()).toBe(0));
    const after = await downloads.list();
    expect(after.ended).toBe(1);
    expect(after.items.map((item) => item.id)).toEqual([done.id]);
    expect(after.items[0]).toMatchObject({
      subscription: null,
      status: { kind: "complete" },
      progress: { position: 4, duration: 8 },
    });
    await quit();
    await provider.close();

    const again = await app(dataDir);
    expect(await again.subscriptions.list()).toEqual([]);
    const [kept] = (await again.downloads.list()).items;
    expect(kept).toMatchObject({
      id: done.id,
      name: expect.any(String),
      posterUrl: expect.any(String),
      progress: { position: 4 },
    });

    const copy = await again.playback.openCopy(
      {
        id: done.id,
        path: join(dataDir, "downloads", done.id, "media.mp4"),
        container: "mp4",
        title: kept!.title,
        progress: null,
      },
      DECODERS,
    );

    expect(await read(copy.url, 1)).toBeGreaterThan(0);
    await again.downloads.remove(done.id);
    expect((await again.downloads.list()).items).toEqual([]);
    expect(await readdir(join(dataDir, "downloads"))).toEqual([]);
  }, 60_000);

  it("converts a rejected offline video copy without contacting its provider", async () => {
    const { provider, subscriptionId, downloads, playback, find } = await connected();
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    provider.replaceMovieFile(film.id, Buffer.from(fixture("title-h264-10bit.mkv")));
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    const requests = provider.fileRequests();
    await provider.close();
    const copy = await playback.openCopy(await downloads.copy(done.id), DECODERS);

    for (const [query, expected] of [
      ["start=3&audio=2", "copy"],
      ["start=6&audio=2&picture=convert", "convert"],
      ["start=9&audio=1", "convert"],
    ]) {
      const response = await fetch(`${copy.url}?${query}`);
      expect(response.headers.get("x-title-video")).toBe(expected);
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    }

    expect(provider.fileRequests()).toBe(requests);
    await playback.close(copy.sessionId);
  });

  it("answers adds of one title made at once with one download", async () => {
    const { provider, subscriptionId, downloads, find, quit } = await connected();
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const [first, second] = await Promise.all([downloads.add(film.ref), downloads.add(film.ref)]);
    expect(second.id).toBe(first.id);
    expect((await downloads.list()).items.map((item) => item.id)).toEqual([first.id]);
    await vi.waitFor(async () => expect((await find(first.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await quit();
  }, 60_000);

  it("queues nothing of a subscription removed while the episode's details were asked for", async () => {
    const tmdb = await startFakeTmdb();
    onTestFinished(() => tmdb.close());
    const provider = await fakeProvider({ maxConnections: 1, slotReleaseMs: 0 });
    const dataDir = await tempDir();

    const { subscriptions, onDemand, downloads, roster, quit } = await app(
      dataDir,
      undefined,
      tmdb,
    );

    const saved = await subscriptions.add(demoLogin(provider));
    await onDemand.refresh(saved.id);
    tmdb.failSeasons("hold");
    const asked = tmdb.seasonRequests().length;
    const adding = downloads.add(episode(provider, saved.id).ref);
    // Removal aborts the held request immediately; observe its rejection before the assertion below.
    void adding.catch(() => {});
    await vi.waitFor(() => expect(tmdb.seasonRequests().length).toBeGreaterThan(asked));
    await roster.remove(saved.id, true);
    // TMDB answers only now, once the subscription has gone.
    tmdb.failSeasons(null);
    await expect(adding).rejects.toMatchObject({ error: { kind: "no-subscription" } });
    expect((await downloads.list()).items).toEqual([]);
    await quit();
  }, 60_000);

  it.each([
    { overtaken: 1, replaced: false, ends: "complete", requests: 2 },
    { overtaken: 2, replaced: false, ends: "failed", requests: 2 },
    { overtaken: 1, replaced: true, ends: "failed", requests: 1 },
  ] as const)(
    "looks an episode's file up again once, and no more nor under a login replaced meanwhile, when catalogue refreshes overtake the lookup as its transfer starts (%o)",
    async ({ overtaken, replaced, ends, requests }) => {
      const hold = seriesDetailsHold();

      const { provider, dataDir, subscriptionId, downloads, subscriptions, onDemand, find, quit } =
        await connected();

      // The episode waits behind a stalled film, with the details it was queued by.
      const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
      provider.stallMovieFile(film.id, 200_000, 60_000);
      const first = await downloads.add(film.ref);
      await vi.waitFor(
        async () => expect((await find(first.id))?.status.kind).toBe("transferring"),
        { timeout: LONG },
      );
      const target = episode(provider, subscriptionId);
      const queued = await downloads.add(target.ref);
      // Of an older catalogue since this refresh, those details are asked for again as it starts.
      await onDemand.refresh(subscriptionId);
      const asked = provider.detailRequests();
      const holds = Array.from({ length: overtaken }, hold);
      await downloads.pause(first.id);

      // Each refresh is accepted while the lookup's answer is still on its way.
      for (const held of holds) {
        await held.arrived;

        if (replaced) await subscriptions.add(demoLogin(provider));
        await onDemand.refresh(subscriptionId);
        held.release();
      }

      await vi.waitFor(async () => expect((await find(queued.id))?.status.kind).toBe(ends), {
        timeout: LONG,
      });
      // Renewed once only, and not at all once the login was replaced during the lookup.
      expect(provider.detailRequests() - asked).toBe(requests);

      if (ends === "complete")
        expect(digest(await copyOf(dataDir, queued.id))).toBe(digest(target.bytes));
      else
        expect((await find(queued.id))?.status).toMatchObject({
          failure: { kind: "app", error: { kind: "unexpected" } },
        });
      await quit();
    },
    60_000,
  );

  it("asks again when the provider is still freeing the connection of the download before", async () => {
    const { provider, dataDir, subscriptionId, downloads, find } = await connected({
      slotReleaseMs: 800,
    });

    const first = movie(provider, subscriptionId, "TEST | Index at the end");
    const second = movie(provider, subscriptionId, "TEST | Old AVI");
    const a = await downloads.add(first.ref);
    const b = await downloads.add(second.ref);
    await vi.waitFor(
      async () => {
        expect((await find(a.id))?.status.kind).toBe("complete");
        expect((await find(b.id))?.status.kind).toBe("complete");
      },
      { timeout: LONG },
    );
    expect(digest(await copyOf(dataDir, b.id))).toBe(digest(second.bytes));
    expect(provider.mostFilesAtOnce()).toBe(1);
  }, 60_000);

  it("says a copy whose file is gone is missing, plays nothing of it, and still deletes it", async () => {
    const { provider, dataDir, subscriptionId, runtime, downloads, find } = await connected();
    const told = await collect(runtime, downloads.changes);
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    useMovedClock();
    const done = await downloads.add(film.ref);
    await vi.waitFor(() => expect(told.at(-1)?.items[0]?.status.kind).toBe("complete"), {
      timeout: LONG,
    });

    // Nothing more to tell of, so no later list of the finished copy can be what finds it gone.
    for (let heard = 0; heard !== told.length;) {
      heard = told.length;
      await vi.advanceTimersByTimeAsync(CHANGES);
      // Read as the list the window hears is, and after it.
      await downloads.list();
    }

    await rm(join(dataDir, "downloads", done.id, "media.mp4"));
    // Opening it is what finds the file gone, so the window that last heard complete hears of it.
    await expect(downloads.copy(done.id)).rejects.toMatchObject({
      error: { kind: "stream", failure: { kind: "unavailable" } },
    });
    await vi.waitFor(() =>
      expect(told.at(-1)?.items).toMatchObject([{ id: done.id, status: { kind: "missing" } }]),
    );
    expect((await find(done.id))?.status.kind).toBe("missing");
    await downloads.remove(done.id);
    expect((await downloads.list()).items).toEqual([]);
  }, 60_000);

  it("tells of a deleted copy last, though a list made before it waited on the disk", async () => {
    let hold: PromiseWithResolvers<void> | null = null;
    const held = Promise.withResolvers<void>();

    const slow: Disk = {
      ...fileDisk,
      free: async (dir) => {
        const holding = hold;

        // Only the downloads folder's, which the list asks for; a transfer asks for its own.
        if (holding && basename(dir) === "downloads") {
          hold = null;
          held.resolve();
          await holding.promise;
        }

        return fileDisk.free(dir);
      },
    };

    const { provider, subscriptionId, runtime, downloads, find } = await connected({}, slow);
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    const told = await collect(runtime, downloads.changes);
    const release = Promise.withResolvers<void>();
    hold = release;
    useMovedClock();
    await downloads.recordProgress(done.id, 3, 20);
    // The list telling of that progress has the copy, and waits for the disk's free space.
    await held.promise;
    await downloads.remove(done.id);
    // Time for a later list to be told first, were one made meanwhile.
    await vi.advanceTimersByTimeAsync(2 * CHANGES);
    await downloads.list();
    release.resolve();
    await vi.waitFor(() => expect(told.at(-1)?.items).toEqual([]));
    expect((await downloads.list()).items).toEqual([]);
    const gone = told.findIndex((list) => list.items.length === 0);
    expect(told.slice(gone).flatMap((list) => list.items)).toEqual([]);
  }, 60_000);

  it("deletes no copy it can't read the record of, and says it can't read them", async () => {
    const { provider, dataDir, subscriptionId, downloads, find, quit } = await connected();
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await quit();
    // A download of a later build, with a record this one doesn't know.
    const later = randomUUID();
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));
    db.prepare("insert into downloads (id, added_at, record) values (?, ?, ?)").run(
      later,
      Date.now(),
      JSON.stringify({ id: later, kept: "differently" }),
    );
    db.close();
    await mkdir(join(dataDir, "downloads", later));
    await writeFile(join(dataDir, "downloads", later, "media.mkv"), "a later build's copy");

    const again = await app(dataDir);
    expect((await again.downloads.list()).items.map((item) => item.id)).toEqual([done.id]);
    await again.quit();
    expect((await readdir(join(dataDir, "downloads"))).toSorted()).toEqual(
      [done.id, later].toSorted(),
    );

    // A database that can't be opened lists, queues and deletes nothing.
    await writeFile(join(dataDir, "mrstreamer.db"), "not a database");
    const unreadable = await app(dataDir);
    await expect(unreadable.downloads.list()).rejects.toMatchObject({
      error: { kind: "unexpected" },
    });
    await expect(unreadable.downloads.add(film.ref)).rejects.toMatchObject({
      error: { kind: "unexpected" },
    });
    expect((await readdir(join(dataDir, "downloads"))).toSorted()).toEqual(
      [done.id, later].toSorted(),
    );
    expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
    await unreadable.quit();
  }, 60_000);

  it("lets another subscription play while a download goes on", async () => {
    const { provider, subscriptionId, downloads, subscriptions, onDemand, playback, find } =
      await connected();

    const other = await fakeProvider({ maxConnections: 1, slotReleaseMs: 0 });
    const second = await subscriptions.add(demoLogin(other));
    await onDemand.refresh(second.id);
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    // The download pauses while the other plays, then goes on once the clock is moved past it.
    useMovedClock();
    provider.stallMovieFile(film.id, 200_000, 10_000);
    const queued = await downloads.add(film.ref);
    await vi.waitFor(
      async () => expect((await find(queued.id))?.status).toMatchObject({ received: 200_000 }),
      { timeout: LONG },
    );
    const elsewhere = movie(other, second.id, "TEST | Index at the end");
    const file = await onDemand.file(elsewhere.ref);
    const playing = await playback.openTitle(elsewhere.ref, file.url, DECODERS, file);
    expect(await read(playing.url, 0)).toBeGreaterThan(0);
    expect((await find(queued.id))?.status.kind).toBe("transferring");
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(async () => expect((await find(queued.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    // The download's provider was asked once for the file, never stopped for the other's stream.
    expect(provider.fileRequests()).toBe(2);
    await playback.close(playing.sessionId);
  }, 60_000);

  it("waits out a provider that stops sending for longer than it took to answer", async () => {
    const { provider, dataDir, subscriptionId, downloads, find } = await connected();
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    // A pause past the 15 s an answer gets to start, well within the minute a body may say
    // nothing: the clock is moved on through it rather than waited out.
    useMovedClock();
    provider.stallMovieFile(film.id, 30_000, 17_000);
    const queued = await downloads.add(film.ref);
    await vi.waitFor(
      async () => expect((await find(queued.id))?.status).toMatchObject({ received: 30_000 }),
      { timeout: LONG },
    );
    await vi.advanceTimersByTimeAsync(17_000);
    await vi.waitFor(async () => expect((await find(queued.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    expect(digest(await copyOf(dataDir, queued.id))).toBe(digest(film.bytes));
  }, 60_000);

  it("downloads a mapped playlist's film with its headers, and stops while the file is still looked up", async () => {
    const host = await playlistHost();

    try {
      const dataDir = await tempDir();
      const first = await app(dataDir);

      const saved = await first.subscriptions.add({
        server: host.link,
        username: "",
        password: "",
      });

      await first.subscriptions.mapPlaylist(saved.id, playlistGroupId("Films"), "movie");
      await first.onDemand.refresh(saved.id);
      const source = (await first.subscriptions.sources())[0]!;
      const [listed] = (await source.provider.onDemandCatalogue()).movies;
      const ref: TitleRef = { kind: "movie", subscriptionId: saved.id, id: listed!.id };
      // Quit with the file's answer held: the queue keeps it.
      const answer = host.hold(FILM);
      const queued = await first.downloads.add(ref);
      await answer.arrived;
      await first.quit();
      answer.release();

      // The next start reads the playlist again before it knows the file: removed meanwhile, the
      // file is never asked for.
      const files = host.asked(FILM);
      const list = host.hold("/list");
      const second = await app(dataDir);
      await list.arrived;
      expect((await second.find(queued.id))?.status.kind).toBe("transferring");
      await second.downloads.remove(queued.id);
      list.release();
      expect((await second.downloads.list()).items).toEqual([]);
      expect(await readdir(join(dataDir, "downloads"))).toEqual([]);

      // Queued again and quit while it is looked up: the next start finishes it.
      const again = await second.downloads.add(ref);
      await vi.waitFor(
        async () => expect((await second.find(again.id))?.status.kind).toBe("complete"),
        { timeout: LONG },
      );
      expect(digest(await copyOf(dataDir, again.id))).toBe(digest(host.film));
      // Once, for this one: the queue is long past the one removed.
      expect(host.asked(FILM)).toBe(files + 1);
      // What is kept on disk names no address: the secret in the file's path stays in memory.
      const db = new DatabaseSync(join(dataDir, "mrstreamer.db"), { readOnly: true });

      try {
        const kept = JSON.stringify(db.prepare("select * from downloads").all());
        expect(kept).toContain(again.id);
        expect(kept).not.toContain("s3cr3t");
        expect(kept).not.toContain("127.0.0.1");
      } finally {
        db.close();
      }

      const another = await second.downloads.add({ ...ref });
      expect(another.id).toBe(again.id);
      await second.quit();
    } finally {
      await host.close();
    }
  }, 60_000);

  it("starts again when a file's address redirects to another query, whatever its mark", async () => {
    const host = await cutsHost();
    host.state.held = true;

    try {
      const dataDir = await tempDir();
      const started = await app(dataDir);
      const queued = await started.downloads.add(await mappedFilm(started, host.link));
      await vi.waitFor(
        async () =>
          expect((await started.find(queued.id))?.status).toMatchObject({ received: 40_000 }),
        { timeout: LONG },
      );
      await written(dataDir, queued.id, 40_000);
      await started.quit();
      host.state.cut = "b";
      host.state.held = false;
      const again = await app(dataDir);
      await vi.waitFor(
        async () => expect((await again.find(queued.id))?.status.kind).toBe("complete"),
        { timeout: LONG },
      );
      expect(digest(await copyOf(dataDir, queued.id))).toBe(digest(host.second));
      await again.quit();
    } finally {
      await host.close();
    }
  }, 60_000);

  it.each([
    { after: "the address redirected to another query", host: {}, from: 2 },
    {
      after: "an answer of another query didn't say its size",
      host: { film: "h264-aac.mpegts", lengthless: true },
      from: 0,
    },
  ])(
    "brings no subtitle along that was chosen or timed after $after",
    async (cases) => {
      const service = serveSubdl();
      const host = await cutsHost(cases.host);

      try {
        const dataDir = await tempDir();
        const started = await app(dataDir);
        const { playback, onDemand, subtitles } = started;
        await subtitles.configure(
          { enabled: true, service: "subdl", languages: ["en"] },
          { subdl: { apiKey: "fixture-key" } },
        );
        const ref = await mappedFilm(started, host.link);
        const file = await onDemand.file(ref);
        const session = await playback.openTitle(ref, file.url, DECODERS, file);

        const choose = async (release: string) => {
          service.answer.release = release;
          const found = await subtitles.search(session.sessionId);

          return (await subtitles.choose(session.sessionId, found.results[0]!.id)).saved.selection!;
        };

        expect(await read(session.url, 0)).toBeGreaterThan(0);
        const first = await choose("Cut A");
        // The same address now leads to the other file, read again, under the same size and ETag.
        host.state.cut = "b";
        expect(await read(session.url, cases.from)).toBeGreaterThan(0);
        expect(host.asked(`/media.${file.container}?cut=b`)).toBeGreaterThan(0);
        const second = await choose("Cut B");
        await subtitles.timing(session.sessionId, { offset: 3, speed: 1 });
        await playback.close(session.sessionId);

        host.state.cut = "a";
        const queued = await started.downloads.add(ref);
        await vi.waitFor(
          async () => expect((await started.find(queued.id))?.status.kind).toBe("complete"),
          { timeout: LONG },
        );
        expect(digest(await copyOf(dataDir, queued.id))).toBe(digest(host.first));

        const copy = await playback.openCopy(
          {
            id: queued.id,
            path: join(dataDir, "downloads", queued.id, `media.${file.container}`),
            container: file.container,
            title: queued.title,
            progress: null,
          },
          DECODERS,
        );

        expect(await read(copy.url, 0)).toBeGreaterThan(0);
        expect(await subtitles.saved(copy.sessionId)).toBeNull();
        await expect(subtitles.show(copy.sessionId, second)).rejects.toBeDefined();
        // What was chosen while only the first file had been read came along, for its bytes.
        await subtitles.show(copy.sessionId, first);
        expect(await subtitles.saved(copy.sessionId)).toMatchObject({
          subtitle: { release: "Cut A" },
          timing: { offset: 0 },
        });
        await playback.close(copy.sessionId);
        await started.quit();
      } finally {
        await host.close();
      }
    },
    60_000,
  );

  it("brings saved subtitles along only for the very bytes they were saved for", async () => {
    const service = serveSubdl();

    const { provider, subscriptionId, downloads, playback, onDemand, subtitles, find, dataDir } =
      await connected({ maxConnections: 2, slotReleaseMs: 0 });

    await subtitles.configure(
      { enabled: true, service: "subdl", languages: ["en"] },
      { subdl: { apiKey: "fixture-key" } },
    );
    const same = movie(provider, subscriptionId, "TEST | Long subtitles");
    const other = movie(provider, subscriptionId, "TEST | Index at the end");

    for (const film of [same, other]) {
      const file = await onDemand.file(film.ref);
      const session = await playback.openTitle(film.ref, file.url, DECODERS, file);
      expect(await read(session.url, 0)).toBeGreaterThan(0);
      const found = await subtitles.search(session.sessionId);
      await subtitles.choose(session.sessionId, found.results[0]!.id);
      await subtitles.timing(session.sessionId, { offset: -2, speed: 1 });
      await playback.close(session.sessionId);
    }

    // The second film's file changes before it is downloaded: its subtitles were for other bytes.
    provider.replaceMovieFile(other.id, fixture("title-mpeg4-mp3.avi"));
    const kept = await downloads.add(same.ref);
    const changed = await downloads.add(other.ref);
    await vi.waitFor(
      async () => {
        expect((await find(kept.id))?.status.kind).toBe("complete");
        expect((await find(changed.id))?.status.kind).toBe("complete");
      },
      { timeout: LONG },
    );
    const asked = service.requests();

    const copies = [
      { id: kept.id, container: "mkv" },
      { id: changed.id, container: "mp4" },
    ];

    const saved = [];

    for (const { id, container } of copies) {
      const download = (await find(id))!;

      const copy = await playback.openCopy(
        {
          id,
          path: join(dataDir, "downloads", id, `media.${container}`),
          container,
          title: download.title,
          progress: null,
        },
        DECODERS,
      );

      saved.push(await subtitles.saved(copy.sessionId));
      // A copy is searched for nowhere.
      await expect(subtitles.search(copy.sessionId)).rejects.toBeDefined();
      await playback.close(copy.sessionId);
    }

    expect(saved[0]).toMatchObject({ subtitle: { release: "Cinema cut" }, timing: { offset: -2 } });
    expect(saved[1]).toBeNull();
    expect(service.requests()).toBe(asked);
  }, 60_000);

  it("brings no subtitle chosen while nothing proved the bytes, though the file was proven before", async () => {
    const service = serveSubdl();

    const { provider, subscriptionId, downloads, playback, onDemand, subtitles, find, dataDir } =
      await connected({ maxConnections: 2, slotReleaseMs: 0 });

    await subtitles.configure(
      { enabled: true, service: "subdl", languages: ["en"] },
      { subdl: { apiKey: "fixture-key" } },
    );
    const film = movie(provider, subscriptionId, "TEST | Index at the end");

    const choose = async (release: string) => {
      service.answer.release = release;
      const file = await onDemand.file(film.ref);
      const session = await playback.openTitle(film.ref, file.url, DECODERS, file);
      expect(await read(session.url, 0)).toBeGreaterThan(0);
      const found = await subtitles.search(session.sessionId);
      await subtitles.choose(session.sessionId, found.results[0]!.id);
      await playback.close(session.sessionId);
    };

    service.answer.fileMark = '"first"';
    await choose("Cinema cut");
    // Other bytes of the same size behind the address, with nothing to tell them by.
    const other = Buffer.from(film.bytes);
    other[50_000]! ^= 0xff;
    provider.replaceMovieFile(film.id, other);
    service.answer.fileMark = null;
    await choose("Another cut");
    // The first file is back, as its mark says, and is downloaded.
    provider.replaceMovieFile(film.id, film.bytes);
    service.answer.fileMark = '"first"';
    const queued = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(queued.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });

    const copy = await playback.openCopy(
      {
        id: queued.id,
        path: join(dataDir, "downloads", queued.id, "media.mp4"),
        container: "mp4",
        title: queued.title,
        progress: null,
      },
      DECODERS,
    );

    expect(await subtitles.saved(copy.sessionId)).toBeNull();
    await playback.close(copy.sessionId);
  }, 60_000);
});

describe.skipIf(!hasTools)("an episode's series", () => {
  it("keeps what an episode's series lists as it is queued, from the details it reads anyway, by series version and account", async () => {
    const { provider, dataDir, subscriptionId, downloads, subscriptions, onDemand, quit } =
      await connected();

    const dutch = provider.titles.series.find((each) => each.name === "TEST | Formats (NL)")!;
    const english = provider.titles.series.find((each) => each.name === "TEST | Formats (EN)")!;

    const ref = (
      series: typeof dutch,
      season: number,
      number: number,
      from = subscriptionId,
    ): TitleRef => ({
      kind: "episode",
      subscriptionId: from,
      id: String(series.seasons[season - 1]![number - 1]!.id),
      seriesId: String(series.id),
      season,
      episode: number,
    });

    // Saved before anything is queued: a lookup under way while a subscription has no lists yet
    // has them fetched again, and that overtakes a lookup in them.
    const elsewhere = await fakeProvider({ maxConnections: 1, second: true });
    const saved = await subscriptions.add(demoLogin(elsewhere));
    await onDemand.refresh(saved.id);

    const asked = provider.detailRequests();
    const first = await downloads.add(ref(dutch, 1, 2));
    // The series' details are what queuing an episode reads already: once, then kept.
    expect(provider.detailRequests() - asked).toBeLessThanOrEqual(1);
    const read = provider.detailRequests();
    const next = await downloads.add(ref(dutch, 2, 1));
    const other = await downloads.add(ref(english, 1, 1));

    const film = await downloads.add(
      movie(provider, subscriptionId, "TEST | Index at the end").ref,
    );

    expect(provider.detailRequests() - read).toBeLessThanOrEqual(2);

    // The same ids and TMDB id of another account's series stand apart.
    const german = elsewhere.titles.series.find((each) => each.name === "TEST | Formats (DE)")!;
    expect(german.id).toBe(dutch.id);
    const theirs = await downloads.add(ref(german, 1, 2, saved.id));

    const keys = async (list: Awaited<ReturnType<typeof downloads.list>>) => {
      const of = (id: string) => list.items.find((item) => item.id === id)!.series;

      return [of(first.id), of(next.id), of(other.id), of(film.id), of(theirs.id)] as const;
    };

    const check = async (list: Awaited<ReturnType<typeof downloads.list>>) => {
      const [a, b, english, movie, account] = await keys(list);
      expect(a).toEqual(expect.any(String));
      expect(b).toBe(a);
      expect(english).toEqual(expect.any(String));
      expect(english).not.toBe(a);
      expect(account).toEqual(expect.any(String));
      expect(account).not.toBe(a);
      expect(movie).toBeNull();
      expect(list.series[a!]).toEqual({
        seasons: [
          { number: 1, episodes: [1, 2, 3] },
          { number: 2, episodes: [1, 2] },
        ],
        sourceOrder: false,
      });

      // Made up for the window: nothing of the account or its server in it.
      for (const key of [a, english, account]) {
        expect(key).not.toMatch(/demo|127\.0\.0\.1|localhost/);
      }
    };

    await check(await downloads.list());
    await quit();
    // Kept with each record: the next start groups them alike, under keys of its own.
    const again = await app(dataDir);
    await check(await again.downloads.list());
  }, 60_000);

  it("keeps apart a series whose id the provider gave to another, and lets copies without a series stand alone", async () => {
    const { provider, dataDir, subscriptionId, downloads, onDemand, find, quit } =
      await connected();

    const dutch = provider.titles.series.find((each) => each.name === "TEST | Formats (NL)")!;

    const ref = (number: number): TitleRef => ({
      kind: "episode",
      subscriptionId,
      id: String(dutch.seasons[0]![number - 1]!.id),
      seriesId: String(dutch.id),
      season: 1,
      episode: number,
    });

    const before = await downloads.add(ref(2));
    // Finish the old copy before replacing its catalogue: a refresh can invalidate an in-flight file lookup.
    await vi.waitFor(async () => expect((await find(before.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    // The provider now lists another series under that id, with another TMDB id.
    provider.serveTitles((all) => ({
      ...all,
      series: all.series.map((each) => (each.id === dutch.id ? { ...each, tmdb: "777" } : each)),
    }));
    await onDemand.refresh(subscriptionId);
    const after = await downloads.add(ref(3));
    await vi.waitFor(
      async () => {
        expect((await find(before.id))?.status.kind).toBe("complete");
        expect((await find(after.id))?.status.kind).toBe("complete");
      },
      { timeout: LONG },
    );
    const keyOf = async (id: string) => (await find(id))?.series;
    expect(await keyOf(before.id)).toEqual(expect.any(String));
    expect(await keyOf(after.id)).toEqual(expect.any(String));
    expect(await keyOf(before.id)).not.toBe(await keyOf(after.id));
    await quit();

    // A record kept before series were, and one whose series this build can't read, stand alone.
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    const row = (id: string) =>
      arkType({ "[string]": JsonValue }).assert(
        JSON.parse(
          String(db.prepare("select record from downloads where id = ?").get(id)?.["record"]),
        ),
      );

    const { series: _kept, ...older } = row(before.id);
    const update = db.prepare("update downloads set record = ? where id = ?");
    update.run(JSON.stringify(older), before.id);
    update.run(JSON.stringify({ ...row(after.id), series: { seasons: "later" } }), after.id);
    db.close();
    const again = await app(dataDir);
    const listed = await again.downloads.list();
    expect(listed.items.map((item) => [item.id, item.status.kind, item.series]).toSorted()).toEqual(
      [
        [before.id, "complete", null],
        [after.id, "complete", null],
      ].toSorted(),
    );
    expect(listed.series).toEqual({});
  }, 60_000);
});

// Main makes its services before it applies the saved interface language, and the viewer can pick
// another while it runs: a failure made later is in the language of that moment.
it("says a download asked for after it went is gone in the interface language picked since", async () => {
  const { downloads, quit } = await app(await tempDir());
  setLanguage({ locale: "fr-FR", formats: "fr-FR" });
  onTestFinished(() => setLanguage({ locale: "en-US", formats: "en-US" }));
  const gone = { error: { kind: "unexpected", detail: "Ce téléchargement n'est plus là." } };
  await expect(downloads.retry("gone")).rejects.toMatchObject(gone);
  await expect(downloads.recordProgress("gone", 3, 10)).rejects.toMatchObject(gone);
  await quit();
});

// A Downloads table this build can't prepare fails every call from the start, before main applies
// the saved interface language: each one says so in the language picked since, and keeps every folder.
it("says Downloads can't be opened in the interface language picked since the start", async () => {
  const dataDir = await tempDir();
  const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));
  db.exec("create table downloads (id text primary key)");
  db.close();
  const kept = randomUUID();
  await mkdir(join(dataDir, "downloads", kept), { recursive: true });
  const { downloads, quit } = await app(dataDir);
  setLanguage({ locale: "fr-FR", formats: "fr-FR" });
  onTestFinished(() => setLanguage({ locale: "en-US", formats: "en-US" }));

  const closed = {
    error: { kind: "unexpected", detail: "Impossible d'ouvrir les téléchargements." },
  };

  await expect(downloads.list()).rejects.toMatchObject(closed);
  await expect(
    downloads.add({ kind: "movie", subscriptionId: "any", id: "1" }),
  ).rejects.toMatchObject(closed);
  await quit();
  expect(await readdir(join(dataDir, "downloads"))).toEqual([kept]);
});

it("recovers v0.0.24 move and cleanup rows that also name a parent device", async () => {
  const { dataDir, ids } = await withCopies([null]);
  const destination = await tempDir();
  const token = randomUUID();
  const moveId = randomUUID();
  const target = join(destination, moveId);
  const pendingTarget = join(destination, randomUUID());

  for (const folder of [target, pendingTarget]) {
    await mkdir(folder);
    await writeFile(join(folder, ".mrstreamer-owner"), token);
  }

  // The parent's identity as it was before a remount: only the token still names the folders.
  const device = "1:2";
  const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

  try {
    db.prepare(
      `update downloads set record = json_set(record, '$.moveTo', ?, '$.moveId', ?,
        '$.moveDevice', ?, '$.moveToken', ?) where id = ?`,
    ).run(destination, moveId, device, token, ids[0]!);
    db.prepare("insert into download_cleanup (path, record) values (?, ?)").run(
      pendingTarget,
      JSON.stringify({ path: pendingTarget, token, device }),
    );
  } finally {
    db.close();
  }

  const started = await app(dataDir);

  try {
    expect((await started.downloads.list()).items.map((copy) => copy.id)).toEqual(ids);
    expect(await readdir(destination)).toEqual([]);
  } finally {
    await started.quit();
  }

  const after = new DatabaseSync(join(dataDir, "mrstreamer.db"), { readOnly: true });

  try {
    expect(after.prepare("select path from download_cleanup").all()).toEqual([]);
    const row = after.prepare("select record from downloads where id = ?").get(ids[0]!);
    const saved = JSON.parse(String(row?.["record"]));
    expect(saved.moveTo).toBeUndefined();
    expect(saved.moveId).toBeUndefined();
    expect(saved.moveToken).toBeUndefined();
  } finally {
    after.close();
  }
});

it("never deletes a pending folder without an ownership token or folder mark", async () => {
  const { dataDir, ids } = await withCopies([null]);
  const destination = await tempDir();
  const folder = join(destination, randomUUID());
  await mkdir(folder);
  await writeFile(join(folder, "kept"), "kept");
  const parent = await stat(destination);
  const record = JSON.stringify({ path: folder, device: `${parent.dev}:${parent.ino}` });
  const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

  try {
    db.prepare("insert into download_cleanup (path, record) values (?, ?)").run(folder, record);
  } finally {
    db.close();
  }

  const started = await app(dataDir);

  try {
    expect((await started.downloads.list()).items.map((copy) => copy.id)).toEqual(ids);
    expect(await readFile(join(folder, "kept"), "utf8")).toBe("kept");
  } finally {
    await started.quit();
  }

  const after = new DatabaseSync(join(dataDir, "mrstreamer.db"), { readOnly: true });

  try {
    expect(after.prepare("select record from download_cleanup").get()?.["record"]).toBe(record);
  } finally {
    after.close();
  }
});

it("explains malformed download_cleanup records in every interface language without parser details, preserves bytes, and recovers after reopen", async () => {
  const started = await connected();
  const { provider, subscriptionId, downloads, dataDir, find } = started;
  const film = movie(provider, subscriptionId, "TEST | Index at the end");
  const done = await downloads.add(film.ref);
  await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
    timeout: LONG,
  });
  await started.quit();

  onTestFinished(() => setLanguage({ locale: "en-US", formats: "en-US" }));
  const dbPath = join(dataDir, "mrstreamer.db");

  const languages = [
    ["en-US", "Downloads can't be opened."],
    ["nl-NL", "Downloads kunnen niet worden geopend."],
    ["de-DE", "Downloads können nicht geöffnet werden."],
    ["fr-FR", "Impossible d'ouvrir les téléchargements."],
    ["es-ES", "No se pueden abrir las descargas."],
  ] as const;

  const malformed = [
    {
      path: "corrupt-probe",
      record: "{corrupt-json /Users/alice/secret https://user:pass@provider.example",
      checkAllLanguages: true,
    },
    {
      path: "/Users/alice/secret",
      record: JSON.stringify({ path: "/Users/alice/secret", token: 42 }),
      checkAllLanguages: false,
    },
    {
      path: "",
      record: JSON.stringify({ path: "" }),
      checkAllLanguages: false,
    },
    {
      path: "corrupt-probe",
      record: JSON.stringify({ path: "/Users/alice/other" }),
      checkAllLanguages: false,
    },
  ] as const;

  const setCleanupRow = (path: string, record: string) => {
    const db = new DatabaseSync(dbPath);

    try {
      db.exec("delete from download_cleanup");
      db.prepare("insert into download_cleanup (path, record) values (?, ?)").run(path, record);
    } finally {
      db.close();
    }
  };

  // A startup failure stays latched until restart. Give each row its own startup read.
  for (const probe of malformed) {
    setCleanupRow(probe.path, probe.record);
    setLanguage({ locale: "en-US", formats: "en-US" });
    const broken = await app(dataDir);

    try {
      const checks = probe.checkAllLanguages ? languages : [languages[0]];

      for (const [locale, expected] of checks) {
        setLanguage({ locale, formats: locale });

        const listError = await broken.downloads.list().then(
          () => null,
          (cause: unknown) => cause,
        );

        expect(listError).toMatchObject({ error: { kind: "unexpected", detail: expected } });

        if (probe.checkAllLanguages && locale === "fr-FR") {
          const addError = await broken.downloads.add(film.ref).then(
            () => null,
            (cause: unknown) => cause,
          );

          expect(addError).toMatchObject({ error: { kind: "unexpected", detail: expected } });
        }
      }

      // Original malformed row bytes and completed download bytes stay untouched.
      const inspectDb = new DatabaseSync(dbPath, { readOnly: true });

      try {
        expect(
          inspectDb.prepare("select record from download_cleanup where path = ?").get(probe.path)?.[
            "record"
          ],
        ).toBe(probe.record);
      } finally {
        inspectDb.close();
      }

      expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));

      // Repairing on disk without reopening still refuses startup-skipped inventory until restart.
      setLanguage({ locale: "en-US", formats: "en-US" });
      const repairDb = new DatabaseSync(dbPath);

      try {
        repairDb.exec("delete from download_cleanup");
      } finally {
        repairDb.close();
      }

      await expect(broken.downloads.list()).rejects.toMatchObject({
        error: { kind: "unexpected", detail: "Downloads can't be opened." },
      });
    } finally {
      await broken.quit();
    }
  }

  // Reopening after repair restores the complete copy intact.
  const recovered = await app(dataDir);

  try {
    expect((await recovered.downloads.list()).items).toMatchObject([
      { id: done.id, status: { kind: "complete" } },
    ]);
    expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
  } finally {
    await recovered.quit();
  }
}, 60_000);

it("preserves specific unrelated SQLite errors on download_cleanup reads while sanitizing broken table schema", async () => {
  onTestFinished(() => setLanguage({ locale: "en-US", formats: "en-US" }));

  // Incompatible download_cleanup schema at startup fails cleanly in the current language.
  const brokenDir = await tempDir();
  const brokenDb = new DatabaseSync(join(brokenDir, "mrstreamer.db"));
  brokenDb.exec("create table download_cleanup (path text primary key)");
  brokenDb.close();
  const broken = await app(brokenDir);
  setLanguage({ locale: "nl-NL", formats: "nl-NL" });
  await expect(broken.downloads.list()).rejects.toMatchObject({
    error: { kind: "unexpected", detail: "Downloads kunnen niet worden geopend." },
  });
  await broken.quit();

  // An unrelated SQLite runtime error keeps its specific error detail.
  setLanguage({ locale: "en-US", formats: "en-US" });
  const runtimeDir = await tempDir();

  const runtime = runtimeFor(
    downloadStoreLayer.pipe(Layer.provideMerge(databaseLayer(runtimeDir))),
  );

  const store = await promised(runtime, DownloadStore);
  expect(await store.cleanups()).toEqual([]);
  const external = new DatabaseSync(join(runtimeDir, "mrstreamer.db"));

  try {
    external.exec("drop table download_cleanup");
  } finally {
    external.close();
  }

  await expect(store.cleanups()).rejects.toMatchObject({
    error: { kind: "unexpected", detail: expect.stringContaining("no such table") },
  });
  await runtime.dispose();
});

it("observes actual download runs, successful completion, disk failure and cancelled transfers with bounded codes", async () => {
  const outcomes: { outcome: OperationOutcome; failure?: AnalyticsFailure }[] = [];
  let starts = 0;

  const observeTransfer: OperationObserver = () => {
    starts++;

    return (outcome, failure) => outcomes.push({ outcome, ...defined({ failure }) });
  };

  // The file system's room until the last download, which finds none.
  let full = false;
  const disk: Disk = { ...fileDisk, free: async (dir) => (full ? 0 : fileDisk.free(dir)) };
  const started = await connected({}, disk, observeTransfer);
  const film = movie(started.provider, started.subscriptionId, "TEST | Index at the end");
  const done = await started.downloads.add(film.ref);
  await vi.waitFor(
    async () => expect((await started.find(done.id))?.status.kind).toBe("complete"),
    { timeout: LONG },
  );
  expect(outcomes).toEqual([{ outcome: "success" }]);
  await started.downloads.add(film.ref);
  expect(starts).toBe(1);

  const stoppedFilm = movie(
    started.provider,
    started.subscriptionId,
    "TEST | Two sound tracks and subtitles (MULTI)",
  );

  started.provider.stallMovieFile(stoppedFilm.id, 200_000, 60_000);
  const stopped = await started.downloads.add(stoppedFilm.ref);
  await vi.waitFor(
    async () =>
      expect((await started.find(stopped.id))?.status).toMatchObject({
        kind: "transferring",
        received: 200_000,
      }),
    { timeout: LONG },
  );
  await started.downloads.remove(stopped.id);
  expect(outcomes).toEqual([{ outcome: "success" }, { outcome: "interrupted" }]);
  const preempted = await started.downloads.add(stoppedFilm.ref);
  await vi.waitFor(
    async () =>
      expect((await started.find(preempted.id))?.status).toMatchObject({
        kind: "transferring",
        received: 200_000,
      }),
    { timeout: LONG },
  );

  const opened = await started.playback.openTitle(
    film.ref,
    (await started.onDemand.file(film.ref)).url,
    DECODERS,
  );

  await vi.waitFor(() =>
    expect(outcomes).toEqual([
      { outcome: "success" },
      { outcome: "interrupted" },
      { outcome: "interrupted" },
    ]),
  );
  expect((await started.find(preempted.id))?.status.kind).toBe("waiting");
  await started.downloads.remove(preempted.id);
  await started.playback.close(opened.sessionId);
  full = true;

  const failed = await started.downloads.add(
    movie(started.provider, started.subscriptionId, "TEST | Old AVI").ref,
  );

  await vi.waitFor(
    async () => expect((await started.find(failed.id))?.status.kind).toBe("failed"),
    { timeout: LONG },
  );
  expect(outcomes).toEqual([
    { outcome: "success" },
    { outcome: "interrupted" },
    { outcome: "interrupted" },
    { outcome: "failed", failure: "disk" },
  ]);
  expect(starts).toBe(4);
}, 60_000);

it("seeds legacy copy positions only into Default and keeps each owner's explicit writes", async () => {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  let owner = "default";

  const personal = await Effect.runPromise(
    copyProgress.pipe(
      Effect.provideService(Database, { db }),
      Effect.provideService(Profiles, {
        active: Effect.sync(() => ({ id: owner, revision: 1 })),
      }),
    ),
  );

  const legacy = { position: 42, duration: 90 };
  expect(await Effect.runPromise(personal.read("download", "copy", legacy))).toEqual(legacy);
  owner = "another-profile";
  expect(await Effect.runPromise(personal.read("download", "copy", legacy))).toBeNull();
  await Effect.runPromise(personal.write("download", "copy", 7, 90));
  expect(await Effect.runPromise(personal.read("download", "copy", legacy))).toEqual({
    position: 7,
    duration: 90,
  });
  owner = "default";
  expect(await Effect.runPromise(personal.read("download", "copy", legacy))).toEqual(legacy);
});

it("reads many copies' positions at once for the owner asked, seeding only what has none", async () => {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());

  // As a build before watched times made it, with a position per owner and kind.
  db.exec(`create table profile_copy_progress (profile_id text not null, kind text not null,
    copy_id text not null, position real, duration real, primary key (profile_id, kind, copy_id))`);

  const row = db.prepare("insert into profile_copy_progress values (?, ?, ?, ?, ?)");
  row.run("default", "download", "watched", 5, 90);
  row.run("default", "download", "unwatched", null, null);
  row.run("default", "recording", "legacy", 1, 90);
  row.run("other", "download", "watched", 6, 90);

  const personal = await Effect.runPromise(
    copyProgress.pipe(
      Effect.provideService(Database, { db }),
      Effect.provideService(Profiles, { active: Effect.succeed({ id: "default", revision: 1 }) }),
    ),
  );

  const legacy = { position: 42, duration: 90 };

  const asked = ["new", "watched", "legacy", "unwatched"].map((id) => ({
    id,
    legacy: id === "new" ? null : legacy,
  }));

  const positions = async (id: string) =>
    [
      ...(await Effect.runPromise(personal.of({ id, revision: 1 }).readAll("download", asked))),
    ] as const;

  const ofDefault = [
    ["new", null],
    ["watched", { position: 5, duration: 90 }],
    ["legacy", legacy],
    ["unwatched", null],
  ];

  const ofOther = [
    ["new", null],
    ["watched", { position: 6, duration: 90 }],
    ["legacy", null],
    ["unwatched", null],
  ];

  expect(await positions("default")).toEqual(ofDefault);
  expect(await positions("other")).toEqual(ofOther);
  // What was seeded stays, whatever the inventory says later.
  asked.forEach((copy) => (copy.legacy = { position: 80, duration: 90 }));
  expect(await positions("default")).toEqual(ofDefault);
  expect(await positions("other")).toEqual(ofOther);
});

it("preserves a saved partial and fails cleanly when stat on the partial fails with a transient error", async () => {
  const dir = await tempDir();
  const part = join(dir, "media.mp4.part");
  const full = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
  const partialBytes = full.subarray(0, 10);
  await writeFile(part, partialBytes);

  const known = {
    resource: resourceKey("http://provider.test/film.mp4"),
    mark: 'etag "film-v1"',
    size: full.length,
  };

  // ENOENT still counts as 0 bytes.
  expect(await fileDisk.size(join(dir, "missing.part"))).toBe(0);

  for (const code of ["EIO", "EBUSY", "EACCES"] as const) {
    const statSpy = vi.spyOn(files, "stat").mockImplementationOnce(async () => {
      throw Object.assign(new Error(`transient ${code}`), { code });
    });

    const request = vi.fn<TransferRequest["request"]>();
    const identify = vi.fn<TransferRequest["identify"]>();

    try {
      const outcome = await transfer({
        url: "http://provider.test/film.mp4",
        headers: {},
        request,
        userAgent: "MrStreamerTest",
        part,
        known,
        signal: new AbortController().signal,
        progress: () => {},
        identify,
      });

      expect(outcome).toEqual({
        kind: "failed",
        failure: { kind: "folder", detail: expect.stringContaining(`transient ${code}`) },
      });
      expect(request).not.toHaveBeenCalled();
      expect(identify).not.toHaveBeenCalled();
      expect(await readFile(part)).toEqual(partialBytes);
    } finally {
      statSpy.mockRestore();
    }
  }

  // Aborting while disk.size fails treats the transfer as stopped, never failed.
  const aborting = new AbortController();

  const stopped = await transfer({
    url: "http://provider.test/film.mp4",
    headers: {},
    request: vi.fn<TransferRequest["request"]>(),
    userAgent: "MrStreamerTest",
    part,
    known,
    signal: aborting.signal,
    disk: {
      ...fileDisk,
      size: async () => {
        aborting.abort();
        throw Object.assign(new Error("transient EIO"), { code: "EIO" });
      },
    },
    progress: () => {},
    identify: () => {},
  });

  expect(stopped).toEqual({ kind: "stopped" });
  expect(await readFile(part)).toEqual(partialBytes);

  // Once the transient stat error clears, retrying resumes from byte 10 without restarting.
  let seenRange: string | null = null;

  const resumed = await transfer({
    url: "http://provider.test/film.mp4",
    headers: {},
    request: async (url, init) => {
      seenRange = new Headers(init?.headers).get("range");

      const response = new Response(full.subarray(10), {
        status: 206,
        headers: {
          "Content-Range": `bytes 10-${full.length - 1}/${full.length}`,
          ETag: '"film-v1"',
        },
      });

      Object.defineProperty(response, "url", { value: url });

      return response;
    },
    userAgent: "MrStreamerTest",
    part,
    known,
    signal: new AbortController().signal,
    progress: () => {},
    identify: () => {},
  });

  expect(seenRange).toBe("bytes=10-");
  expect(resumed).toEqual({ kind: "complete", size: full.length, identity: known });
  expect(await readFile(part)).toEqual(full);
});
