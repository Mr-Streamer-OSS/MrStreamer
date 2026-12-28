import type { Viewing } from "@mrstreamer/contracts/viewing";
import { Failed } from "@mrstreamer/core/failure";
import { memoryViewingStore, type ViewingSnapshot } from "@mrstreamer/core/viewing/memory-store";
import {
  LegacyViewing,
  ViewingAccount,
  ViewingChannels,
  ViewingRecord,
  ViewingSeries,
  ViewingStore,
  type FavouriteGroup,
  type SeriesSeasons,
} from "@mrstreamer/core/viewing/service";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import { defined } from "../src/defined.ts";

// The record service over the in-memory store, as iOS runs it: one subscription, its snapshot
// kept by whoever saves it. Each `app` is one launch over the snapshot the last one saved. With a
// `favourite` port, as iOS gives one, favourites go by its groups of stream ids, listed or not.

const SUB = "xtream-a";

const seasons: SeriesSeasons = [
  {
    number: 1,
    episodes: [1, 2, 3].map((number) => ({ id: `e${number}`, season: 1, number })),
  },
];

function app(
  snapshot: ViewingSnapshot | null,
  save: (next: ViewingSnapshot) => void,
  favourite?: (streamId: string) => FavouriteGroup | undefined,
  identities?: ViewingSeries["Service"]["identities"],
) {
  const layer = ViewingRecord.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ViewingStore, memoryViewingStore({ snapshot, save })),
        Layer.succeed(ViewingAccount, {
          owners: Effect.succeed([{ subscriptionId: SUB, key: SUB, original: false }]),
        }),
        Layer.succeed(ViewingChannels, {
          lookup: () => Effect.succeed(() => undefined),
          ...defined({ favourite: favourite ? () => Effect.succeed(favourite) : undefined }),
        }),
        Layer.succeed(ViewingSeries, {
          ...defined({ identities }),
          identity: (series) =>
            Effect.succeed({
              key: `id:${series.id}`,
              keys: [`id:${series.id}`],
              versions: [series.id],
            }),
          seasons: () => Effect.succeed(seasons),
        }),
        Layer.succeed(LegacyViewing, { take: Effect.succeed(null), drop: Effect.void }),
      ),
    ),
  );

  const run = <A>(use: (record: ViewingRecord["Service"]) => Effect.Effect<A, Failed>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* use(yield* ViewingRecord);
      }).pipe(Effect.provide(layer)),
    );

  return { run };
}

const episode = (number: number) => ({
  kind: "episode" as const,
  subscriptionId: SUB,
  id: `e${number}`,
  seriesId: "s1",
  season: 1,
  episode: number,
});

const series = { subscriptionId: SUB, id: "s1" };

describe("the viewing record over the in-memory store", () => {
  it("keeps progress, marks and Continue watching across launches", async () => {
    let saved: ViewingSnapshot | null = null;
    const first = app(null, (next) => (saved = next));
    await first.run((record) =>
      record.recordProgress("p1", { kind: "movie", subscriptionId: SUB, id: "m1" }, 600, 5400, 1),
    );
    await first.run((record) => record.recordProgress("p2", episode(1), 2500, 2600, 2));
    const mark = await first.run((record) => record.markEpisode("m1", episode(2), true));
    expect(mark).toMatchObject({ season: 1, episode: 2, watched: true });

    const relaunched = app(saved, (next) => (saved = next));
    const viewing: Viewing = await relaunched.run((record) => record.state);
    expect(viewing.continueWatching.map(({ title }) => title.id)).toEqual(["e1", "m1"]);
    expect(viewing.marked[0]?.next).toMatchObject({ season: 1, episode: 3 });
    const standing = await relaunched.run((record) => record.episodes(series));
    expect(standing.marks.map(({ episode }) => episode)).toEqual([2]);
    expect(standing.undoable).toBe(mark?.revision);

    await relaunched.run((record) => record.undoMark("u1", series, mark?.revision ?? 0));
    const undone = await app(saved, () => {}).run((record) => record.episodes(series));
    expect(undone.marks).toEqual([]);
  });

  it("changes nothing for a command sent again, or one whose save fails", async () => {
    let saved: ViewingSnapshot | null = null;
    let failing = false;

    const running = app(null, (next) => {
      if (failing) throw new Error("disk full");
      saved = next;
    });

    const movie = { kind: "movie" as const, subscriptionId: SUB, id: "m1" };
    await running.run((record) => record.recordProgress("p1", movie, 600, 5400, 1));
    await running.run((record) => record.recordProgress("p1", movie, 900, 5400, 1));
    failing = true;
    await expect(
      running.run((record) => record.recordProgress("p2", movie, 1200, 5400, 1)),
    ).rejects.toBeDefined();
    failing = false;
    const viewing = await running.run((record) => record.state);
    expect(viewing.continueWatching.map(({ position }) => position)).toEqual([600]);
    expect(saved).not.toBeNull();
  });

  it("reads every movie played and every mark that stands at once, and no episode", async () => {
    let saved: ViewingSnapshot | null = null;
    const film = (id: string) => ({ kind: "movie" as const, subscriptionId: SUB, id });
    const first = app(null, (next) => (saved = next));
    expect(await first.run((record) => record.movies)).toEqual({
      progress: [],
      marks: [],
      unreadable: [],
    });

    await first.run((record) => record.recordProgress("p1", film("m1"), 60, 5400, 1));
    await first.run((record) => record.recordProgress("p2", film("m2"), 5399, 5400, 2));
    await first.run((record) => record.recordProgress("p3", episode(1), 600, 2600, 3));

    for (const id of ["m1", "m2", "m3"])
      await first.run((record) =>
        record.markTitles(`mark-${id}`, { kind: "film", versions: [film(id)] }, id !== "m2"),
      );

    // A play begun after its mark: the mark stands no more.
    await first.run((record) =>
      record.recordProgress("p4", film("m1"), 700, 5400, Date.now() + 60000),
    );

    const { progress, marks, unreadable } = await app(saved, () => {}).run(
      (record) => record.movies,
    );

    expect(
      Object.fromEntries(progress.map((each) => [each.title.id, [each.position, each.finished]])),
    ).toEqual({ m1: [700, false], m2: [5399, true] });
    expect(marks.map(({ movie, watched }) => [movie, watched])).toEqual([
      [{ subscriptionId: SUB, id: "m2" }, false],
      [{ subscriptionId: SUB, id: "m3" }, true],
    ]);
    expect(unreadable).toEqual([]);
  });

  it("keeps film and season marks, their Undo and the history across launches", async () => {
    let saved: ViewingSnapshot | null = null;
    const first = app(null, (next) => (saved = next));
    const film = { kind: "movie" as const, subscriptionId: SUB, id: "m1" };
    await first.run((record) => record.recordProgress("p1", film, 600, 5400, 1));

    const filmMarked = await first.run((record) =>
      record.markTitles("f1", { kind: "film", versions: [film] }, true),
    );

    const seasonMarked = await first.run((record) =>
      record.markTitles("s1", { kind: "season", series, season: 1 }, true),
    );

    expect([filmMarked.changed, seasonMarked.changed]).toEqual([1, 3]);

    const relaunched = app(saved, (next) => (saved = next));
    expect(
      await relaunched.run((record) =>
        record.markTitles("f1", { kind: "film", versions: [film] }, true),
      ),
    ).toEqual(filmMarked);
    expect(
      await relaunched.run((record) =>
        record.markTitles("s1", { kind: "season", series, season: 1 }, true),
      ),
    ).toEqual(seasonMarked);
    const viewing = await relaunched.run((record) => record.state);
    expect(viewing.continueWatching).toEqual([]);
    expect(viewing.marked[0]?.next).toBeNull();

    // Both marked within a moment of each other: which came first isn't what this is about.
    const history = await relaunched.run((record) => record.history);
    expect(history.map((entry) => entry.kind).toSorted()).toEqual(["movie", "series"]);
    expect(history.find((entry) => entry.kind === "movie")?.mark).toMatchObject({ watched: true });

    await relaunched.run((record) =>
      record.undoMarks("u1", [...filmMarked.made, ...seasonMarked.made]),
    );

    const undone = app(saved, () => {});
    expect((await undone.run((record) => record.episodes(series))).marks).toEqual([]);
    expect(
      (await undone.run((record) => record.state)).continueWatching.map(({ title }) => title.id),
    ).toEqual(["m1"]);
  });

  it("keeps only mark receipts, bounds command ids, and deduplicates other commands after reload", async () => {
    const kept: { snapshot: ViewingSnapshot | null } = { snapshot: null };
    const running = app(null, (next) => (kept.snapshot = next));
    const movie = { kind: "movie" as const, subscriptionId: SUB, id: "m1" };

    const marked = await running.run((record) =>
      record.markTitles("mark", { kind: "film", versions: [movie] }, true),
    );

    await running.run((record) =>
      record.recordProgress("checkpoint", movie, 600, 5400, Date.now() + 1000),
    );
    expect(
      Object.values(kept.snapshot?.receiptEvents ?? {})
        .flat()
        .map(({ event }) => event.type),
    ).toEqual(["movie-marked"]);
    const relaunched = app(kept.snapshot, (next) => (kept.snapshot = next));
    await relaunched.run((record) =>
      record.recordProgress("checkpoint", movie, 900, 5400, Date.now() + 2000),
    );
    expect(
      (await relaunched.run((record) => record.progress({ movies: [movie] })))[0]?.position,
    ).toBe(600);
    expect(
      await relaunched.run((record) =>
        record.markTitles("mark", { kind: "film", versions: [movie] }, true),
      ),
    ).toEqual(marked);
    await relaunched.run((record) =>
      Effect.forEach(
        Array.from({ length: 501 }, (_, index) => index),
        (index) => record.recordProgress(`p${index}`, movie, 1200, 5400, Date.now() + 3000),
      ),
    );
    expect(kept.snapshot?.receipts).toHaveLength(500);
    expect(Object.values(kept.snapshot?.receiptEvents ?? {}).flat()).toEqual([]);
  });

  it("reads History through batched current identities and propagates a failed catalogue read", async () => {
    const kept: { snapshot: ViewingSnapshot | null } = { snapshot: null };
    const first = app(null, (next) => (kept.snapshot = next));

    const marked = await first.run((record) =>
      record.markTitles("season", { kind: "season", series, season: 1 }, true),
    );

    await first.run((record) =>
      record.recordProgress(
        "other-series",
        { ...episode(1), id: "other-e1", seriesId: "s2" },
        600,
        2700,
        1,
      ),
    );
    let failed = false;

    const running = app(
      kept.snapshot,
      () => {},
      undefined,
      (wanted) => {
        expect(wanted).toEqual(expect.arrayContaining([series, { subscriptionId: SUB, id: "s2" }]));

        return failed
          ? Effect.fail(
              new Failed({ error: { kind: "unexpected", detail: "catalogue unavailable" } }),
            )
          : Effect.succeed(
              wanted.map((each) => ({
                key: `id:${each.id}`,
                keys: [`id:${each.id}`],
                versions: [each.id],
              })),
            );
      },
    );

    expect(
      (await running.run((record) => record.history)).find(
        (each) => each.kind === "series" && each.series.id === "s1",
      ),
    ).toMatchObject({ undoable: marked.made[0]?.revision });
    failed = true;
    await expect(running.run((record) => record.history)).rejects.toBeDefined();
  });

  it("erases an account with everything it recorded", async () => {
    const kept: { snapshot: ViewingSnapshot | null } = { snapshot: null };
    const running = app(null, (next) => (kept.snapshot = next));
    await running.run((record) => record.markEpisode("m1", episode(1), true));
    await running.run((record) => record.erase(SUB));
    expect(kept.snapshot?.accounts).toEqual({});
    expect(Object.values(kept.snapshot?.receiptEvents ?? {}).flat()).toEqual([]);
  });

  it("stars, shows, moves and unstars a favourite by the port's group, none of it listed", async () => {
    const kept: { snapshot: ViewingSnapshot | null } = { snapshot: null };
    // Streams 7, 3 and 5 are one favourite, shown by 3; 9 is one of its own.
    const group: FavouriteGroup = { id: "3", streamIds: ["3", "5", "7"] };

    const running = app(
      null,
      (next) => (kept.snapshot = next),
      (id) => (group.streamIds.includes(id) ? group : undefined),
    );

    const own = (id: string) => ({ subscriptionId: SUB, id });
    await running.run((record) => record.setFavourite("f1", own("7"), true));
    const starred = await running.run((record) => record.setFavourite("f2", own("9"), true));
    expect(starred.favourites).toEqual([own("3"), own("9")]);
    expect(kept.snapshot?.accounts[SUB]?.state.favourites).toEqual(["3", "5", "7", "9"]);

    const moved = await running.run((record) =>
      record.reorderFavourites("o1", { original: starred.favourites, order: [own("9"), own("3")] }),
    );

    expect(moved.favourites).toEqual([own("9"), own("3")]);
    expect(kept.snapshot?.accounts[SUB]?.state.favourites).toEqual(["9", "3", "5", "7"]);

    // Unstarred by any of its streams, every one of them goes.
    const unstarred = await running.run((record) => record.setFavourite("f3", own("5"), false));
    expect(unstarred.favourites).toEqual([own("9")]);
    expect(kept.snapshot?.accounts[SUB]?.state.favourites).toEqual(["9"]);
  });

  it("goes by each stream alone without the port, as before it, when nothing is listed", async () => {
    const kept: { snapshot: ViewingSnapshot | null } = { snapshot: null };
    const running = app(null, (next) => (kept.snapshot = next));
    const own = (id: string) => ({ subscriptionId: SUB, id });
    await running.run((record) => record.setFavourite("f1", own("7"), true));
    await running.run((record) => record.setFavourite("f2", own("5"), true));
    const unstarred = await running.run((record) => record.setFavourite("f3", own("5"), false));
    expect(unstarred.favourites).toEqual([own("7")]);
    expect(kept.snapshot?.accounts[SUB]?.state.favourites).toEqual(["7"]);
  });
});
