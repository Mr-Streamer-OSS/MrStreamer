// What the downloads tests share: the app on a data folder with its disk, pictures and TMDB in the
// test's hands, a connected fake provider and its titles, the hosts of a mapped playlist, and a clock
// a test can move. Each file mocks node:fs/promises and node:stream/promises itself, as spies.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as streams from "node:stream/promises";
import * as files from "node:fs/promises";
import { readFile, readdir, stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defined } from "@mrstreamer/core/defined";
import type { Download } from "@mrstreamer/contracts/downloads";
import type { TitleRef } from "@mrstreamer/contracts/ondemand";
import { playlistGroupId } from "@mrstreamer/core/playlist/import";
import * as Layer from "effect/Layer";
import { expect, onTestFinished, vi } from "vitest";
import type { OperationObserver } from "../src/main/analytics/operations.ts";
import type { Disk } from "../src/main/downloads/transfer.ts";
import { databaseLayer } from "../src/main/platform/database.ts";
import {
  DownloadStore,
  downloadStoreLayer,
  type StoredDownload,
} from "../src/main/platform/downloads-store.ts";
import { mainLayer } from "../src/main/runtime.ts";
import { Downloads } from "../src/main/services/downloads.ts";
import { OnDemand } from "../src/main/services/ondemand.ts";
import { OnlineSubtitles } from "../src/main/services/online-subtitles.ts";
import { Playback } from "../src/main/services/playback.ts";
import { Roster } from "../src/main/services/roster.ts";
import { Subscriptions } from "../src/main/services/subscription.ts";
import { fixture, type FakeProvider, type FakeProviderOptions } from "./fake-provider.ts";
import type { FakeTmdb } from "./fake-tmdb.ts";
import { demoLogin, fakeProvider, promised, runtimeFor, tempDir, testConfig } from "./support.ts";
import "./quick-database.ts";
import "./quick-wait.ts";

export const actualStreams = await vi.importActual<typeof streams>("node:stream/promises");

export const actualFiles = await vi.importActual<typeof files>("node:fs/promises");

export const hasTools =
  spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

export const DECODERS = ["h264", "aac"] as const;
export const LONG = 30_000;

/** How long main gathers changes before it tells the window of them. */
export const CHANGES = 250;

/** A picture for every artwork address, so copies keep theirs without the network. */
export const pictures: typeof fetch = async () =>
  new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
    headers: { "Content-Type": "image/png" },
  });

/** The app's services on `dataDir`, as one start of the app has them, with TMDB at `tmdb`. */
export async function app(
  dataDir: string,
  disk?: Disk,
  tmdb?: FakeTmdb,
  observeTransfer?: OperationObserver,
  fetchPicture = pictures,
  config = testConfig(dataDir),
) {
  const runtime = runtimeFor(
    mainLayer({
      ...config,
      ...defined({ tmdbKey: tmdb ? "test-key" : undefined, tmdbApi: tmdb?.url }),
      ffmpeg: "ffmpeg",
      ffprobe: "ffprobe",
      downloads: {
        fetch: fetchPicture,
        ...defined({ disk, observeTransfer }),
      },
    }),
  );

  const downloads = await promised(runtime, Downloads);

  return {
    runtime,
    downloads,
    playback: await promised(runtime, Playback),
    subscriptions: await promised(runtime, Subscriptions),
    onDemand: await promised(runtime, OnDemand),
    roster: await promised(runtime, Roster),
    subtitles: await promised(runtime, OnlineSubtitles),
    /** The download of `id` as the list has it now. */
    find: async (id: string): Promise<Download | undefined> =>
      (await downloads.list()).items.find((each) => each.id === id),
    quit: () => runtime.dispose(),
  };
}

/**
 * A connected subscription of a fake provider allowing one connection, its lists loaded. The
 * connection is free again as soon as a request closes: refused, the app would ask again only half
 * a second later, which the test of a provider slower than that is about.
 */
export async function connected(
  options: FakeProviderOptions = {},
  disk?: Disk,
  observeTransfer?: OperationObserver,
  fetchPicture?: typeof fetch,
) {
  const provider = await fakeProvider({ maxConnections: 1, slotReleaseMs: 0, ...options });
  const dataDir = await tempDir();
  const started = await app(dataDir, disk, undefined, observeTransfer, fetchPicture);
  const saved = await started.subscriptions.add(demoLogin(provider));
  await started.onDemand.refresh(saved.id);

  return { provider, dataDir, subscriptionId: saved.id, ...started };
}

type Legacy = { readonly position: number; readonly duration: number } | null;

/** A data folder as an earlier build left it: a finished copy for each position its record kept. */
export async function withCopies(positions: readonly Legacy[]) {
  const dataDir = await tempDir();
  const runtime = runtimeFor(downloadStoreLayer.pipe(Layer.provide(databaseLayer(dataDir))));
  const store = await promised(runtime, DownloadStore);

  const copies = positions.map((position, index): StoredDownload => ({
    id: randomUUID(),
    account: "account",
    subscriptionId: "subscription",
    title: { kind: "movie", id: String(index) },
    listingKey: "listing",
    sourceStamp: "stamp",
    container: "mp4",
    about: {
      name: `Film ${index}`,
      episodeName: null,
      year: null,
      duration: null,
      originalLanguage: null,
      poster: null,
      wide: null,
    },
    state: "complete",
    size: 1,
    received: 1,
    identity: null,
    restarted: false,
    addedAt: index,
    // Listed latest first: the first position given is the first copy listed.
    completedAt: positions.length - index,
    progress: position && { ...position, at: 1 },
  }));

  await store.putMany(copies);
  await runtime.dispose();

  return { dataDir, ids: copies.map((copy) => copy.id) };
}

export function movie(provider: FakeProvider, subscriptionId: string, name: string) {
  const found = provider.titles.movies.find((each) => each.name.startsWith(name));

  if (!found) throw new Error(`No movie ${name}`);

  return {
    id: found.id,
    bytes: found.fixture ? fixture(found.fixture) : Buffer.alloc(0),
    ref: { kind: "movie", subscriptionId, id: String(found.id) } satisfies TitleRef,
  };
}

export function episode(provider: FakeProvider, subscriptionId: string) {
  const series = provider.titles.series.find((each) => each.name === "TEST | Formats (NL)")!;
  const file = series.seasons[0]![1]!;

  return {
    bytes: fixture(file.fixture!),
    ref: {
      kind: "episode",
      subscriptionId,
      id: String(file.id),
      seriesId: String(series.id),
      season: 1,
      episode: 2,
    } satisfies TitleRef,
  };
}

/** The one file a download keeps of the title, by its folder. */
export async function copyOf(dataDir: string, id: string): Promise<Buffer> {
  const names = await readdir(join(dataDir, "downloads", id));
  const media = names.find((name) => name.startsWith("media.") && !name.endsWith(".part"));

  if (!media) throw new Error(`No copy in ${names.join(", ")}`);

  return readFile(join(dataDir, "downloads", id, media));
}

/** Copy folders inside a chosen download directory, excluding the `.mrstreamer-storage` identity marker. */
export async function copyFolders(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name !== ".mrstreamer-storage");
}

/** The bytes in a download's partial file, or null without one. */
export async function partial(dataDir: string, id: string): Promise<number | null> {
  const names = await readdir(join(dataDir, "downloads", id)).catch((): string[] => []);
  const part = names.find((name) => name.endsWith(".part"));

  return part ? (await stat(join(dataDir, "downloads", id, part))).size : null;
}

/**
 * Waits until a download's partial file holds `bytes` and the app wrote down which file they are of.
 * Progress counts bytes as they arrive, a moment before the disk has them, and a stop keeps what the
 * disk has; without that record, as a save right after the bytes can fail, a transfer starts again
 * from zero. A test that stops a transfer at a provider's hold, then counts on going on from there,
 * waits for both first.
 */
export async function written(dataDir: string, id: string, bytes: number): Promise<void> {
  const db = new DatabaseSync(join(dataDir, "mrstreamer.db"), { readOnly: true });

  try {
    await vi.waitFor(
      async () => {
        expect(await partial(dataDir, id)).toBe(bytes);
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
}

/** A file's bytes as one short string, so a mismatch fails without comparing them byte by byte. */
export function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Reads a copy session's picture from `start` seconds, as the player asks for it. */
export async function read(url: string, start: number): Promise<number> {
  const answer = await fetch(`${url}?start=${start}`);
  expect(answer.ok).toBe(true);

  return (await answer.arrayBuffer()).byteLength;
}

/**
 * Fakes `setTimeout` for the rest of the test, in main and the fake provider alike: time still
 * goes by as it does, and a test moves it on past a wait with `vi.advanceTimersByTimeAsync`
 * instead of sitting through it.
 */
export function useMovedClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  onTestFinished(() => void vi.useRealTimers());
}

/** What `work` resolves with, the clock of `useMovedClock` moving on 20 ms at every turn until then. */
export async function hurried<T>(work: Promise<T>): Promise<T> {
  let over = false;

  const ended = () => {
    over = true;
  };

  work.then(ended, ended);

  while (!over) await vi.advanceTimersByTimeAsync(20);

  return work;
}

/**
 * A picture host that answers nothing by itself: a test answers each request in turn, a body bit
 * by bit when it likes.
 */
export function pictureHost() {
  const requests: {
    readonly url: string;
    open: boolean;
    /** Sends a part of the picture: done once the app has taken it. */
    send(text: string): Promise<void>;
    end(): void;
    /** Answers with something else, or fails without an answer. */
    refuse(answer?: Response): void;
  }[] = [];

  let most = 0;

  const answer: typeof fetch = (input, init) =>
    new Promise((resolve, reject) => {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const body = writable.getWriter();
      const response = new Response(readable, { headers: { "Content-Type": "image/png" } });

      const over = (cause: unknown) => {
        request.open = false;
        reject(cause);
        void body.abort(cause).catch(() => {});
      };

      const request = {
        url: String(input),
        open: true,
        send: (text: string) => {
          resolve(response);

          return body.write(Buffer.from(text)).catch(() => {});
        },
        end: () => {
          request.open = false;
          void request.send(`picture of ${request.url}`);
          void body.close().catch(() => {});
        },
        refuse: (answer?: Response) => {
          if (answer) resolve(answer);
          over(new TypeError("fetch failed"));
        },
      };

      requests.push(request);
      most = Math.max(most, requests.filter((each) => each.open).length);
      init?.signal?.addEventListener("abort", () => over(init.signal?.reason), { once: true });
    });

  return {
    fetch: answer,
    asked: () => requests.map((request) => request.url),
    /** The most requests that were open together. */
    most: () => most,
    open: () => requests.filter((request) => request.open),
    /** Waits for a request of `url` still open, and gives it. */
    request: (url: string) =>
      vi.waitFor(() => {
        const found = requests.find((request) => request.open && request.url === url);

        if (!found) throw new Error(`${url} isn't asked for`);

        return found;
      }),
    /** Waits until `count` requests are open, and gives them. */
    requests: (count: number) =>
      vi.waitFor(() => {
        const open = requests.filter((request) => request.open);
        expect(open).toHaveLength(count);

        return open;
      }),
    /** Answers every request, those asked for meanwhile too, until `done`. */
    answerUntil: async (done: () => Promise<boolean>) => {
      await vi.waitFor(
        async () => {
          for (const request of requests) if (request.open) request.end();
          expect(await done()).toBe(true);
        },
        { timeout: LONG },
      );
    },
  };
}

/** The first `count` episodes of the long series, whose poster is one address they all share. */
export function longSeason(provider: FakeProvider, subscriptionId: string, count: number) {
  const series = provider.titles.series.find((each) =>
    each.name.startsWith("TEST | Long-running"),
  )!;

  return {
    poster: `https://image.example/s/${series.id}.jpg`,
    episodes: series.seasons
      .flatMap((files, season) => files.map((file, place) => ({ file, season, place })))
      .slice(0, count)
      .map(({ file, season, place }) => ({
        still: `https://image.example/e/${file.id}.jpg`,
        ref: {
          kind: "episode",
          subscriptionId,
          id: String(file.id),
          seriesId: String(series.id),
          season: season + 1,
          episode: place + 1,
        } satisfies TitleRef,
      })),
  };
}

/** The film's address on the playlist host: a secret in its path, as a provider's login is. */
export const FILM = "/s3cr3t-token/film.mp4";

/**
 * A playlist host with one mapped film, which wants its own User-Agent, as playlists name one.
 * `hold` keeps the next list or file request unanswered until released.
 */
export async function playlistHost() {
  const film = fixture("title-h264-aac.mp4");
  let origin = "";
  const asked: string[] = [];
  const holds = new Map<string, { arrived: () => void; released: Promise<void> }>();

  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://host").pathname;
    asked.push(path);
    const held = holds.get(path);
    holds.delete(path);
    held?.arrived();
    void (held?.released ?? Promise.resolve()).then(() => {
      if (response.destroyed) return;

      if (path === "/list") {
        return response.end(
          [
            "#EXTM3U",
            '#EXTINF:-1 group-title="Films",Twelve',
            "#EXTVLCOPT:http-user-agent=Twelve",
            `${origin}${FILM}`,
            "",
          ].join("\n"),
        );
      }

      if (path !== FILM || request.headers["user-agent"] !== "Twelve") {
        return response.writeHead(403).end();
      }

      const range = /^bytes=(\d+)-$/.exec(request.headers.range ?? "");
      const start = range ? Number(range[1]) : 0;
      response.writeHead(range ? 206 : 200, {
        "Content-Type": "video/mp4",
        "Content-Length": film.length - start,
        ETag: '"twelve"',
        ...defined({
          "Content-Range": range ? `bytes ${start}-${film.length - 1}/${film.length}` : undefined,
        }),
      });
      response.end(film.subarray(start));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    film,
    link: `${origin}/list?token=fake`,
    asked: (path: string) => asked.filter((each) => each === path).length,
    hold(path: "/list" | typeof FILM) {
      const arrived = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      holds.set(path, { arrived: arrived.resolve, released: released.promise });

      return { arrived: arrived.promise, release: () => released.resolve() };
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/**
 * A playlist host with one mapped film whose address redirects to `/media.<extension>?cut=` and
 * the current `cut`: two files of one size behind one path, told apart only by their query, under
 * the same ETag. While `held`, a file answer stops after 40 kB. With `lengthless`, cut b answers
 * with the whole file and no size, as a chunked answer does.
 */
export async function cutsHost({ film = "title-h264-aac.mp4", lengthless = false } = {}) {
  const extension = film.endsWith(".mpegts") ? "ts" : "mp4";
  const type = extension === "ts" ? "video/mp2t" : "video/mp4";
  const first = fixture(film);
  // One byte of its pictures differs, within the first 40 kB, so both play.
  const second = Buffer.from(first);
  second[30_000]! ^= 0xff;
  let origin = "";
  const state = { cut: "a", held: false };
  const asked: string[] = [];

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", origin);
    asked.push(url.pathname + url.search);

    if (url.pathname === "/list") {
      return response.end(
        `#EXTM3U\n#EXTINF:-1 group-title="Films",Film\n${origin}/film.${extension}\n`,
      );
    }

    if (url.pathname === `/film.${extension}`) {
      return response.writeHead(302, { Location: `/media.${extension}?cut=${state.cut}` }).end();
    }

    const bytes = url.searchParams.get("cut") === "a" ? first : second;

    if (lengthless && bytes === second) {
      return response.writeHead(200, { "Content-Type": type, ETag: '"one"' }).end(bytes);
    }

    const range = /^bytes=(\d+)-$/.exec(request.headers.range ?? "");
    const start = range ? Number(range[1]) : 0;
    response.writeHead(range ? 206 : 200, {
      "Content-Type": type,
      "Content-Length": bytes.length - start,
      ETag: '"one"',
      ...defined({
        "Content-Range": range ? `bytes ${start}-${bytes.length - 1}/${bytes.length}` : undefined,
      }),
    });

    if (state.held) response.write(bytes.subarray(start, 40_000));
    else response.end(bytes.subarray(start));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    first,
    second,
    state,
    link: `${origin}/list`,
    asked: (path: string) => asked.filter((each) => each === path).length,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Saves `link` as a playlist whose Films are movies, and its one film. */
export async function mappedFilm(started: Awaited<ReturnType<typeof app>>, link: string) {
  const saved = await started.subscriptions.add({ server: link, username: "", password: "" });
  await started.subscriptions.mapPlaylist(saved.id, playlistGroupId("Films"), "movie");
  await started.onDemand.refresh(saved.id);
  const source = (await started.subscriptions.sources())[0]!;
  const [listed] = (await source.provider.onDemandCatalogue()).movies;

  return { kind: "movie", subscriptionId: saved.id, id: listed!.id } satisfies TitleRef;
}

/**
 * Answers SubDL at main's `fetch` with one English result for whatever is asked, of the release
 * `answer.release` names, and counts. `answer.fileMark` changes the ETag of the provider's file
 * answers: a string replaces it, null removes it.
 */
export function serveSubdl() {
  const request = fetch;
  let requests = 0;
  const answer: { release: string; fileMark?: string | null } = { release: "Cinema cut" };

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.hostname === "api.subdl.com") {
      requests++;
      const filmName = url.searchParams.get("film_name");
      const year = url.searchParams.get("year");

      const result: { tmdb_id: number; type: string; name?: string; year?: number } = {
        tmdb_id: Number(url.searchParams.get("tmdb_id")),
        type: "movie",
      };

      if (filmName) result.name = filmName;

      if (year) result.year = Number(year);

      return Response.json({
        status: true,
        results: [result],
        subtitles: [
          {
            language: "English",
            release_name: answer.release,
            url: `https://dl.subdl.com/${encodeURIComponent(answer.release)}.srt`,
          },
        ],
      });
    }

    if (url.hostname === "dl.subdl.com") {
      requests++;

      return new Response(`1\n00:00:01,000 --> 00:00:03,000\n${answer.release}.\n`);
    }

    const response = await request(input, init);

    if (answer.fileMark === undefined || !url.pathname.startsWith("/files/")) return response;
    const headers = new Headers(response.headers);

    if (answer.fileMark === null) headers.delete("etag");
    else headers.set("etag", answer.fileMark);
    const marked = new Response(response.body, { status: response.status, headers });
    Object.defineProperty(marked, "url", { value: response.url });

    return marked;
  });

  onTestFinished(() => spy.mockRestore());

  return { answer, requests: () => requests };
}

/**
 * Lets a test hold the provider's answers to a series' details: each call of the function it
 * answers holds the next one not yet held, until its `release`. Made before the app starts.
 */
export function seriesDetailsHold() {
  const request = fetch;
  const holds: Array<{ arrived: () => void; released: Promise<void> }> = [];

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const held = url.searchParams.get("action") === "get_series_info" ? holds.shift() : undefined;
    const response = await request(input, init);

    if (held) {
      held.arrived();
      await held.released;
    }

    return response;
  });

  onTestFinished(() => spy.mockRestore());

  return () => {
    const arrived = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    holds.push({ arrived: arrived.resolve, released: released.promise });

    return { arrived: arrived.promise, release: () => released.resolve() };
  };
}
