// Which download goes when, through the real main runtime: pauses, moves in the queue, and the
// connection lent to playback and taken back.
import { readdir } from "node:fs/promises";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { AppError } from "@mrstreamer/contracts/errors";
import { Failed } from "@mrstreamer/core/failure";
import { fileDisk, type Disk } from "../src/main/downloads/transfer.ts";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vitest";
import { PlaybackCoordination } from "../src/main/services/playback-coordination.ts";
import { fixture } from "./fake-provider.ts";
import { demoLogin, fakeProvider } from "./support.ts";
import {
  DECODERS,
  LONG,
  app,
  connected,
  copyOf,
  digest,
  hasTools,
  movie,
  partial,
  pictures,
  read,
  useMovedClock,
  written,
} from "./downloads-app.ts";

vi.mock("node:fs/promises", { spy: true });

vi.mock("node:stream/promises", { spy: true });

describe.skipIf(!hasTools)("the queue", () => {
  /** How main lists the downloads now: each one's id and how it stands, in its order. */
  const standing = async (downloads: Awaited<ReturnType<typeof app>>["downloads"]) =>
    (await downloads.list()).items.map((item) => [item.id, item.status.kind]);

  /** Queues `film` and waits for its copy: the queue has passed over whatever it left standing. */
  async function finished(
    { downloads, find }: Pick<Awaited<ReturnType<typeof app>>, "downloads" | "find">,
    film: ReturnType<typeof movie>,
  ) {
    const { id } = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
  }

  /**
   * Holds the admission to providers' connections, as a playback open or a subscription's removal
   * does while it runs; the function it answers lets go.
   */
  async function holdAdmission(runtime: Awaited<ReturnType<typeof app>>["runtime"]) {
    const coordination = await runtime.runPromise(PlaybackCoordination);
    const held = Promise.withResolvers<void>();
    const letGo = Promise.withResolvers<void>();

    const holding = runtime.runPromise(
      coordination.exclusive(
        Effect.promise(async () => {
          held.resolve();
          await letGo.promise;
        }),
      ),
    );

    await held.promise;

    return async () => {
      letGo.resolve();
      await holding;
    };
  }

  /**
   * A transfer paused while another copy of the app holds the database: the pause is written
   * down, the transfer stops and where it stopped can't be. Its partial file closes only once the
   * lock is taken, so the lock meets that very write. New injected cases fail that write at
   * SQLite instead; the production store preserves Failed advice and wraps other causes.
   */
  async function pausedUnkept(
    settlement?: { cause: unknown; error: AppError },
    fetchPicture?: typeof fetch,
    earlier?: string,
  ) {
    const closing = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    // `earlier` is written first, and done only once the one to pause is queued behind it.
    let ahead = earlier !== undefined;
    let holding = true;

    const disk: Disk = {
      ...fileDisk,
      write: (path, start) => {
        const sink = fileDisk.write(path, start);
        // A write under way as the file closes fails twice: to its caller, who gets it below, and here.
        sink.on("error", () => {});

        if (ahead) {
          ahead = false;

          return new Writable({
            write: (chunk, encoding, done) => void sink.write(chunk, encoding, done),
            final: (done) => void queued.promise.then(() => sink.end(() => done())),
          });
        }

        if (!holding) return sink;
        holding = false;

        return new Writable({
          write: (chunk, encoding, done) => void sink.write(chunk, encoding, done),
          final: (done) => void sink.end(() => done()),
          destroy: (error, done) => {
            closing.resolve();
            void closed.promise.then(() => {
              sink.destroy();
              done(error);
            });
          },
        });
      },
    };

    const started = await connected({}, disk, undefined, fetchPicture);

    const film = movie(
      started.provider,
      started.subscriptionId,
      "TEST | Two sound tracks and subtitles (MULTI)",
    );

    started.provider.stallMovieFile(film.id, 200_000, 60_000);

    // It finishes before the one to pause starts, which leaves its place in the queue free.
    const before =
      earlier &&
      (await started.downloads.add(movie(started.provider, started.subscriptionId, earlier).ref));

    const id = (await started.downloads.add(film.ref)).id;
    queued.resolve();
    await vi.waitFor(
      async () => expect((await started.find(id))?.status).toMatchObject({ received: 200_000 }),
      { timeout: LONG },
    );

    if (before) expect((await started.find(before.id))?.status.kind).toBe("complete");
    await written(started.dataDir, id, 200_000);
    // Which file the bytes are of is saved a moment later. With that save refused too, the transfer
    // would rightly start again from zero.
    const db = new DatabaseSync(join(started.dataDir, "mrstreamer.db"), { readOnly: true });

    try {
      await vi.waitFor(
        () => {
          const row = db.prepare("select record from downloads where id = ?").get(id);

          expect(JSON.parse(String(row?.["record"]))).toMatchObject({
            identity: { mark: expect.any(String) },
          });
        },
        { timeout: LONG },
      );
    } finally {
      db.close();
    }

    const pausing = started.downloads.pause(id);
    await closing.promise;

    if (settlement) {
      // Fail this download's settlement write at SQLite, through the real store's attempt adapter.
      const run = StatementSync.prototype.run;

      const refusal = vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
        this: StatementSync,
        ...args
      ) {
        if (this.sourceSQL.startsWith("insert into downloads ") && args.at(0) === id)
          throw settlement.cause;

        return run.apply(this, args);
      });

      closed.resolve();

      try {
        await expect(pausing).rejects.toMatchObject({ error: settlement.error });
      } finally {
        refusal.mockRestore();
      }
    } else {
      const lock = new DatabaseSync(join(started.dataDir, "mrstreamer.db"));
      lock.exec("begin exclusive");
      closed.resolve();

      try {
        await expect(pausing).rejects.toMatchObject({ error: { kind: "unexpected" } });
      } finally {
        lock.exec("rollback");
        lock.close();
      }
    }

    return { ...started, film, id };
  }

  it("pauses a transfer once its request ended, keeps its partial file, and goes on only when resumed", async () => {
    const { provider, dataDir, subscriptionId, downloads, find, quit } = await connected();
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    provider.stallMovieFile(film.id, 200_000, 60_000);
    const queued = await downloads.add(film.ref);
    await vi.waitFor(
      async () =>
        expect((await find(queued.id))?.status).toMatchObject({
          kind: "transferring",
          received: 200_000,
        }),
      { timeout: LONG },
    );
    await written(dataDir, queued.id, 200_000);
    const asked = provider.fileRequests();
    await downloads.pause(queued.id);
    // Answered once the request ended: nothing more is sent, and its partial file stays.
    const sent = provider.fileBytes();
    const paused = { kind: "paused", received: 200_000, size: film.bytes.length };
    expect((await find(queued.id))?.status).toEqual(paused);
    expect(await partial(dataDir, queued.id)).toBe(200_000);
    await vi.waitFor(() => expect(provider.activeStreams()).toBe(0), { timeout: 1000 });
    expect(provider.fileRequests()).toBe(asked);
    // Nothing takes it again: not the queue, nor the next start, which each go on with a later one.
    const later = movie(provider, subscriptionId, "TEST | Index at the end");
    const last = movie(provider, subscriptionId, "TEST | Old AVI");
    await finished({ downloads, find }, later);
    expect((await find(queued.id))?.status).toEqual(paused);
    await quit();
    const again = await app(dataDir);
    await finished(again, last);
    expect((await again.find(queued.id))?.status).toEqual(paused);
    // Each of the three was asked for once, and only the later two were sent since.
    expect(provider.fileRequests()).toBe(3 * asked);
    const others = later.bytes.length + last.bytes.length;
    expect(provider.fileBytes()).toBe(sent + others);

    // Resumed, it goes on from the partial file, which the provider proves is of the same file.
    provider.stallMovieFile(film.id, Number.MAX_SAFE_INTEGER, 0);
    await again.downloads.resume(queued.id);
    await vi.waitFor(
      async () => expect((await again.find(queued.id))?.status.kind).toBe("complete"),
      { timeout: LONG },
    );
    expect(digest(await copyOf(dataDir, queued.id))).toBe(digest(film.bytes));
    expect(provider.fileBytes() - sent - others).toBe(film.bytes.length - 200_000);
    expect(provider.mostFilesAtOnce()).toBe(1);
  }, 60_000);

  it("keeps a pause through playback and a receiver taking the connection, then goes on in order", async () => {
    const { provider, dataDir, subscriptionId, downloads, playback, onDemand, find } =
      await connected();

    const [first, held, last, shown] = [
      "TEST | Two sound tracks and subtitles (MULTI)",
      "TEST | Old AVI",
      "TEST | Long subtitles",
      "TEST | Index at the end",
    ].map((name) => movie(provider, subscriptionId, name));

    provider.stallMovieFile(first!.id, 200_000, 60_000);
    provider.stallMovieFile(last!.id, 30_000, 60_000);
    const a = (await downloads.add(first!.ref)).id;
    const b = (await downloads.add(held!.ref)).id;
    const c = (await downloads.add(last!.ref)).id;
    await vi.waitFor(
      async () =>
        expect((await find(a))?.status).toMatchObject({ kind: "transferring", received: 200_000 }),
      { timeout: LONG },
    );
    await written(dataDir, a, 200_000);
    await downloads.pause(b);
    // Playback of the subscription takes the connection: the others wait, the paused one says so.
    const file = await onDemand.file(shown!.ref);
    const playing = await playback.openTitle(shown!.ref, file.url, DECODERS, file);
    await vi.waitFor(async () =>
      expect(await standing(downloads)).toEqual([
        [a, "waiting"],
        [b, "paused"],
        [c, "waiting"],
      ]),
    );
    await playback.close(playing.sessionId);
    // Given back, the first goes on and finishes; the paused one is passed over for the last.
    await vi.waitFor(
      async () =>
        expect(await standing(downloads)).toEqual([
          [c, "transferring"],
          [b, "paused"],
          [a, "complete"],
        ]),
      { timeout: LONG },
    );
    await vi.waitFor(async () =>
      expect((await find(c))?.status).toMatchObject({ received: 30_000 }),
    );

    // A receiver takes it too, and gives it back to the same one.
    const receiving = await playback.openReceiverTitle(shown!.ref, file.url, {
      address: "127.0.0.1",
      decoders: DECODERS,
    });

    await vi.waitFor(async () =>
      expect(await standing(downloads)).toEqual([
        [b, "paused"],
        [c, "waiting"],
        [a, "complete"],
      ]),
    );
    provider.stallMovieFile(last!.id, Number.MAX_SAFE_INTEGER, 0);
    await playback.close(receiving.sessionId);
    await vi.waitFor(async () => expect((await find(c))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    // Neither gave the pause back: only Resume does.
    await finished({ downloads, find }, shown!);
    expect((await find(b))?.status).toEqual({ kind: "paused", received: 0, size: null });
    await downloads.resume(b);
    await vi.waitFor(async () => expect((await find(b))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    expect(provider.mostFilesAtOnce()).toBe(1);
  }, 60_000);

  it("moves the downloads waiting their turn, keeps the order through a restart, and never stops the transfer", async () => {
    const { provider, dataDir, subscriptionId, downloads, find, quit } = await connected();

    const titles = [
      "TEST | Two sound tracks and subtitles (MULTI)",
      "TEST | Index at the end",
      "TEST | Old AVI",
      "TEST | Long subtitles",
    ].map((name) => movie(provider, subscriptionId, name));

    provider.stallMovieFile(titles[0]!.id, 200_000, 60_000);
    // Added one after another, as a season's episodes are, they go in that order.
    const ids: string[] = [];

    for (const title of titles) ids.push((await downloads.add(title.ref)).id);
    const [a, b, c, d] = ids as [string, string, string, string];
    await vi.waitFor(
      async () =>
        expect((await find(a))?.status).toMatchObject({ kind: "transferring", received: 200_000 }),
      { timeout: LONG },
    );
    const order = async () => (await downloads.list()).items.map((item) => item.id);
    expect(await order()).toEqual([a, b, c, d]);
    const asked = provider.fileRequests();
    await downloads.move(d, -1);
    await downloads.move(d, -1);
    expect(await order()).toEqual([a, d, b, c]);
    // The first waiting goes no earlier, the last no later, and the transfer doesn't move.
    await downloads.move(d, -1);
    await downloads.move(c, 1);
    await downloads.move(a, 1);
    expect(await order()).toEqual([a, d, b, c]);
    // A paused one keeps its place, and moves as the others do.
    await downloads.pause(b);
    await downloads.move(b, 1);
    expect(await standing(downloads)).toEqual([
      [a, "transferring"],
      [d, "queued"],
      [c, "queued"],
      [b, "paused"],
    ]);
    // None of it stopped the transfer.
    expect((await find(a))?.status).toMatchObject({ received: 200_000 });
    expect(provider.fileRequests()).toBe(asked);

    await written(dataDir, a, 200_000);
    await quit();
    provider.stallMovieFile(titles[3]!.id, 30_000, 60_000);
    const again = await app(dataDir);
    // The first goes on at the start and finishes; then the one moved up, not the one added next.
    await vi.waitFor(
      async () =>
        expect(await standing(again.downloads)).toEqual([
          [d, "transferring"],
          [c, "queued"],
          [b, "paused"],
          [a, "complete"],
        ]),
      { timeout: LONG },
    );
    // Pause all stops the transfer and holds the rest; Resume all starts again from the first.
    await vi.waitFor(async () =>
      expect((await again.find(d))?.status).toMatchObject({ received: 30_000 }),
    );
    await again.downloads.pauseAll();
    expect(await standing(again.downloads)).toEqual([
      [d, "paused"],
      [c, "paused"],
      [b, "paused"],
      [a, "complete"],
    ]);
    await vi.waitFor(() => expect(provider.activeStreams()).toBe(0), { timeout: 1000 });
    provider.stallMovieFile(titles[3]!.id, Number.MAX_SAFE_INTEGER, 0);
    await again.downloads.resumeAll();
    await vi.waitFor(
      async () =>
        expect(await standing(again.downloads)).toEqual([
          [b, "complete"],
          [c, "complete"],
          [d, "complete"],
          [a, "complete"],
        ]),
      { timeout: LONG },
    );
    expect(provider.mostFilesAtOnce()).toBe(1);
  }, 90_000);

  it("starts a paused download again, and says so, when the provider's file changed meanwhile", async () => {
    const { provider, dataDir, subscriptionId, downloads, find } = await connected();
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    provider.stallMovieFile(film.id, 200_000, 60_000);
    const queued = await downloads.add(film.ref);
    await vi.waitFor(
      async () => expect((await find(queued.id))?.status).toMatchObject({ received: 200_000 }),
      { timeout: LONG },
    );
    await written(dataDir, queued.id, 200_000);
    await downloads.pause(queued.id);
    const replacement = fixture("title-long-subs.mkv");
    provider.replaceMovieFile(film.id, replacement);
    // It stops for a while at its first bytes, until the clock is moved on past that.
    useMovedClock();
    provider.stallMovieFile(film.id, 30_000, 20_000);
    const sent = provider.fileBytes();
    await downloads.resume(queued.id);
    await vi.waitFor(
      async () =>
        expect((await find(queued.id))?.status).toMatchObject({
          kind: "transferring",
          received: 30_000,
          restarted: true,
        }),
      { timeout: LONG },
    );
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.waitFor(async () => expect((await find(queued.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    // The new file whole, never the old bytes with the new ones after them.
    expect(digest(await copyOf(dataDir, queued.id))).toBe(digest(replacement));
    expect(provider.fileBytes() - sent).toBe(replacement.length);
  }, 60_000);

  it("changes nothing when a pause or a move can't be written down at all, the transfer going on, and holds once asked again", async () => {
    const { provider, dataDir, subscriptionId, downloads, find } = await connected();

    const [first, second, third] = [
      "TEST | Two sound tracks and subtitles (MULTI)",
      "TEST | Index at the end",
      "TEST | Old AVI",
    ].map((name) => movie(provider, subscriptionId, name));

    provider.stallMovieFile(first!.id, 200_000, 60_000);
    provider.stallMovieFile(third!.id, 30_000, 60_000);
    const a = (await downloads.add(first!.ref)).id;
    const b = (await downloads.add(second!.ref)).id;
    const c = (await downloads.add(third!.ref)).id;
    await vi.waitFor(
      async () => expect((await find(a))?.status).toMatchObject({ received: 200_000 }),
      { timeout: LONG },
    );
    const asked = provider.fileRequests();
    // Another copy of the app holds the database's write lock past the wait the app gives it.
    const lock = new DatabaseSync(join(dataDir, "mrstreamer.db"));
    lock.exec("begin exclusive");

    try {
      const unwritten = { error: { kind: "unexpected" } };
      await expect(downloads.pause(a)).rejects.toMatchObject(unwritten);
      await expect(downloads.move(c, -1)).rejects.toMatchObject(unwritten);
      await expect(downloads.pauseAll()).rejects.toMatchObject(unwritten);
    } finally {
      lock.exec("rollback");
      lock.close();
    }

    // The transfer went on and nothing moved.
    expect(await standing(downloads)).toEqual([
      [a, "transferring"],
      [b, "queued"],
      [c, "queued"],
    ]);
    expect(provider.activeStreams()).toBe(1);
    expect(provider.fileRequests()).toBe(asked);
    // Asked again, each is kept.
    await downloads.move(c, -1);
    await downloads.pause(a);
    await vi.waitFor(
      async () =>
        expect(await standing(downloads)).toEqual([
          [c, "transferring"],
          [a, "paused"],
          [b, "queued"],
        ]),
      { timeout: LONG },
    );
  }, 60_000);

  it("stops a transfer whose stopping point can't be written down, says it failed, and Retry goes on from its partial file", async () => {
    const { provider, dataDir, downloads, find, film, id } = await pausedUnkept();
    // Unlike a pause that couldn't be written at all, the transfer stopped: nothing goes on.
    await vi.waitFor(() => expect(provider.activeStreams()).toBe(0), { timeout: 1000 });
    expect((await find(id))?.status).toMatchObject({ kind: "failed", failure: { kind: "app" } });
    expect(await partial(dataDir, id)).toBe(200_000);
    const sent = provider.fileBytes();
    provider.stallMovieFile(film.id, Number.MAX_SAFE_INTEGER, 0);
    await downloads.retry(id);
    await vi.waitFor(async () => expect((await find(id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    expect(digest(await copyOf(dataDir, id))).toBe(digest(film.bytes));
    expect(provider.fileBytes() - sent).toBe(film.bytes.length - 200_000);
    expect(provider.mostFilesAtOnce()).toBe(1);
  }, 60_000);

  it.each([
    {
      name: "Failed advice",
      cause: new Failed({
        error: {
          kind: "keychain-refused",
          portal: "open",
        },
      }),
      error: {
        kind: "keychain-refused",
        portal: "open",
      } satisfies AppError,
    },
    {
      name: "ordinary Error",
      cause: new Error("Settlement could not be saved"),
      error: {
        kind: "unexpected",
        detail: "Settlement could not be saved",
      } satisfies AppError,
    },
    {
      name: "primitive cause",
      cause: "Settlement storage unavailable",
      error: { kind: "unexpected", detail: "Settlement storage unavailable" } satisfies AppError,
    },
  ])(
    "reports settlement $name and retries from the kept partial",
    async ({ cause, error }) => {
      const { provider, dataDir, downloads, find, film, id } = await pausedUnkept({ cause, error });
      await vi.waitFor(() => expect(provider.activeStreams()).toBe(0), { timeout: 1000 });
      expect((await find(id))?.status).toMatchObject({
        kind: "failed",
        failure: { kind: "app", error },
      });
      expect(await partial(dataDir, id)).toBe(200_000);
      const sent = provider.fileBytes();
      provider.stallMovieFile(film.id, Number.MAX_SAFE_INTEGER, 0);
      await downloads.retry(id);
      await vi.waitFor(async () => expect((await find(id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      expect(digest(await copyOf(dataDir, id))).toBe(digest(film.bytes));
      expect(provider.fileBytes() - sent).toBe(film.bytes.length - 200_000);
      expect(provider.mostFilesAtOnce()).toBe(1);
    },
    60_000,
  );

  it("keeps the pause of a transfer whose stopping point couldn't be written: the next start lists it paused", async () => {
    const { provider, dataDir, subscriptionId, find, quit, film, id } = await pausedUnkept();
    expect((await find(id))?.status.kind).toBe("failed");
    await quit();
    const again = await app(dataDir);
    // The queue of this start goes on with a later one.
    await finished(again, movie(provider, subscriptionId, "TEST | Index at the end"));
    expect((await again.find(id))?.status.kind).toBe("paused");
    expect(await partial(dataDir, id)).toBe(200_000);
    const sent = provider.fileBytes();
    provider.stallMovieFile(film.id, Number.MAX_SAFE_INTEGER, 0);
    await again.downloads.resume(id);
    await vi.waitFor(async () => expect((await again.find(id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    expect(digest(await copyOf(dataDir, id))).toBe(digest(film.bytes));
    expect(provider.fileBytes() - sent).toBe(film.bytes.length - 200_000);
  }, 60_000);

  it("keeps that pause for the next start when the copy's picture arrives after it", async () => {
    const late = Promise.withResolvers<void>();

    const { dataDir, downloads, find, quit, id } = await pausedUnkept(
      undefined,
      async (...asked) => {
        await late.promise;

        return pictures(...asked);
      },
    );

    late.resolve();
    await vi.waitFor(async () => expect(await downloads.artwork(id, "poster")).not.toBeNull());
    expect((await find(id))?.status.kind).toBe("failed");
    await quit();
    const again = await app(dataDir);
    expect((await again.find(id))?.status.kind).toBe("paused");
    expect(await again.downloads.artwork(id, "poster")).not.toBeNull();
  }, 60_000);

  it("keeps that pause for the next start when others are moved after it", async () => {
    const { provider, dataDir, subscriptionId, downloads, find, quit, id } = await pausedUnkept(
      undefined,
      undefined,
      "TEST | Old AVI",
    );

    const [going, next, last] = [
      "TEST | Long subtitles",
      "TEST | Missing file",
      "TEST | Index at the end",
    ].map((name) => movie(provider, subscriptionId, name));

    provider.stallMovieFile(going!.id, 10_000, 60_000);
    const transferring = (await downloads.add(going!.ref)).id;
    await downloads.add(next!.ref);
    const moved = (await downloads.add(last!.ref)).id;
    await vi.waitFor(
      async () => expect((await find(transferring))?.status).toMatchObject({ received: 10_000 }),
      { timeout: LONG },
    );
    // Gives every unfinished download its place anew, the one that couldn't be kept among them.
    await downloads.move(moved, -1);
    expect((await find(id))?.status.kind).toBe("failed");
    await quit();
    const again = await app(dataDir);
    expect((await again.find(id))?.status.kind).toBe("paused");
  }, 60_000);

  async function expectMovedOrderThroughRestart(options?: {
    readonly disk?: Disk;
    readonly beforeRelease?: () => void;
  }) {
    const { provider, dataDir, runtime, subscriptionId, downloads, find, quit } = await connected(
      {},
      options?.disk,
    );

    const [missing, held, first, second] = [
      "TEST | Missing file",
      "TEST | Long subtitles",
      "TEST | Two sound tracks and subtitles (MULTI)",
      "TEST | Old AVI",
    ].map((name) => movie(provider, subscriptionId, name));

    provider.stallMovieFile(held!.id, 10_000, 60_000);
    provider.stallMovieFile(first!.id, 200_000, 60_000);
    provider.stallMovieFile(second!.id, 30_000, 60_000);
    // Ahead of the two: one that failed, and one the viewer paused.
    const f = (await downloads.add(missing!.ref)).id;
    await vi.waitFor(async () => expect((await find(f))?.status.kind).toBe("failed"), {
      timeout: LONG,
    });
    const p = (await downloads.add(held!.ref)).id;
    await vi.waitFor(
      async () => expect((await find(p))?.status).toMatchObject({ received: 10_000 }),
      {
        timeout: LONG,
      },
    );
    await downloads.pause(p);
    // A playback open holds the admission: the queue asks for the first one's connection and waits.
    const letGo = await holdAdmission(runtime);
    const a = (await downloads.add(first!.ref)).id;
    const b = (await downloads.add(second!.ref)).id;
    await downloads.move(b, -1);
    expect(await standing(downloads)).toEqual([
      [p, "paused"],
      [b, "queued"],
      [a, "queued"],
      [f, "failed"],
    ]);
    const sent = provider.fileBytes();
    options?.beforeRelease?.();
    await letGo();
    // The one moved first is the one asked for: the first bytes the provider sends are its own.
    await vi.waitFor(
      async () =>
        expect((await find(b))?.status).toMatchObject({ kind: "transferring", received: 30_000 }),
      { timeout: LONG },
    );
    expect(provider.fileBytes() - sent).toBe(30_000);
    expect(await standing(downloads)).toEqual([
      [b, "transferring"],
      [p, "paused"],
      [a, "queued"],
      [f, "failed"],
    ]);
    // The order was kept: the next start finishes it first, then takes the other.
    await written(dataDir, b, 30_000);
    await quit();
    const again = await app(dataDir);
    await vi.waitFor(
      async () =>
        expect(await standing(again.downloads)).toEqual([
          [a, "transferring"],
          [p, "paused"],
          [f, "failed"],
          [b, "complete"],
        ]),
      { timeout: LONG },
    );
    await vi.waitFor(async () =>
      expect((await again.find(a))?.status).toMatchObject({ received: 200_000 }),
    );
    expect(digest(await copyOf(dataDir, b))).toBe(digest(second!.bytes));
    expect(provider.fileBytes() - sent).toBe(second!.bytes.length + 200_000);
    expect(provider.mostFilesAtOnce()).toBe(1);
  }

  it("starts the first download allowed once a held admission lets go, as moved meanwhile, and keeps that order", async () => {
    await expectMovedOrderThroughRestart();
  }, 60_000);

  it("resumes a moved download in order when quitting immediately after partial media is visible on disk", async () => {
    let holding = false;

    const disk: Disk = {
      ...fileDisk,
      write: (path, start) => {
        const sink = fileDisk.write(path, start);

        if (!holding) return sink;
        holding = false;
        const write = sink.write.bind(sink);
        const pending: Array<(error?: Error | null) => void> = [];

        sink.once("close", () => {
          const error = sink.destroyed
            ? Object.assign(new Error("Cannot call write after a stream was destroyed"), {
                code: "ERR_STREAM_DESTROYED",
              })
            : null;

          for (const done of pending.splice(0)) done(error);
        });

        sink.write = ((chunk: Uint8Array, callback?: (error?: Error | null) => void) =>
          write(chunk, (error?: Error | null) => {
            if (error || !callback) callback?.(error);
            else pending.push(callback);
          })) as typeof sink.write;

        return sink;
      },
    };

    await expectMovedOrderThroughRestart({ disk, beforeRelease: () => void (holding = true) });
  }, 60_000);

  it("gives back the connection lent for one subscription when another's download was moved first meanwhile", async () => {
    const {
      provider,
      runtime,
      subscriptionId,
      downloads,
      subscriptions,
      onDemand,
      playback,
      find,
    } = await connected();

    const other = await fakeProvider({ maxConnections: 1, slotReleaseMs: 0 });
    const elsewhere = await subscriptions.add(demoLogin(other));
    await onDemand.refresh(elsewhere.id);
    const here = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    const there = movie(other, elsewhere.id, "TEST | Old AVI");
    const shown = movie(provider, subscriptionId, "TEST | Index at the end");
    provider.stallMovieFile(here.id, 200_000, 60_000);
    other.stallMovieFile(there.id, 30_000, 60_000);
    const letGo = await holdAdmission(runtime);
    const a = (await downloads.add(here.ref)).id;
    const b = (await downloads.add(there.ref)).id;
    await downloads.move(b, -1);
    const asked = provider.fileRequests();
    await letGo();
    await vi.waitFor(
      async () =>
        expect((await find(b))?.status).toMatchObject({ kind: "transferring", received: 30_000 }),
      { timeout: LONG },
    );
    // The first subscription's lease went back unused: nothing was asked of it.
    expect(provider.fileRequests()).toBe(asked);
    expect((await find(a))?.status.kind).toBe("queued");
    // Its playback opens at once and leaves the other subscription's transfer alone.
    const file = await onDemand.file(shown.ref);
    const playing = await playback.openTitle(shown.ref, file.url, DECODERS, file);
    expect(await read(playing.url, 0)).toBeGreaterThan(0);
    expect((await find(a))?.status.kind).toBe("waiting");
    expect((await find(b))?.status).toMatchObject({ kind: "transferring", received: 30_000 });
    await playback.close(playing.sessionId);
    // Its connection is free to lend: once the other one goes, its download takes it.
    await downloads.remove(b);
    await vi.waitFor(
      async () =>
        expect((await find(a))?.status).toMatchObject({ kind: "transferring", received: 200_000 }),
      { timeout: LONG },
    );
    expect(provider.mostFilesAtOnce()).toBe(1);
    expect(other.mostFilesAtOnce()).toBe(1);
  }, 60_000);

  it("goes back to the queue's order when playback stops while another subscription's download waits for admission", async () => {
    const {
      provider,
      runtime,
      subscriptionId,
      downloads,
      subscriptions,
      onDemand,
      playback,
      find,
    } = await connected();

    const other = await fakeProvider({ maxConnections: 1, slotReleaseMs: 0 });
    const elsewhere = await subscriptions.add(demoLogin(other));
    await onDemand.refresh(elsewhere.id);
    const here = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    const there = movie(other, elsewhere.id, "TEST | Old AVI");
    const shown = movie(provider, subscriptionId, "TEST | Index at the end");
    provider.stallMovieFile(here.id, 200_000, 60_000);
    other.stallMovieFile(there.id, 30_000, 60_000);
    // The first in the queue waits for its subscription's playback.
    const file = await onDemand.file(shown.ref);
    const playing = await playback.openTitle(shown.ref, file.url, DECODERS, file);
    const a = (await downloads.add(here.ref)).id;
    expect((await find(a))?.status.kind).toBe("waiting");
    // The other subscription's download asks for its connection while admission is held...
    const letGo = await holdAdmission(runtime);
    const b = (await downloads.add(there.ref)).id;
    // ...and the playback stops before admission lets go: the first in the queue goes.
    await playback.close(playing.sessionId);
    await letGo();
    await vi.waitFor(
      async () =>
        expect((await find(a))?.status).toMatchObject({ kind: "transferring", received: 200_000 }),
      { timeout: LONG },
    );
    expect((await find(b))?.status.kind).toBe("queued");
    expect(other.fileRequests()).toBe(0);
    expect(provider.mostFilesAtOnce()).toBe(1);
  }, 60_000);

  it("leaves nothing of a download removed as it pauses, and pauses no copy or one that just finished", async () => {
    // The first partial file holds its flush until the test lets it go, and says when it closes.
    const flushing = Promise.withResolvers<void>();
    const flushed = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let holding = true;

    const disk: Disk = {
      ...fileDisk,
      write: (path, start) => {
        const sink = fileDisk.write(path, start);

        if (!holding) return sink;
        holding = false;

        return new Writable({
          write: (chunk, encoding, done) => void sink.write(chunk, encoding, done),
          final: (done) => {
            flushing.resolve();
            void flushed.promise.then(() => {
              if (!sink.destroyed) sink.end(() => done());
            });
          },
          destroy: (error, done) => {
            sink.destroy();
            closed.resolve();
            done(error);
          },
        });
      },
    };

    const { provider, dataDir, subscriptionId, downloads, find, quit } = await connected({}, disk);
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const held = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    // Paused as its every byte is in and only the flush is left: no copy is made of it.
    const last = (await downloads.add(film.ref)).id;
    await flushing.promise;
    const pausing = downloads.pause(last);
    await closed.promise;
    flushed.resolve();
    await pausing;
    expect((await find(last))?.status).toMatchObject({ kind: "paused" });
    expect(await readdir(join(dataDir, "downloads", last))).not.toContain("media.mp4");
    await downloads.resume(last);
    await vi.waitFor(async () => expect((await find(last))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    expect(digest(await copyOf(dataDir, last))).toBe(digest(film.bytes));
    // A copy has nothing to pause, resume or move.
    await downloads.pause(last);
    await downloads.move(last, -1);
    expect((await find(last))?.status.kind).toBe("complete");

    // Paused and cancelled at once: gone, its files too, whichever came first.
    provider.stallMovieFile(held.id, 200_000, 60_000);
    const going = (await downloads.add(held.ref)).id;
    await vi.waitFor(
      async () => expect((await find(going))?.status).toMatchObject({ received: 200_000 }),
      { timeout: LONG },
    );

    const [paused, removed] = await Promise.allSettled([
      downloads.pause(going),
      downloads.remove(going),
    ]);

    expect(removed.status).toBe("fulfilled");

    if (paused.status === "rejected")
      expect(paused.reason).toMatchObject({ error: { kind: "unexpected" } });
    await vi.waitFor(() => expect(provider.activeStreams()).toBe(0), { timeout: 1000 });
    expect(await standing(downloads)).toEqual([[last, "complete"]]);
    expect(await readdir(join(dataDir, "downloads"))).toEqual([last]);
    await quit();
    const again = await app(dataDir);
    expect(await standing(again.downloads)).toEqual([[last, "complete"]]);
  }, 60_000);
});
