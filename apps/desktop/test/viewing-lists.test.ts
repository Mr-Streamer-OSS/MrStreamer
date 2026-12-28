// The viewing record's lists on real SQLite, whatever was written before them. A running store
// keeps what an account's titles and marks add up to between writes, so its answers are compared
// with those of a store opened afresh on a copy of its file, which keeps nothing.
import { randomUUID } from "node:crypto";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TitleRef } from "@mrstreamer/contracts/ondemand";
import {
  LegacyViewing,
  ViewingAccount,
  ViewingChannels,
  ViewingRecord,
  ViewingSeries,
  ViewingStore,
} from "@mrstreamer/core/viewing/service";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Database, databaseLayer } from "../src/main/platform/database.ts";
import { viewingStoreLayer } from "../src/main/platform/viewing-store.ts";
import { watchlistStoreLayer } from "../src/main/platform/watchlist-store.ts";
import { promised, runtimeFor, tempDir } from "./support.ts";

const ACCOUNTS = ["a", "b"] as const;

/**
 * Two saved subscriptions. Every series lists one season of four episodes, under its own id, or
 * under a TMDB id once `lists` have one for it.
 */
const ports = (lists: { tmdb: boolean }) =>
  Layer.mergeAll(
    Layer.succeed(ViewingAccount, {
      owners: Effect.succeed(
        ACCOUNTS.map((key, at) => ({ subscriptionId: key, key, original: at === 0 })),
      ),
    }),
    Layer.succeed(ViewingChannels, { lookup: () => Effect.succeed(() => undefined) }),
    Layer.succeed(LegacyViewing, { take: Effect.succeed(null), drop: Effect.void }),
    Layer.succeed(ViewingSeries, {
      identity: ({ id }) =>
        Effect.sync(() => {
          const keys = lists.tmdb ? [`tmdb:${id}`, `id:${id}`] : [`id:${id}`];

          return { key: keys[0] ?? "", keys, versions: [id] };
        }),
      seasons: ({ id }) =>
        Effect.succeed([
          {
            number: 1,
            episodes: [1, 2, 3, 4].map((number) => ({ id: `${id}-${number}`, season: 1, number })),
          },
        ]),
    }),
  );

/** The record in `dataDir`, with the connection it writes on. */
async function open(dataDir: string, lists = { tmdb: false }) {
  const runtime = runtimeFor(
    ViewingRecord.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(viewingStoreLayer, watchlistStoreLayer).pipe(
          Layer.provideMerge(databaseLayer(dataDir)),
        ),
      ),
      Layer.provide(ports(lists)),
    ),
  );

  const opened = await runtime.runPromise(Database);

  if ("failure" in opened) throw new Error(opened.failure);

  return {
    db: opened.db,
    viewing: await promised(runtime, ViewingRecord),
    store: await promised(runtime, ViewingStore),
    close: () => runtime.dispose(),
  };
}

/** What a store opened afresh reads from the file in `dataDir`, which it leaves alone. */
async function afresh(dataDir: string) {
  const copy = await tempDir();

  for (const file of ["mrstreamer.db", "mrstreamer.db-wal"]) {
    await copyFile(join(dataDir, file), join(copy, file));
  }

  const { viewing, close } = await open(copy);

  try {
    return await viewing.state();
  } finally {
    await close();
  }
}

/** Runs `use` on the file through a connection of its own, as another copy of the app would. */
function elsewhere(dataDir: string, use: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

  try {
    use(db);
  } finally {
    db.close();
  }
}

/** Stops the clock, which moves only when the function answered is called. */
function clock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());

  return () => vi.setSystemTime(Date.now() + 60_000);
}

const movie = (subscriptionId: string, id: string): TitleRef => ({
  kind: "movie",
  subscriptionId,
  id,
});

/** The `number`th episode of a series, as its details list it. */
const episodeOf = (subscriptionId: string, seriesId: string, number: number) =>
  ({
    kind: "episode",
    subscriptionId,
    id: `${seriesId}-${number}`,
    seriesId,
    season: 1,
    episode: number,
  }) as const;

describe("the lists between writes", () => {
  it.each([1, 2, 3])(
    "answers as a store opened afresh after every kind of write, refused and failed ones among them (order %i)",
    async (order) => {
      const moveOn = clock();
      const dataDir = await tempDir();
      const { db, viewing } = await open(dataDir);
      let seed = order;

      const pick = <A>(from: readonly [A, ...A[]]): A => {
        seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;

        return from[Math.floor((seed / 2 ** 32) * from.length)] ?? from[0];
      };

      const own = (ids: readonly [string, ...string[]]) => ({
        subscriptionId: pick(ACCOUNTS),
        id: pick(ids),
      });

      const film = () => own(["m1", "m2", "m3", "m4"]);
      const series = () => own(["s1", "s2", "s3"]);

      const episode = () => {
        const { subscriptionId, id } = series();

        return episodeOf(subscriptionId, id, pick([1, 2, 3, 4]));
      };

      const play = (title: TitleRef) =>
        viewing.recordProgress(
          randomUUID(),
          title,
          pick([60, 900, 2690]),
          2700,
          Date.now() - pick([0, 90_000, 600_000]),
        );

      const playFilm = () => play({ kind: "movie", ...film() });
      const playEpisode = () => play(episode());

      const markFilm = () =>
        viewing.markTitles(
          randomUUID(),
          { kind: "film", versions: [film(), film()] },
          pick([true, false]),
        );

      const markSeriesAndUndo = async () => {
        const scope = { kind: "series", series: series() } as const;
        const { made } = await viewing.markTitles(randomUUID(), scope, true);
        await viewing.state();
        await viewing.undoMarks(randomUUID(), pick([made, []]));
      };

      const write = () =>
        pick([
          () => viewing.recordWatch(randomUUID(), own(["c1", "c2", "c3"])),
          () => viewing.setFavourite(randomUUID(), own(["c1", "c2", "c3"]), pick([true, false])),
          playFilm,
          playEpisode,
          () => viewing.removeFromContinue(randomUUID(), { movies: [film()], series: [series()] }),
          () => viewing.finishSeries(randomUUID(), [series()], Date.now()),
          () => viewing.markEpisode(randomUUID(), episode(), pick([true, false])),
          markFilm,
          markSeriesAndUndo,
          () => viewing.erase(pick(ACCOUNTS)),
        ])();

      const seen = { failed: 0, elsewhere: 0 };

      for (let step = 0; step < 30; step++) {
        moveOn();
        const how = pick(["here", "here", "here", "here", "failing", "elsewhere"]);
        const before = await viewing.state();

        if (how === "failing") {
          // The disk gives out once the titles and marks are written, and nothing of them is kept.
          db.exec(
            "create temp trigger full before insert on main.state begin select raise(abort, 'disk full'); end",
          );

          const saved = await pick([playFilm, playEpisode, markFilm])().then(
            () => true,
            () => false,
          );

          db.exec("drop trigger full");

          if (!saved) {
            seen.failed++;
            expect(await viewing.state()).toEqual(before);
          }
        } else if (how === "elsewhere") {
          const { subscriptionId, id } = film();
          seen.elsewhere++;
          elsewhere(dataDir, (other) =>
            other
              .prepare(
                "insert or replace into titles (account, key, title, position, duration, finished, at, hidden) values (?, ?, ?, 800, 6000, 0, ?, 0)",
              )
              .run(
                subscriptionId,
                `movie:${id}`,
                JSON.stringify({ kind: "movie", id }),
                Date.now(),
              ),
          );
        } else {
          await write();
        }

        expect(await viewing.state(), `after step ${step}`).toEqual(await afresh(dataDir));
      }

      expect(seen.failed).toBeGreaterThan(0);
      expect(seen.elsewhere).toBeGreaterThan(0);
    },
    // Each step opens a database, which waits for a slow disk.
    20_000,
  );

  it("fails, saving nothing, while the titles can't be read, and lists them again after", async () => {
    const moveOn = clock();
    const dataDir = await tempDir();
    const { viewing } = await open(dataDir);
    await viewing.recordProgress(randomUUID(), movie("a", "m1"), 900, 6000, Date.now());
    moveOn();
    const before = await viewing.recordWatch(randomUUID(), { subscriptionId: "a", id: "c1" });
    expect(before.continueWatching).toHaveLength(1);
    elsewhere(dataDir, (db) => db.exec("alter table titles rename to elsewhere"));
    const unreadable = { error: { kind: "unexpected" } };

    await expect(viewing.state()).rejects.toMatchObject(unreadable);
    await expect(
      viewing.recordWatch(randomUUID(), { subscriptionId: "a", id: "c2" }),
    ).rejects.toMatchObject(unreadable);

    elsewhere(dataDir, (db) => db.exec("alter table elsewhere rename to titles"));
    expect(await viewing.state()).toEqual(before);
  });

  it("answers the same lists again, whatever was done to an answer before", async () => {
    const moveOn = clock();
    const { viewing, store } = await open(await tempDir());
    await viewing.recordProgress(randomUUID(), movie("a", "m1"), 900, 6000, Date.now());
    await viewing.markEpisode(randomUUID(), episodeOf("a", "s1", 1), true);
    moveOn();
    await viewing.recordProgress(randomUUID(), episodeOf("a", "s1", 2), 900, 2700, Date.now());
    const read = async () => ({ shown: await viewing.state(), stored: await store.read(["a"]) });
    const { shown, stored } = await read();
    const before = structuredClone({ shown, stored });
    expect(before.shown.marked[0]?.next?.resume).toMatchObject({ position: 900 });

    // Refused or not, a change to an answer stays with it.
    for (const answer of [shown, stored]) {
      for (const { next } of answer.marked) {
        if (next?.resume) Reflect.set(next.resume, "position", 1);

        if (next) Reflect.set(next, "episode", 4);
      }
    }

    for (const { progress } of [...stored.continueWatching, ...(stored.recentTitles ?? [])]) {
      Reflect.set(progress.title, "id", "changed");
      Reflect.set(progress, "position", 1);
    }

    for (const { mark } of stored.marked) Reflect.set(mark, "watched", false);

    expect(await read()).toEqual(before);
  });

  it("lists a title kept with more nested in it than calls can go deep", async () => {
    clock();
    const { viewing } = await open(await tempDir());
    const nested: unknown = JSON.parse("[".repeat(4_000) + "]".repeat(4_000));
    const title = Object.assign(movie("a", "m1"), { nested });
    await viewing.recordProgress(randomUUID(), title, 900, 6000, Date.now());

    const { continueWatching } = await viewing.recordWatch(randomUUID(), {
      subscriptionId: "a",
      id: "c1",
    });

    expect(continueWatching.map(({ title: { id } }) => id)).toEqual(["m1"]);
  });

  it("leaves out a title and a mark whose row is damaged, and lists the others", async () => {
    clock();
    const dataDir = await tempDir();
    const { viewing } = await open(dataDir);

    for (const id of ["m1", "m2"]) {
      await viewing.recordProgress(randomUUID(), movie("a", id), 900, 6000, Date.now());
    }

    for (const series of ["s1", "s2"]) {
      await viewing.markEpisode(randomUUID(), episodeOf("a", series, 1), true);
    }

    elsewhere(dataDir, (db) =>
      db.exec(`
        update titles set title = '{"kind":' where key = 'movie:m1';
        update marked_series set listing = '[' where series = 'id:s1';
      `),
    );

    const { continueWatching, marked } = await viewing.state();
    expect(continueWatching.map(({ title }) => title.id)).toEqual(["m2"]);
    expect(marked.map(({ kept }) => kept)).toEqual(["id:s2"]);
  });

  it("goes on by the marks from before and after the lists had a TMDB id for the series", async () => {
    const moveOn = clock();
    const lists = { tmdb: false };
    const { viewing } = await open(await tempDir(), lists);
    await viewing.markEpisode(randomUUID(), episodeOf("a", "s1", 3), true);
    lists.tmdb = true;
    moveOn();
    await viewing.markEpisode(randomUUID(), episodeOf("a", "s1", 2), true);

    // The third, marked under the series' own id, stays watched: on to the fourth.
    expect((await viewing.state()).marked[0]).toMatchObject({
      kept: "tmdb:s1",
      next: { season: 1, episode: 4 },
    });
  });
});

describe("the events table", () => {
  // Every build reads these rows again, so what each holds stays the same to the byte.
  it("keeps what each title and mark event says, without its type", async () => {
    const { db, viewing } = await open(await tempDir());
    const [film, first] = [movie("a", "m1"), episodeOf("a", "s1", 1)];
    const owned = { subscriptionId: "a", id: "s1" };
    await viewing.recordProgress(randomUUID(), film, 900, 2700, 5);
    await viewing.recordProgress(randomUUID(), first, 900, 2700, 6);
    await viewing.finishSeries(randomUUID(), [owned], Date.now());
    await viewing.removeFromContinue(randomUUID(), { movies: [{ subscriptionId: "a", id: "m1" }] });
    const versions = [{ subscriptionId: "a", id: "m2" }];
    const film2 = await viewing.markTitles(randomUUID(), { kind: "film", versions }, true);
    await viewing.undoMarks(randomUUID(), film2.made);
    await viewing.markEpisode(randomUUID(), first, true);
    const season = { kind: "season", series: owned, season: 1 } as const;
    const marked = await viewing.markTitles(randomUUID(), season, true);
    await viewing.undoMarks(randomUUID(), marked.made);
    await viewing.relist(randomUUID(), owned, [
      { number: 1, episodes: [{ id: "s1-1", season: 1, number: 1 }] },
    ]);

    const episode = (number: number) =>
      `{"kind":"episode","id":"s1-${number}","seriesId":"s1","season":1,"episode":${number}}`;

    const listed = '"versions":["s1"],"listing":[{"number":1,"episodes":[1,2,3,4]}]';
    expect(
      db
        .prepare("select type, payload from events order by sequence")
        .all()
        .map((row) => [row["type"], row["payload"]]),
    ).toEqual([
      [
        "title-progress",
        '{"title":{"kind":"movie","id":"m1"},"position":900,"duration":2700,"since":5}',
      ],
      ["title-progress", `{"title":${episode(1)},"position":900,"duration":2700,"since":6}`],
      ["series-finished", `{"title":${episode(1)}}`],
      ["title-removed", '{"title":{"kind":"movie","id":"m1"}}'],
      ["movie-marked", '{"title":{"kind":"movie","id":"m2"},"watched":true}'],
      ["movie-mark-undone", '{"title":{"kind":"movie","id":"m2"},"revision":5}'],
      ["episode-marked", `{"series":"id:s1","title":${episode(1)},"watched":true,${listed}}`],
      [
        "episodes-marked",
        `{"series":"id:s1","titles":[${[2, 3, 4].map(episode).join()}],"watched":true,${listed}}`,
      ],
      ["episode-mark-undone", `{"series":"id:s1","title":${episode(2)},"revision":8}`],
      [
        "series-listed",
        '{"series":"id:s1","versions":["s1"],"listing":[{"number":1,"episodes":[1]}]}',
      ],
    ]);
  });
});
