// The pictures kept with downloads, through the real main runtime, from hosts a test answers for.
import { defined } from "@mrstreamer/core/defined";
import { randomUUID } from "node:crypto";
import * as streams from "node:stream/promises";
import * as files from "node:fs/promises";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { basename, join, sep } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { PlaybackCoordination } from "../src/main/services/playback-coordination.ts";
import { startFakeTmdb, type FakeTmdb } from "./fake-tmdb.ts";
import { demoLogin, fakeProvider, tempDir, testConfig } from "./support.ts";
import type { WorkerRequest } from "../src/main/ondemand/protocol.ts";
import {
  LONG,
  actualFiles,
  actualStreams,
  app,
  connected,
  episode,
  hasTools,
  hurried,
  longSeason,
  movie,
  pictureHost,
  pictures,
  seriesDetailsHold,
  useMovedClock,
  written,
} from "./downloads-app.ts";

vi.mock("node:fs/promises", { spy: true });

vi.mock("node:stream/promises", { spy: true });

describe.skipIf(!hasTools)("downloads", () => {
  describe("pictures", () => {
    /**
     * Something of the subscription plays, so its downloads wait their turn, until the function
     * this gives is called.
     */
    async function played({ runtime }: Awaited<ReturnType<typeof app>>, subscriptionId: string) {
      const coordination = await runtime.runPromise(PlaybackCoordination);
      coordination.opened("live", subscriptionId);

      return () => coordination.closed("live");
    }

    describe("what queuing asks", () => {
      /** The app with its subscription playing, so nothing transfers, and its worker calls told. */
      async function waiting(tmdb?: FakeTmdb, named = true) {
        const host = pictureHost();

        // TMDB is asked about 40 titles a second: few of them, so their names are soon all known.
        const provider = await fakeProvider({
          maxConnections: 1,
          longSeries: true,
          ...defined({ titles: tmdb ? 1 : undefined }),
        });

        const dataDir = await tempDir();
        const config = testConfig(dataDir);
        const calls: string[] = [];

        const started = await app(dataDir, undefined, tmdb, undefined, host.fetch, {
          ...config,
          catalogueWorker: (setup) => {
            const worker = config.catalogueWorker(setup);
            const send = worker.postMessage.bind(worker);

            worker.postMessage = (value: WorkerRequest, transfers) => {
              calls.push(value.method);
              send(value, transfers);
            };

            return worker;
          },
        });

        const { id: subscriptionId } = await started.subscriptions.add(demoLogin(provider));
        await started.onDemand.refresh(subscriptionId);

        // TMDB's names for the lists come after them: a title is compared once it has its own.
        if (tmdb && named)
          await vi.waitFor(
            async () => {
              const { metadata } = await started.onDemand.status();
              expect(metadata?.wanted).toBeGreaterThan(0);
              expect(metadata?.known).toBe(metadata?.wanted);
            },
            { timeout: LONG },
          );

        await played(started, subscriptionId);

        /** The calls `work` makes to the catalogue worker, by method. */
        const callsOf = async <T>(work: () => Promise<T>) => {
          calls.length = 0;
          await work();

          return calls.toSorted();
        };

        /** What the download `id` keeps of its title. */
        const keptOf = (id: string) => {
          const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

          try {
            const row = db.prepare("select record from downloads where id = ?").get(id);
            const { about, series } = JSON.parse(String(row!["record"]));

            return { about, series };
          } finally {
            db.close();
          }
        };

        return { ...started, host, provider, subscriptionId, callsOf, keptOf };
      }

      it("asks the catalogue for an episode only what finding its file does, once per episode", async () => {
        const { provider, subscriptionId, downloads, onDemand, callsOf } = await waiting();
        const [opened, ...episodes] = longSeason(provider, subscriptionId, 4).episodes;
        await onDemand.file(opened!.ref);
        const file = await callsOf(() => onDemand.file(opened!.ref));
        expect(file.length).toBeGreaterThan(0);

        for (const { ref } of episodes)
          expect(await callsOf(() => downloads.add(ref))).toEqual(file);
      });

      it("still reads a movie's details, which finding its file doesn't", async () => {
        const { provider, subscriptionId, downloads, onDemand, callsOf, keptOf } = await waiting();
        const { ref } = movie(provider, subscriptionId, "TEST | Index at the end");
        const file = await callsOf(() => onDemand.file(ref));
        const asked = provider.detailRequests();
        let id = "";
        const add = await callsOf(async () => ({ id } = await downloads.add(ref)));
        expect(provider.detailRequests() - asked).toBe(1);
        expect(add.length).toBeGreaterThan(file.length);
        const details = await onDemand.details("movie", ref);
        expect(details.duration).not.toBeNull();
        expect(keptOf(id).about).toMatchObject({
          name: details.title.title,
          year: details.title.year,
          duration: details.duration,
        });
      });

      it.each([
        ["without TMDB", false, null],
        ["with TMDB", true, null],
        ["with TMDB failing its seasons", true, 500],
      ])("keeps an episode as its series and season show it, %s", async (_, metadata, failure) => {
        const tmdb = metadata ? await startFakeTmdb() : undefined;
        onTestFinished(() => tmdb?.close());
        tmdb?.failSeasons(failure);

        const { host, provider, subscriptionId, downloads, onDemand, keptOf } = await waiting(tmdb);

        const { ref } = episode(provider, subscriptionId);
        const version = { subscriptionId, id: ref.seriesId };

        // Opened first, as a viewer does, until TMDB's answer is in what shows.
        const details = await vi.waitFor(async () => {
          const shown = await onDemand.details("series", version);

          if (metadata) expect(shown.title.posterUrl).toMatch(/^https:\/\/image\.tmdb\.org/);

          return shown;
        });

        const { url } = await onDemand.file(ref);
        expect(url).toContain(ref.id);
        // Finding a file to play asks TMDB for no season.
        expect(tmdb?.seasonRequests() ?? []).toEqual([]);

        const { id } = await downloads.add(ref);
        expect((tmdb?.seasonRequests() ?? []).length > 0).toBe(metadata);
        const listed = await onDemand.season(version, ref.season);
        const shown = listed.find((each) => each.id === ref.id)!;

        // The fake TMDB names this Dutch series' second episode only in its own language.
        if (metadata && failure === null) expect(shown.title).toBe("Origineel 1x2");
        else expect(shown.title).not.toMatch(/^Origineel/);

        if (details.kind !== "series") throw new Error("Expected a series");
        expect(keptOf(id)).toEqual({
          about: {
            name: details.title.title,
            episodeName: shown.title,
            year: details.title.year,
            duration: shown.duration,
            originalLanguage: details.title.originalLanguage,
            poster: null,
            wide: null,
          },
          series: {
            tmdb: details.title.tmdbId,
            seasons: details.seasons.map(({ number, episodes }) => ({
              number,
              episodes: episodes.map((each) => each.number),
            })),
            sourceOrder: false,
          },
        });

        const pictures = [
          details.title.posterUrl,
          shown.stillUrl ?? details.backdropUrl ?? details.title.backdropUrl,
        ].filter((picture) => picture !== null);

        expect(pictures.length).toBeGreaterThan(0);
        await host.answerUntil(async () => host.asked().length === pictures.length);
        expect(host.asked()).toEqual(pictures);
      });

      it("queues an episode under the provider's name when its season can't be looked up", async () => {
        const { provider, subscriptionId, downloads, onDemand, keptOf } = await waiting();
        const { ref } = episode(provider, subscriptionId);
        const version = { subscriptionId, id: ref.seriesId };
        const listed = await onDemand.season(version, ref.season);
        const { title } = listed.find((each) => each.id === ref.id)!;
        const elsewhere = { ...ref, season: 9 };
        await expect(onDemand.season(version, elsewhere.season)).rejects.toMatchObject({
          error: { kind: "title-not-found" },
        });
        const { id } = await downloads.add(elsewhere);
        expect(keptOf(id).about.episodeName).toBe(title);
      });

      it("keeps the poster TMDB told of while the episode's season was asked for", async () => {
        const tmdb = await startFakeTmdb();
        onTestFinished(() => tmdb.close());
        tmdb.holdAbout(true);
        tmdb.failSeasons("hold");
        const { host, provider, subscriptionId, downloads, onDemand } = await waiting(tmdb);
        const { ref } = episode(provider, subscriptionId);
        const adding = downloads.add(ref);
        await vi.waitFor(() => expect(tmdb.seasonRequests()).not.toEqual([]));
        tmdb.holdAbout(false);

        const poster = await vi.waitFor(async () => {
          const { title } = await onDemand.details("series", { subscriptionId, id: ref.seriesId });
          expect(title.posterUrl).toMatch(/^https:\/\/image\.tmdb\.org/);

          return title.posterUrl;
        });

        tmdb.failSeasons(null);
        await adding;
        await host.request(poster!);
      });

      it.each([
        ["once TMDB told of the series", false],
        ["while TMDB is still asked about the series", true],
      ])(
        "keeps the name and language the lists learned as the episode's file was found, %s",
        async (_, about) => {
          const hold = seriesDetailsHold();
          const tmdb = await startFakeTmdb();
          onTestFinished(() => tmdb.close());
          tmdb.holdListed(true);
          tmdb.holdAbout(about);

          const { provider, subscriptionId, downloads, onDemand, keptOf } = await waiting(
            tmdb,
            false,
          );

          const { ref } = episode(provider, subscriptionId);
          const version = { subscriptionId, id: ref.seriesId };
          const listed = async () => (await onDemand.titles("series", [version]))[0];
          expect(await listed()).toMatchObject({ title: "TEST | Formats", originalLanguage: null });

          const details = hold();
          const adding = downloads.add(ref);
          await details.arrived;
          tmdb.holdListed(false);
          const learned = { title: "Origineel 90000", originalLanguage: "nl" };
          await vi.waitFor(async () => expect(await listed()).toMatchObject(learned), {
            timeout: LONG,
          });
          details.release();

          const { id } = await adding;
          expect(keptOf(id).about).toMatchObject({
            name: learned.title,
            originalLanguage: learned.originalLanguage,
            episodeName: "Origineel 1x2",
          });
        },
      );
    });

    /**
     * The first episodes of a long series, queued, with a picture host a test answers for. With
     * `waiting`, none transfers until `play` is called.
     */
    async function season(count: number, waiting = false) {
      const host = pictureHost();

      const started = await connected({ longSeries: true }, undefined, undefined, host.fetch);
      const play = waiting ? await played(started, started.subscriptionId) : () => {};

      const { poster, episodes } = longSeason(started.provider, started.subscriptionId, count);
      const ids: string[] = [];

      for (const each of episodes) ids.push((await started.downloads.add(each.ref)).id);

      /** Each queued episode's pictures as the list has them, in the order they were queued. */
      const shown = async () => {
        const { items } = await started.downloads.list();

        return ids.map((id) => {
          const item = items.find((each) => each.id === id);

          return item && [item.posterUrl !== null, item.wideUrl !== null];
        });
      };

      const stills = episodes.map((each) => each.still);

      return { ...started, host, poster, stills, ids, shown, play };
    }

    it("asks for a series' shared poster once and a few pictures at a time, and keeps them all", async () => {
      const { host, poster, stills, ids, shown, downloads } = await season(12);
      await host.answerUntil(async () => (await shown()).every((each) => each?.[0] && each[1]));
      expect(host.asked().toSorted()).toEqual([poster, ...stills].toSorted());
      expect(host.most()).toBeLessThanOrEqual(4);

      for (const [index, id] of ids.entries()) {
        for (const [artwork, url] of [
          ["poster", poster],
          ["wide", stills[index]],
        ] as const) {
          const kept = await downloads.artwork(id, artwork);
          expect(await readFile(kept!.path, "utf8")).toBe(`picture of ${url}`);
        }
      }
    });

    it("keeps pictures however long they wait or take, but not one that goes silent", async () => {
      useMovedClock();
      const { host, poster, stills, shown } = await season(4, true);
      (await host.request(poster)).end();
      const [slow, silent] = await host.requests(2);

      // Slow, not silent: three quarters of a minute in all, while another says nothing. Those
      // that take the silent one's turn are answered at each step, before they are silent too.
      for (let part = 0; part < 3; part++) {
        await slow!.send("part ");
        await vi.advanceTimersByTimeAsync(15_000);

        for (const next of host.open()) if (next !== slow && next !== silent) next.end();
      }

      expect(silent!.open).toBe(false);
      expect(slow!.open).toBe(true);
      slow!.end();
      await host.answerUntil(async () => host.asked().length === 5 && host.open().length === 0);
      await vi.waitFor(async () =>
        expect(await shown()).toEqual(stills.map((still) => [true, still !== silent!.url])),
      );
    });

    it.each([
      ["gets no answer", undefined],
      ["finds the host busy", () => new Response(null, { status: 503 })],
      ["is refused for now", () => new Response(null, { status: 403 })],
      ["gets a page", () => new Response("<p>", { headers: { "Content-Type": "text/html" } })],
    ])("costs only its own download the poster when a shared request %s", async (_, answer) => {
      const { host, poster, shown } = await season(3, true);
      (await host.request(poster)).refuse(answer?.());
      await host.answerUntil(async () => (await shown()).every((each) => each?.[1]));
      expect(await shown()).toEqual([
        [false, true],
        [true, true],
        [true, true],
      ]);
      expect(host.asked().filter((url) => url === poster)).toHaveLength(2);
    });

    it("cancels downloads without waiting for their pictures, and asks for none still in line", async () => {
      const { host, poster, stills, ids, shown, downloads, dataDir } = await season(5);
      (await host.request(poster)).end();
      const [held, other] = await host.requests(2);
      const waiting = stills.findIndex((still) => still !== held!.url && still !== other!.url);
      const fetching = stills.indexOf(held!.url);
      await downloads.remove(ids[waiting]!);
      await downloads.remove(ids[fetching]!);
      await host.answerUntil(async () => (await shown()).every((each) => !each || each[1]));
      expect(await shown()).toEqual(
        ids.map((_, index) => (index === fetching || index === waiting ? undefined : [true, true])),
      );
      expect(host.asked()).not.toContain(stills[waiting]);
      const folders = await readdir(join(dataDir, "downloads"));
      expect(folders.toSorted()).toEqual(
        ids.filter((_, index) => index !== fetching && index !== waiting).toSorted(),
      );
    });

    it.each([
      ["isn't there", () => new Response(null, { status: 404 })],
      ["is gone", () => new Response(null, { status: 410 })],
      [
        "is too big",
        () =>
          new Response(new Uint8Array(8 * 1024 * 1024 + 1), {
            headers: { "Content-Type": "image/png" },
          }),
      ],
    ])("asks once for a poster that %s, however many episodes follow", async (_, answer) => {
      const { host, poster, ids, downloads, find, provider, subscriptionId } = await season(1);
      (await host.request(poster)).refuse(answer());

      for (const each of longSeason(provider, subscriptionId, 4).episodes.slice(1)) {
        ids.push((await downloads.add(each.ref)).id);
        await host.answerUntil(async () => (await find(ids.at(-1)!))?.wideUrl !== null);
      }

      expect(host.asked().filter((url) => url === poster)).toHaveLength(1);
      expect((await find(ids.at(-1)!))?.posterUrl).toBeNull();
    });

    it("asks again a minute after a host had no such poster, however busy that minute is", async () => {
      useMovedClock();

      const { host, poster, ids, downloads, find, provider, subscriptionId } = await season(
        1,
        true,
      );

      const now = performance.now.bind(performance);
      let ahead = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + ahead);
      onTestFinished(() => void clock.mockRestore());

      const pass = async (ms: number) => {
        ahead += ms;
        await vi.advanceTimersByTimeAsync(ms);
      };

      (await host.request(poster)).refuse(new Response(null, { status: 404 }));

      // Each of these asks for the poster again in vain, and gets a picture of its own.
      for (const each of longSeason(provider, subscriptionId, 4).episodes.slice(1)) {
        ids.push((await downloads.add(each.ref)).id);
        await host.answerUntil(async () => (await find(ids.at(-1)!))?.wideUrl !== null);
        await pass(25_000);
      }

      const [, , , , next] = longSeason(provider, subscriptionId, 5).episodes;
      const last = await downloads.add(next!.ref);
      await host.answerUntil(async () => (await find(last.id))?.posterUrl !== null);
      expect(host.asked().filter((url) => url === poster)).toHaveLength(2);
    });

    it("keeps no endless list of the pictures hosts don't have", async () => {
      const { host, poster, stills, downloads, provider, subscriptionId } = await season(110, true);
      const gone = () => new Response(null, { status: 404 });
      (await host.request(poster)).refuse(gone());
      await vi.waitFor(
        () => {
          for (const request of host.open()) request.refuse(gone());
          expect(host.asked()).toHaveLength(1 + stills.length);
          expect(host.open()).toEqual([]);
        },
        { timeout: LONG, interval: 5 },
      );
      const next = longSeason(provider, subscriptionId, 111).episodes.at(-1);
      await downloads.add(next!.ref);
      await host.request(poster);
    });

    it("cancels a download whose picture waits for others to be written, without waiting too", async () => {
      const release = Promise.withResolvers<void>();
      const writing: string[] = [];

      const write = vi.spyOn(files, "writeFile").mockImplementation(async (...args) => {
        if (String(args[0]).endsWith("poster")) {
          writing.push(String(args[0]));
          await release.promise;
        }

        return actualFiles.writeFile(...args);
      });

      onTestFinished(() => void write.mockRestore());

      try {
        const { host, poster, ids, shown, downloads, dataDir } = await season(8);
        (await host.request(poster)).end();
        // Four are written at a time: any other waits its turn now.
        await vi.waitFor(() => expect(writing).toHaveLength(4));
        const waiting = ids.findIndex((id) => writing.every((path) => !path.includes(id)));
        await downloads.remove(ids[waiting]!);
        expect((await shown())[waiting]).toBeUndefined();
        release.resolve();
        await host.answerUntil(async () => (await shown()).every((each) => !each || each[1]));
        expect(await shown()).toEqual(
          ids.map((_, index) => (index === waiting ? undefined : [true, true])),
        );
        expect(await readdir(join(dataDir, "downloads"))).not.toContain(ids[waiting]);
      } finally {
        release.resolve();
      }
    });

    it("gives the turns of cancelled downloads to those still waiting", async () => {
      const { host, poster, stills, ids, downloads } = await season(4);
      (await host.request(poster)).end();
      const silent = await host.requests(2);

      for (const { url } of silent) await downloads.remove(ids[stills.indexOf(url)]!);

      const next = await host.requests(2);
      expect(next.map((request) => request.url).toSorted()).toEqual(
        stills.filter((still) => silent.every((request) => request.url !== still)).toSorted(),
      );
    });

    it("goes on fetching a poster for the others when the download that asked is cancelled", async () => {
      const { host, poster, ids, shown, downloads, dataDir } = await season(3);
      const shared = await host.request(poster);
      await downloads.remove(ids[0]!);
      expect(shared.open).toBe(true);
      await host.answerUntil(async () => (await shown()).every((each) => !each || each[1]));
      expect(await shown()).toEqual([undefined, [true, true], [true, true]]);
      expect(host.asked().filter((url) => url === poster)).toHaveLength(1);
      expect(await readdir(join(dataDir, "downloads"))).not.toContain(ids[0]);
    });

    it("saves a shared poster for every episode on a system that opens few files at once", async () => {
      let open = 0;

      const writing = vi.spyOn(files, "writeFile").mockImplementation(async (...args) => {
        if (open >= 6) throw Object.assign(new Error("Too many open files"), { code: "EMFILE" });
        open++;

        try {
          await actualFiles.writeFile(...args);
          // Long enough for all that are written together to be open together.
          await new Promise((resolve) => setTimeout(resolve, 20));
        } finally {
          open--;
        }
      });

      onTestFinished(() => void writing.mockRestore());
      const { host, shown } = await season(20);
      await host.answerUntil(async () => (await shown()).every((each) => each?.[1]));
      expect(await shown()).toEqual(Array.from({ length: 20 }, () => [true, true]));
    });

    it("fetches the pictures of a download cancelled before they came when it is added again", async () => {
      const { host, poster, ids, downloads, find, provider, subscriptionId } = await season(1);
      const cancelled = await host.request(poster);
      await downloads.remove(ids[0]!);
      cancelled.end();
      const [first] = longSeason(provider, subscriptionId, 1).episodes;
      const again = await downloads.add(first!.ref);
      await host.answerUntil(async () => (await find(again.id))?.wideUrl !== null);
      expect(await find(again.id)).toMatchObject({
        posterUrl: expect.any(String),
        wideUrl: expect.any(String),
      });
    });

    it("stops fetching pictures when it quits, and saves none that still come", async () => {
      const { host, poster, dataDir, quit } = await season(5);
      (await host.request(poster)).end();
      const held = await host.requests(2);
      const asked = host.asked();
      await quit();
      expect(host.open()).toEqual([]);
      const saved = () => readdir(join(dataDir, "downloads"), { recursive: true });
      const before = await saved();

      for (const request of held) request.end();

      // Time for them to be written, or the next in line asked for, were it still to happen.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(host.asked()).toEqual(asked);
      expect(await saved()).toEqual(before);
      expect(before.filter((path) => path.endsWith("wide"))).toEqual([]);
    });

    it("asks for a shared poster no more when it quits while episodes wait for it", async () => {
      const { host, poster, quit } = await season(3);
      await host.request(poster);
      await quit();
      expect(host.asked()).toEqual([poster]);
      expect(host.open()).toEqual([]);
    });

    it("finishes saving a picture that has come before it quits", async () => {
      const writing = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();

      const write = vi.spyOn(files, "writeFile").mockImplementation(async (...args) => {
        if (String(args[0]).endsWith("poster")) {
          writing.resolve();
          await release.promise;
        }

        return actualFiles.writeFile(...args);
      });

      onTestFinished(() => void write.mockRestore());
      const { host, poster, ids, dataDir, quit } = await season(1);
      (await host.request(poster)).end();
      await writing.promise;
      let over = false;
      const quitting = quit().then(() => (over = true));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(over).toBe(false);
      release.resolve();
      await quitting;
      const again = await app(dataDir);
      expect((await again.find(ids[0]!))?.posterUrl).not.toBeNull();
    });

    it("quits soon when the disk is stuck on a picture: stops the video first, writes nothing later", async () => {
      const release = Promise.withResolvers<void>();
      const writing = Promise.withResolvers<void>();
      const later: Promise<unknown>[] = [];

      const write = vi.spyOn(files, "writeFile").mockImplementation(async (...args) => {
        if (String(args[0]).endsWith("poster")) {
          writing.resolve();
          await release.promise;
          const late = actualFiles.writeFile(...args);
          later.push(late.catch(() => {}));

          return late;
        }

        return actualFiles.writeFile(...args);
      });

      onTestFinished(() => void write.mockRestore());

      try {
        const { host, poster, downloads, provider, subscriptionId, dataDir, quit } =
          await season(1);

        const film = movie(
          provider,
          subscriptionId,
          "TEST | Two sound tracks and subtitles (MULTI)",
        );

        provider.stallMovieFile(film.id, 200_000, 60_000);
        const video = await downloads.add(film.ref);
        await written(dataDir, video.id, 200_000);
        expect(provider.activeStreams()).toBe(1);
        (await host.request(poster)).end();
        await writing.promise;
        // Quitting gives the picture two seconds: the clock is moved on through them, once the
        // video has stopped.
        useMovedClock();
        const quitting = quit();
        await vi.waitFor(() => expect(provider.activeStreams()).toBe(0));
        await hurried(quitting);
        release.resolve();
        await vi.waitFor(() => expect(later).toHaveLength(1));
        await Promise.all(later);
        const saved = await readdir(join(dataDir, "downloads"), { recursive: true });
        expect(saved.filter((path) => path.endsWith("poster"))).toEqual([]);
      } finally {
        release.resolve();
      }
    });

    it("fetches what hadn't come when it quit as each episode's own transfer starts, not before", async () => {
      const { host, poster, stills, ids, downloads, dataDir, quit } = await season(3, true);
      await host.request(poster);
      await downloads.pauseAll();
      await quit();
      const next = pictureHost();
      const again = await app(dataDir, undefined, undefined, undefined, next.fetch);

      const kept = async (id: string) => {
        const item = await again.find(id);

        return Boolean(item?.posterUrl && item.wideUrl);
      };

      expect((await again.find(ids[1]!))?.status.kind).toBe("paused");
      await again.downloads.resume(ids[1]!);
      await next.answerUntil(() => kept(ids[1]!));
      // Those asked for at the start would have been first in line.
      expect(next.asked()).toEqual([poster, stills[1]]);

      await again.downloads.resumeAll();
      await next.answerUntil(async () => (await kept(ids[0]!)) && (await kept(ids[2]!)));

      for (const [index, id] of ids.entries()) {
        const wide = await again.downloads.artwork(id, "wide");
        expect(await readFile(wide!.path, "utf8")).toBe(`picture of ${stills[index]}`);
      }
    });

    it("asks again as a failed download is tried again, once its own drive is back", async () => {
      const host = pictureHost();
      const started = await connected({ longSeries: true }, undefined, undefined, host.fetch);
      const { provider, subscriptionId, downloads, find } = started;
      const base = await tempDir();
      const drive = join(base, "drive");
      await mkdir(drive);
      await downloads.setFolder(drive);
      const play = await played(started, subscriptionId);
      const { poster, episodes } = longSeason(provider, subscriptionId, 1);
      const { id } = await downloads.add(episodes[0]!.ref);

      for (const url of [poster, episodes[0]!.still]) (await host.request(url)).refuse();

      const failed = () =>
        vi.waitFor(async () => expect((await find(id))?.status.kind).toBe("failed"));

      // The drive is away, its mount folder left behind, and then another one is in its place.
      await files.rename(drive, join(base, "away"));
      await mkdir(drive);
      play();
      await failed();
      await writeFile(join(drive, ".mrstreamer-storage"), randomUUID());
      await downloads.retry(id);
      await failed();
      expect(host.asked()).toEqual([poster, episodes[0]!.still]);
      expect(await readdir(drive)).toEqual([".mrstreamer-storage"]);

      await rm(drive, { recursive: true });
      await files.rename(join(base, "away"), drive);
      await downloads.retry(id);
      await host.answerUntil(async () => {
        const item = await find(id);

        return Boolean(item?.posterUrl && item.wideUrl);
      });
      expect((await readdir(join(drive, id))).toSorted()).toEqual(
        expect.arrayContaining(["poster", "wide"]),
      );
    });

    it("asks its provider for nothing more than a transfer needs, and for no picture of a film", async () => {
      const host = pictureHost();
      const started = await connected({ longSeries: true }, undefined, undefined, host.fetch);
      const { provider, subscriptionId, dataDir } = started;
      await played(started, subscriptionId);
      const [episode] = longSeason(provider, subscriptionId, 1).episodes;

      for (const { id } of provider.titles.movies.slice(0, 3))
        await started.downloads.add({ kind: "movie", subscriptionId, id: String(id) });

      await started.downloads.add(episode!.ref);
      await started.downloads.pauseAll();
      await started.quit();
      const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

      try {
        expect(db.prepare("delete from title_detail_cache").run().changes).toBeGreaterThan(0);
      } finally {
        db.close();
      }

      const before = provider.detailRequests();
      const again = await app(dataDir, undefined, undefined, undefined, pictures);
      await again.downloads.resumeAll();
      const shown = async () => (await again.downloads.list()).items;
      await vi.waitFor(
        async () => {
          for (const item of await shown()) {
            expect(item.status.kind).toBe("complete");
            expect(item.posterUrl !== null).toBe(item.title.kind === "episode");
          }
        },
        { timeout: LONG },
      );
      // The episode's file is looked up in its series' details.
      expect(provider.detailRequests() - before).toBe(1);
    });

    it.each([
      ["both", "TMDB's answers are kept", "", ["poster", "still"]],
      [
        "only the poster",
        "its season isn't",
        "delete from title_detail_cache where key like '[\"season\"%'",
        ["poster"],
      ],
      [
        "only the poster",
        "its season is damaged",
        "update title_detail_cache set payload = '{' where key like '[\"season\"%'",
        ["poster"],
      ],
      ["neither", "nothing is", "delete from title_detail_cache", []],
    ])(
      "asks again for %s of an episode's TMDB pictures when %s, and for none of a film",
      async (_, __, change, asked) => {
        const tmdb = await startFakeTmdb();
        onTestFinished(() => tmdb.close());
        const host = pictureHost();
        const provider = await fakeProvider({ maxConnections: 1, slotReleaseMs: 0 });
        const dataDir = await tempDir();
        const started = await app(dataDir, undefined, tmdb, undefined, host.fetch);
        const { id: subscriptionId } = await started.subscriptions.add(demoLogin(provider));
        await started.onDemand.refresh(subscriptionId);
        await played(started, subscriptionId);
        const { ref } = episode(provider, subscriptionId);
        const show = await started.downloads.add(ref);
        const [poster] = await host.requests(1);

        const listed = await started.onDemand.season(
          { subscriptionId, id: ref.seriesId },
          ref.season,
        );

        const still = listed.find(({ id }) => id === ref.id)!.stillUrl!;

        const film = await started.downloads.add({
          kind: "movie",
          subscriptionId,
          id: String(provider.titles.movies[0]!.id),
        });

        await started.downloads.pauseAll();
        await started.quit();
        const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));
        db.exec(change);
        db.close();

        // TMDB answers nothing now: neither the transfer nor quitting may wait for it.
        tmdb.failSeasons("hold");
        tmdb.holdAbout(true);
        const seasons = tmdb.seasonRequests().length;
        const next = pictureHost();
        const again = await app(dataDir, undefined, tmdb, undefined, next.fetch);
        await again.downloads.resumeAll();
        await next.answerUntil(async () => {
          const items = await Promise.all([show.id, film.id].map(again.find));
          const kept = [items[0]?.posterUrl, items[0]?.wideUrl].filter(Boolean);

          return (
            items.every((item) => item?.status.kind === "complete") && kept.length === asked.length
          );
        });

        const at = performance.now();
        await again.quit();
        expect(performance.now() - at).toBeLessThan(1500);

        const chosen: Record<string, string> = { poster: poster!.url, still };
        expect(Object.values(chosen).join()).toMatch(
          /^https:\/\/image\.tmdb\.org.*,https:\/\/image\.tmdb\.org/,
        );
        expect(next.asked()).toEqual(asked.map((name) => chosen[name]));
        expect(tmdb.seasonRequests()).toHaveLength(seasons);
      },
    );

    it("keeps the pictures of the series its file was found in, though the lists change next", async () => {
      const started = await season(1, true);
      const { host, poster, stills, ids, shown, play } = started;
      const [id] = ids;

      for (const url of [poster, stills[0]!]) (await host.request(url)).refuse();

      const found = Promise.withResolvers<void>();
      const refreshed = Promise.withResolvers<void>();

      // Its file is found by the time its folder is made.
      const making = vi.spyOn(files, "mkdir").mockImplementation(async (...args) => {
        if (basename(String(args[0])) === id) {
          found.resolve();
          await refreshed.promise;
        }

        return actualFiles.mkdir(...args);
      });

      onTestFinished(() => {
        refreshed.resolve();
        making.mockRestore();
      });
      const details = started.provider.detailRequests();
      play();
      await found.promise;
      started.provider.serveTitles((all) => ({
        ...all,
        series: all.series.map((series) => ({
          ...series,
          seasons: series.seasons.map((files) =>
            files.map((file) => ({
              ...file,
              info: { ...file.info, movie_image: "https://image.example/other.jpg" },
            })),
          ),
        })),
      }));
      await started.onDemand.refresh(started.subscriptionId);
      refreshed.resolve();
      await host.answerUntil(async () => (await shown()).every((each) => each?.[0] && each[1]));
      const wide = await started.downloads.artwork(id!, "wide");
      expect(await readFile(wide!.path, "utf8")).toBe(`picture of ${stills[0]}`);
      expect(started.provider.detailRequests()).toBe(details);
    });

    it.each([
      ["as it was queued", true],
      ["as its transfer started", false],
    ])(
      "writes no picture asked for %s once another drive is in its folder's place",
      async (_, queued) => {
        const host = pictureHost();
        const started = await connected({ longSeries: true }, undefined, undefined, host.fetch);
        const { provider, subscriptionId, downloads, find } = started;
        const base = await tempDir();
        const drive = join(base, "drive");
        await mkdir(drive);
        await downloads.setFolder(drive);
        const play = await played(started, subscriptionId);
        const { poster, episodes } = longSeason(provider, subscriptionId, 1);
        const { still, ref } = episodes[0]!;
        const { id } = await downloads.add(ref);

        if (!queued) {
          for (const url of [poster, still]) (await host.request(url)).refuse();
          play();
          await vi.waitFor(async () => expect((await find(id))?.status.kind).toBe("complete"), {
            timeout: LONG,
          });
        }

        const asked = await host.request(poster);
        await files.rename(drive, join(base, "away"));
        await mkdir(drive);
        await writeFile(join(drive, ".mrstreamer-storage"), randomUUID());
        asked.end();
        // Asked for once the poster is done with.
        (await host.request(still)).end();
        await started.quit();
        expect(await readdir(drive, { recursive: true })).toEqual([".mrstreamer-storage"]);
        const again = await app(started.dataDir);
        expect(await again.downloads.artwork(id, "poster")).toBeNull();
        expect(await again.downloads.artwork(id, "wide")).toBeNull();
      },
    );

    it("keeps each picture once when its transfer starts while it is still on its way", async () => {
      const { host, poster, stills, ids, shown, find, play } = await season(1, true);
      await host.request(poster);
      const saving = vi.spyOn(files, "writeFile");
      onTestFinished(() => void saving.mockRestore());
      play();
      await vi.waitFor(async () => expect((await find(ids[0]!))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      await host.answerUntil(async () => (await shown()).every((each) => each?.[0] && each[1]));

      const saved = saving.mock.calls.map(([path]) => basename(String(path)));
      expect(saved.filter((name) => /^(poster|wide)$/.test(name))).toEqual(["poster", "wide"]);
      expect(host.asked()).toEqual([poster, stills[0]]);
    });

    it("puts a picture that comes during a move into the copy's new folder", async () => {
      const { host, poster, stills, ids, find, shown, downloads } = await season(1);
      const [id] = ids;
      await vi.waitFor(async () => expect((await find(id!))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const copying = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();

      const pipeline = vi.spyOn(streams, "pipeline").mockImplementationOnce(async (...args) => {
        copying.resolve();
        await release.promise;

        return actualStreams.pipeline(...args);
      });

      onTestFinished(() => void pipeline.mockRestore());
      const moving = downloads.bulk([id!], "move");
      await copying.promise;
      (await host.request(poster)).end();
      // Time for it to be written into the folder that is being copied, were it not to wait.
      await new Promise((resolve) => setTimeout(resolve, 100));
      release.resolve();
      expect(await moving).toEqual({ succeeded: [id], failed: [] });
      (await host.request(stills[0]!)).end();
      await vi.waitFor(async () => expect(await shown()).toEqual([[true, true]]));
      const kept = await downloads.artwork(id!, "poster");
      expect(kept!.path.startsWith(destination + sep)).toBe(true);
      expect(await readFile(kept!.path, "utf8")).toBe(`picture of ${poster}`);
    });

    it("leaves out a picture the disk has no room for, and keeps the rest", async () => {
      const writing = vi.spyOn(files, "writeFile").mockImplementation(async (path, ...rest) => {
        if (String(path).endsWith("poster")) {
          throw Object.assign(new Error("No space left"), { code: "ENOSPC" });
        }

        return actualFiles.writeFile(path, ...rest);
      });

      onTestFinished(() => void writing.mockRestore());
      const { host, ids, shown, find } = await season(2);
      await host.answerUntil(async () => (await shown()).every((each) => each?.[1]));
      expect(await shown()).toEqual([
        [false, true],
        [false, true],
      ]);
      await vi.waitFor(async () => expect((await find(ids[1]!))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
    });
  });
});
