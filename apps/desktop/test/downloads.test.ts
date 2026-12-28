import { type as arkType } from "arktype";
import { JsonValue } from "../../../packages/contracts/src/json-value.ts";
// Downloads through the real main runtime: the fake provider at the HTTP boundary, ffprobe and
// the loopback proxy for copies, and a disk that can fail the way a full or missing one does.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as streams from "node:stream/promises";
import * as files from "node:fs/promises";
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { DatabaseSync, StatementSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { basename, join, sep } from "node:path";
import { Writable } from "node:stream";
import { AppFailure, type AppError } from "@mrstreamer/contracts/errors";
import { Failed } from "@mrstreamer/core/failure";
import { transfer, type TransferRequest } from "../src/main/downloads/transfer.ts";
import type { Download, DownloadFailure } from "@mrstreamer/contracts/downloads";
import type { TitleRef } from "@mrstreamer/contracts/ondemand";
import { setLanguage } from "@mrstreamer/core/i18n";
import { playlistGroupId } from "@mrstreamer/core/playlist/import";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { OperationObserver } from "../src/main/analytics/operations.ts";
import type { AnalyticsFailure } from "@mrstreamer/contracts/analytics";
import type { OperationOutcome } from "../src/main/analytics/operations.ts";
import { fileDisk, type Disk } from "../src/main/downloads/transfer.ts";
import { resourceKey } from "../src/main/playback/source-identity.ts";
import { Database, databaseLayer } from "../src/main/platform/database.ts";
import {
  DownloadStore,
  downloadStoreLayer,
  type StoredDownload,
} from "../src/main/platform/downloads-store.ts";
import { Profiles } from "../src/main/platform/profile-store.ts";
import { copyProgress } from "../src/main/platform/profile-copy-progress.ts";
import { mainLayer } from "../src/main/runtime.ts";
import { Downloads } from "../src/main/services/downloads.ts";
import { OnDemand } from "../src/main/services/ondemand.ts";
import { OnlineSubtitles } from "../src/main/services/online-subtitles.ts";
import { Playback } from "../src/main/services/playback.ts";
import { PlaybackCoordination } from "../src/main/services/playback-coordination.ts";
import { Roster } from "../src/main/services/roster.ts";
import { Subscriptions } from "../src/main/services/subscription.ts";
import { fixture, type FakeProvider, type FakeProviderOptions } from "./fake-provider.ts";
import { startFakeTmdb, type FakeTmdb } from "./fake-tmdb.ts";
import {
  collect,
  demoLogin,
  fakeProvider,
  promised,
  runtimeFor,
  tempDir,
  testConfig,
} from "./support.ts";
import { defined } from "@mrstreamer/core/defined";
import type { WorkerRequest } from "../src/main/ondemand/protocol.ts";

vi.mock("node:fs/promises", { spy: true });

vi.mock("node:stream/promises", { spy: true });

const actualStreams = await vi.importActual<typeof streams>("node:stream/promises");

const actualFiles = await vi.importActual<typeof files>("node:fs/promises");

const hasTools =
  spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

const DECODERS = ["h264", "aac"] as const;
const LONG = 30_000;

/** A picture for every artwork address, so copies keep theirs without the network. */
const pictures: typeof fetch = async () =>
  new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
    headers: { "Content-Type": "image/png" },
  });

/** The app's services on `dataDir`, as one start of the app has them, with TMDB at `tmdb`. */
async function app(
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

/** A connected subscription of a fake provider allowing one connection, its lists loaded. */
async function connected(
  options: FakeProviderOptions = {},
  disk?: Disk,
  observeTransfer?: OperationObserver,
  fetchPicture?: typeof fetch,
) {
  const provider = await fakeProvider({ maxConnections: 1, slotReleaseMs: 50, ...options });
  const dataDir = await tempDir();
  const started = await app(dataDir, disk, undefined, observeTransfer, fetchPicture);
  const saved = await started.subscriptions.add(demoLogin(provider));
  await started.onDemand.refresh(saved.id);

  return { provider, dataDir, subscriptionId: saved.id, ...started };
}

type Legacy = { readonly position: number; readonly duration: number } | null;

/** A data folder as an earlier build left it: a finished copy for each position its record kept. */
async function withCopies(positions: readonly Legacy[]) {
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

function movie(provider: FakeProvider, subscriptionId: string, name: string) {
  const found = provider.titles.movies.find((each) => each.name.startsWith(name));

  if (!found) throw new Error(`No movie ${name}`);

  return {
    id: found.id,
    bytes: found.fixture ? fixture(found.fixture) : Buffer.alloc(0),
    ref: { kind: "movie", subscriptionId, id: String(found.id) } satisfies TitleRef,
  };
}

function episode(provider: FakeProvider, subscriptionId: string) {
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
async function copyOf(dataDir: string, id: string): Promise<Buffer> {
  const names = await readdir(join(dataDir, "downloads", id));
  const media = names.find((name) => name.startsWith("media.") && !name.endsWith(".part"));

  if (!media) throw new Error(`No copy in ${names.join(", ")}`);

  return readFile(join(dataDir, "downloads", id, media));
}

/** Copy folders inside a chosen download directory, excluding the `.mrstreamer-storage` identity marker. */
async function copyFolders(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name !== ".mrstreamer-storage");
}

/** The bytes in a download's partial file, or null without one. */
async function partial(dataDir: string, id: string): Promise<number | null> {
  const names = await readdir(join(dataDir, "downloads", id)).catch((): string[] => []);
  const part = names.find((name) => name.endsWith(".part"));

  return part ? (await stat(join(dataDir, "downloads", id, part))).size : null;
}

/**
 * Waits until a download's partial file holds `bytes`. Progress counts bytes as they arrive, a
 * moment before the disk has them, and a stop keeps what the disk has: a test that stops a
 * transfer at a provider's hold, then counts on going on from there, waits for the disk first.
 */
async function written(dataDir: string, id: string, bytes: number): Promise<void> {
  await vi.waitFor(async () => expect(await partial(dataDir, id)).toBe(bytes), { timeout: LONG });
}

/** A file's bytes as one short string, so a mismatch fails without comparing them byte by byte. */
function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Reads a copy session's picture from `start` seconds, as the player asks for it. */
async function read(url: string, start: number): Promise<number> {
  const answer = await fetch(`${url}?start=${start}`);
  expect(answer.ok).toBe(true);

  return (await answer.arrayBuffer()).byteLength;
}

/**
 * Fakes `setTimeout` for the rest of the test, in main and the fake provider alike: time still
 * goes by as it does, and a test moves it on past a wait with `vi.advanceTimersByTimeAsync`
 * instead of sitting through it.
 */
function useMovedClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  onTestFinished(() => void vi.useRealTimers());
}

/**
 * A picture host that answers nothing by itself: a test answers each request in turn, a body bit
 * by bit when it likes.
 */
function pictureHost() {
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
function longSeason(provider: FakeProvider, subscriptionId: string, count: number) {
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
const FILM = "/s3cr3t-token/film.mp4";

/**
 * A playlist host with one mapped film, which wants its own User-Agent, as playlists name one.
 * `hold` keeps the next list or file request unanswered until released.
 */
async function playlistHost() {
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
async function cutsHost({ film = "title-h264-aac.mp4", lengthless = false } = {}) {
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
async function mappedFilm(started: Awaited<ReturnType<typeof app>>, link: string) {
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
function serveSubdl() {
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
function seriesDetailsHold() {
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
    const provider = await fakeProvider();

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
  it.each(["copy", "cleanup"])(
    "tracks interrupted cleanup when its drive disappears during %s while allowing later move and deletion",
    async (phase) => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const destination = await tempDir();

      await downloads.setFolder(destination);
      const before = await downloads.copy(saved.id);
      const disconnected = destination + "-disconnected";

      const copying = vi.spyOn(streams, "pipeline").mockImplementationOnce(async (...args) => {
        await actualStreams.pipeline(...args);

        if (phase === "copy") await actualFiles.rename(destination, disconnected);
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      });

      const removing = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        await actualFiles.rm(path, options);

        if (phase === "cleanup" && String(path).startsWith(destination + "/"))
          await actualFiles.rename(destination, disconnected);
      });

      try {
        expect((await downloads.bulk([saved.id], "move")).failed).toHaveLength(1);
      } finally {
        copying.mockRestore();
        removing.mockRestore();
      }

      await started.quit();
      const again = await app(dataDir);

      try {
        expect(await again.downloads.copy(saved.id)).toEqual(before);
        const healthy = await tempDir();
        await again.downloads.setFolder(healthy);
        expect((await again.downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
        await again.downloads.remove(saved.id);
        expect(await again.find(saved.id)).toBeUndefined();
        await actualFiles.rename(disconnected, destination);
      } finally {
        await again.quit();
      }

      const recovered = await app(dataDir);
      expect(await copyFolders(destination)).toEqual([]);
      await recovered.quit();
    },
    LONG,
  );

  it.each(["ENOSPC", "EROFS", "missing"])(
    "keeps a playable copy when moving fails with %s",
    async (failure) => {
      const started = await connected();
      const { provider, subscriptionId, downloads, find, dataDir } = started;

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const before = await downloads.copy(saved.id);

      if (failure === "missing") await rm(destination, { recursive: true });
      const copying = vi.spyOn(streams, "pipeline");

      if (failure !== "missing")
        copying.mockImplementationOnce(async (...args) => {
          await actualStreams.pipeline(...args);
          throw Object.assign(new Error(failure), { code: failure });
        });

      try {
        expect((await downloads.bulk([saved.id], "move")).failed).toMatchObject([{ id: saved.id }]);
        expect(await downloads.copy(saved.id)).toEqual(before);
        expect(await readFile(before.path)).not.toHaveLength(0);
      } finally {
        copying.mockRestore();
      }

      await started.quit();
      const again = await app(dataDir);
      expect(await again.downloads.copy(saved.id)).toEqual(before);
      await again.quit();
    },
  );

  it.each(["source", "destination"])(
    "names the unavailable %s without leaking filesystem paths",
    async (which) => {
      const { downloads, provider, subscriptionId, find } = await connected();
      const source = await tempDir();

      await downloads.setFolder(source);

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const absent = which === "source" ? source : destination;
      await files.rename(absent, absent + "-offline");

      try {
        expect((await downloads.bulk([saved.id], "move")).failed).toEqual([
          {
            id: saved.id,
            error: {
              kind: "unexpected",
              detail:
                which === "source"
                  ? "Source copy is missing or changed"
                  : "Destination unavailable",
            },
          },
        ]);
      } finally {
        await files.rename(absent + "-offline", absent);
      }

      expect(await downloads.copy(saved.id)).toMatchObject({ id: saved.id });
    },
    LONG,
  );

  it(
    "cancels a move and recovers an interrupted target on relaunch",
    async () => {
      const started = await connected();
      const { provider, subscriptionId, downloads, find, dataDir } = started;

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const second = await downloads.add(episode(provider, subscriptionId).ref);
      await vi.waitFor(async () => expect((await find(second.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const secondBefore = await downloads.copy(second.id);
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const before = await downloads.copy(saved.id);
      let arrived!: () => void;
      let release!: () => void;

      const copyingStarted = new Promise<void>((resolve) => {
        arrived = resolve;
      });

      const copyingReleased = new Promise<void>((resolve) => {
        release = resolve;
      });

      const originalCopy = actualStreams.pipeline;
      const originalRemove = actualFiles.rm;

      const copying = vi.spyOn(streams, "pipeline").mockImplementationOnce(async (...args) => {
        arrived();
        await copyingReleased;

        return originalCopy(...args);
      });

      // Model a disk disappearing during cancellation cleanup: the persisted recovery marker stays.
      let disconnected = false;

      const removing = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        if (disconnected && String(path).startsWith(destination + "/"))
          throw new Error("Destination disconnected");

        return originalRemove(path, options);
      });

      try {
        const moving = downloads.bulk([saved.id, second.id], "move");

        await copyingStarted;
        expect((await downloads.folder()).moving).toEqual([saved.id]);
        const cancelling = downloads.cancelMove(saved.id);
        release();
        await cancelling;
        expect(await moving).toEqual({
          succeeded: [],
          failed: [
            {
              id: saved.id,
              error: expect.objectContaining({ detail: "Move cancelled; original copy kept" }),
            },
            {
              id: second.id,
              error: expect.objectContaining({ detail: "Move cancelled; original copy kept" }),
            },
          ],
        });
        expect(await downloads.copy(saved.id)).toEqual(before);
        expect(await downloads.copy(second.id)).toEqual(secondBefore);
        disconnected = true;
        copying.mockImplementationOnce(async (...args) => {
          await actualStreams.pipeline(...args);
          throw new Error("Disk full during copy");
        });
        expect((await downloads.bulk([saved.id], "move")).failed).toMatchObject([{ id: saved.id }]);
        expect(await downloads.copy(saved.id)).toEqual(before);
      } finally {
        release();
        copying.mockRestore();
        removing.mockRestore();
      }

      await started.quit();
      const again = await app(dataDir);
      expect(await again.downloads.copy(saved.id)).toEqual(before);
      expect((await again.downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
      expect((await again.downloads.copy(saved.id)).path.startsWith(destination + "/")).toBe(true);
      await again.quit();
    },
    LONG,
  );

  it.each([false, true])(
    "settles a refused Move destination with cancellation %s",
    async (cancelled) => {
      const started = await connected();
      const { provider, subscriptionId, downloads, find } = started;

      const first = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      const second = await downloads.add(episode(provider, subscriptionId).ref);

      await vi.waitFor(
        async () => {
          expect((await find(first.id))?.status.kind).toBe("complete");
          expect((await find(second.id))?.status.kind).toBe("complete");
        },
        { timeout: LONG },
      );
      const before = [await downloads.copy(first.id), await downloads.copy(second.id)];
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const arrived = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      let waiting = true;

      const checking = vi.spyOn(files, "stat").mockImplementation(async (...args) => {
        const result = await actualFiles.stat(...args);

        if (waiting && String(args[0]) === destination) {
          waiting = false;
          arrived.resolve();
          await released.promise;
          throw Object.assign(new Error("Destination disconnected"), { code: "ENOENT" });
        }

        return result;
      });

      try {
        const moving = downloads.bulk([first.id, second.id], "move");
        await arrived.promise;
        const cancellation = cancelled ? downloads.cancelMove(first.id) : Promise.resolve();
        released.resolve();
        await cancellation;
        const result = await moving;

        expect(result.succeeded).toEqual(cancelled ? [] : [second.id]);
        expect(result.failed).toEqual(
          (cancelled ? [first.id, second.id] : [first.id]).map((id) => ({
            id,
            error: {
              kind: "unexpected",
              detail: cancelled ? "Move cancelled; original copy kept" : "Destination unavailable",
            },
          })),
        );
        expect(await downloads.copy(first.id)).toEqual(before[0]);

        if (cancelled) expect(await downloads.copy(second.id)).toEqual(before[1]);
        else
          expect((await downloads.copy(second.id)).path.startsWith(destination + "/")).toBe(true);
      } finally {
        released.resolve();
        checking.mockRestore();
        await started.quit();
      }
    },
    LONG,
  );

  it.each([false, true])(
    "settles a refused Move destination realpath with cancellation %s",
    async (cancelled) => {
      const started = await connected();
      const { provider, subscriptionId, downloads, find } = started;

      const first = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      const second = await downloads.add(episode(provider, subscriptionId).ref);

      await vi.waitFor(
        async () => {
          expect((await find(first.id))?.status.kind).toBe("complete");
          expect((await find(second.id))?.status.kind).toBe("complete");
        },
        { timeout: LONG },
      );
      const before = [await downloads.copy(first.id), await downloads.copy(second.id)] as const;
      const bytes = await Promise.all(before.map((copy) => readFile(copy.path)));
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const arrived = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      let waiting = true;

      const checking = vi.spyOn(files, "realpath").mockImplementation(async (...args) => {
        const result = await actualFiles.realpath(...args);

        if (waiting && String(args[0]) === destination) {
          waiting = false;
          arrived.resolve();
          await released.promise;
          throw Object.assign(new Error("Destination disconnected"), { code: "ENOENT" });
        }

        return result;
      });

      try {
        const moving = downloads.bulk([first.id, second.id], "move");
        await arrived.promise;
        const cancellation = cancelled ? downloads.cancelMove(first.id) : Promise.resolve();
        released.resolve();
        await cancellation;
        const result = await moving;

        expect(result.succeeded).toEqual(cancelled ? [] : [second.id]);
        expect(result.failed).toEqual(
          (cancelled ? [first.id, second.id] : [first.id]).map((id) => ({
            id,
            error: {
              kind: "unexpected",
              detail: cancelled ? "Move cancelled; original copy kept" : "Destination unavailable",
            },
          })),
        );
        expect(await downloads.copy(first.id)).toEqual(before[0]);

        expect(await readFile(before[0].path)).toEqual(bytes[0]);

        if (cancelled) {
          expect(await downloads.copy(second.id)).toEqual(before[1]);
          expect(await readFile(before[1].path)).toEqual(bytes[1]);
          expect(await copyFolders(destination)).toEqual([]);
        } else {
          const moved = await downloads.copy(second.id);
          expect(moved.path.startsWith(destination + sep)).toBe(true);
          expect(await readFile(moved.path)).toEqual(bytes[1]);
          await expect(stat(before[1].path)).rejects.toMatchObject({ code: "ENOENT" });
        }
      } finally {
        released.resolve();
        checking.mockRestore();
        await started.quit();
      }
    },
    LONG,
  );

  it(
    "excludes the whole delete selection before stopping the active transfer",
    async () => {
      const { downloads, provider, subscriptionId, find, dataDir } = await connected();
      const film = movie(provider, subscriptionId, "TEST | Two sound tracks");
      provider.stallMovieFile(film.id, 30_000, 60_000);
      const active = await downloads.add(film.ref);
      // Held at its stall, the active transfer has made every request it will: transferring alone
      // is shown before its redirect and file request reach the provider.
      await vi.waitFor(
        async () =>
          expect((await find(active.id))?.status).toMatchObject({
            kind: "transferring",
            received: 30_000,
          }),
        { timeout: LONG },
      );
      const queued = await downloads.add(episode(provider, subscriptionId).ref);
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();

      const removing = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        if (String(path) === join(dataDir, "downloads", active.id)) {
          arrived.resolve();
          await release.promise;
        }

        return actualFiles.rm(path, options);
      });

      const requests = provider.fileRequests();
      const deletion = downloads.bulk([active.id, queued.id], "remove");

      try {
        await arrived.promise;
        expect((await find(queued.id))?.status.kind).not.toBe("transferring");
        expect(provider.fileRequests()).toBe(requests);
      } finally {
        release.resolve();
        removing.mockRestore();
        // Settled before teardown, so a failed check above never interrupts the deletion.
        await Promise.allSettled([deletion]);
      }

      const result = await deletion;
      expect(result.failed).toEqual([]);
      expect(result.succeeded.toSorted()).toEqual([active.id, queued.id].toSorted());
      expect(await find(queued.id)).toBeUndefined();
    },
    LONG,
  );

  it(
    "retries committed source cleanup on relaunch without changing the playable destination",
    async () => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const before = await downloads.copy(saved.id);
      const source = join(before.path, "..");
      await downloads.setFolder(await tempDir());

      const denied = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        if (String(path) === source) throw new Error("locked");

        return actualFiles.rm(path, options);
      });

      try {
        expect((await downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
      } finally {
        denied.mockRestore();
      }

      const moved = await downloads.copy(saved.id);
      expect(await readFile(before.path)).toEqual(await readFile(moved.path));
      await started.quit();
      const again = await app(dataDir);

      try {
        expect(await again.downloads.copy(saved.id)).toEqual(moved);
        await expect(stat(before.path)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await again.quit();
      }
    },
    LONG,
  );

  it(
    "deletes the committed destination while a disconnected source remains tracked for cleanup",
    async () => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;
      const old = await tempDir();
      await downloads.setFolder(old);

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const unplugged = old + "-offline";

      const disconnect = vi.spyOn(files, "rm").mockImplementationOnce(async () => {
        await files.rename(old, unplugged);
        throw new Error("disconnected");
      });

      try {
        expect((await downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
      } finally {
        disconnect.mockRestore();
      }

      await downloads.remove(saved.id);
      expect(await find(saved.id)).toBeUndefined();
      expect(await copyFolders(destination)).toEqual([]);
      await started.quit();
      await files.rename(unplugged, old);
      const again = await app(dataDir);

      try {
        expect(await copyFolders(old)).toEqual([]);
      } finally {
        await again.quit();
      }
    },
    LONG,
  );

  it.each([false, true])(
    "recovers an interrupted target after parent identity changes, respecting ownership (%s)",
    async (replaced) => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;
      await downloads.setFolder(await tempDir());

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const destination = join(dataDir, "downloads");
      await mkdir(destination, { recursive: true });
      await downloads.setFolder(destination);
      const failed = vi.spyOn(streams, "pipeline").mockRejectedValueOnce(new Error("copy failed"));

      const denied = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        if (String(path).startsWith(destination + "/")) throw new Error("locked");

        return actualFiles.rm(path, options);
      });

      try {
        expect((await downloads.bulk([saved.id], "move")).failed).toHaveLength(1);
      } finally {
        failed.mockRestore();
        denied.mockRestore();
      }

      await started.quit();
      const target = join(destination, (await readdir(destination))[0]!);

      if (replaced) await writeFile(join(target, ".mrstreamer-owner"), "unrelated owner");

      const statChanged = vi.spyOn(files, "stat").mockImplementation(async (...args) => {
        const result = await actualFiles.stat(...args);

        if (String(args[0]) === join(target, ".."))
          Object.defineProperty(result, "ino", { value: 123456789 });

        return result;
      });

      try {
        const again = await app(dataDir);

        try {
          await again.downloads.setFolder(await tempDir());
          expect((await again.downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
          await again.downloads.remove(saved.id);

          if (replaced)
            expect(await readFile(join(target, ".mrstreamer-owner"), "utf8")).toBe(
              "unrelated owner",
            );
          else await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
        } finally {
          await again.quit();
        }
      } finally {
        statChanged.mockRestore();
      }
    },
    LONG,
  );

  it(
    "treats a real symlink to the default root as the same destination",
    async () => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;
      const root = join(dataDir, "downloads");
      const backing = await tempDir();
      await rm(root, { recursive: true, force: true });
      await actualFiles.symlink(backing, root, "dir");

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const before = await downloads.copy(saved.id);
      await downloads.setFolder(backing);
      expect((await downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
      expect(await downloads.copy(saved.id)).toEqual(before);
      await started.quit();
    },
    LONG,
  );

  it(
    "Quit aborts an in-flight move and preserves the original across relaunch",
    async () => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const before = await downloads.copy(saved.id);
      await downloads.setFolder(await tempDir());
      const arrived = Promise.withResolvers<void>();

      const copying = vi.spyOn(streams, "pipeline").mockImplementationOnce(async (...args) => {
        arrived.resolve();
        const options = args.at(-1);

        if (
          !options ||
          !(options instanceof Object) ||
          !("signal" in options) ||
          !(options.signal instanceof AbortSignal)
        )
          throw new Error("Missing move cancellation signal");
        const signal = options.signal;

        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );

        return actualStreams.pipeline(...args);
      });

      const service = await started.runtime.runPromise(Downloads);
      const moving = Effect.runPromise(service.bulk([saved.id], "move"));

      try {
        await arrived.promise;
        await expect(downloads.remove(saved.id)).rejects.toBeDefined();
        expect((await downloads.bulk([saved.id], "move")).failed).toHaveLength(1);
        await started.quit();
        expect((await moving).failed).toMatchObject([
          { id: saved.id, error: { detail: "Move cancelled; original copy kept" } },
        ]);
      } finally {
        copying.mockRestore();
      }

      const again = await app(dataDir);
      expect(await again.downloads.copy(saved.id)).toEqual(before);
      expect(await readFile(before.path)).not.toHaveLength(0);
      await again.quit();
    },
    LONG,
  );

  it(
    "creates no untracked target when move intent cannot be saved",
    async () => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const before = await downloads.copy(saved.id);
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const database = new DatabaseSync(join(dataDir, "mrstreamer.db"));
      database.exec("begin immediate");

      try {
        expect((await downloads.bulk([saved.id], "move")).failed).toHaveLength(1);
        expect(await copyFolders(destination)).toEqual([]);
        expect(await downloads.copy(saved.id)).toEqual(before);
      } finally {
        database.exec("rollback");
        database.close();
      }
    },
    LONG,
  );

  it(
    "reports failed subscription cleanup without counting it as ended",
    async () => {
      const { downloads, provider, subscriptionId, find, dataDir } = await connected();
      const film = movie(provider, subscriptionId, "TEST | Two sound tracks");
      provider.stallMovieFile(film.id, 30_000, 60_000);
      const saved = await downloads.add(film.ref);
      await downloads.pause(saved.id);

      const denied = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        if (String(path) === join(dataDir, "downloads", saved.id))
          throw Object.assign(new Error("denied"), { code: "EACCES" });

        return actualFiles.rm(path, options);
      });

      try {
        await expect(downloads.subscriptionGone(subscriptionId)).rejects.toMatchObject({
          error: { kind: "unexpected" },
        });
        expect((await downloads.list()).ended).toBe(0);
        expect((await find(saved.id))?.status.kind).toBe("failed");
      } finally {
        denied.mockRestore();
      }

      await downloads.remove(saved.id);
      expect(await find(saved.id)).toBeUndefined();
    },
    LONG,
  );

  it(
    "selects a healthy folder while an older copy parent is disconnected",
    async () => {
      const { provider, subscriptionId, downloads, find } = await connected();
      const old = await tempDir();
      await downloads.setFolder(old);

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const before = await downloads.copy(saved.id);
      const unplugged = old + "-offline";
      await files.rename(old, unplugged);

      try {
        const healthy = await tempDir();
        await downloads.setFolder(healthy);
        expect((await downloads.folder()).path).toBe(healthy);
      } finally {
        await files.rename(unplugged, old);
      }

      expect(await downloads.copy(saved.id)).toEqual(before);
    },
    LONG,
  );

  it.each(["direct", "bulk"])(
    "publishes retained paused deletion failure through changes (%s)",
    async (mode) => {
      const { runtime, provider, subscriptionId, downloads, find, dataDir } = await connected();
      const film = movie(provider, subscriptionId, "TEST | Two sound tracks");
      provider.stallMovieFile(film.id, 30_000, 60_000);
      const saved = await downloads.add(film.ref);
      await downloads.pause(saved.id);
      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("paused"));
      const told = await collect(runtime, downloads.changes);
      await vi.waitFor(() =>
        expect(told.at(-1)?.items.find((item) => item.id === saved.id)?.status.kind).toBe("paused"),
      );

      const denied = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        if (String(path).endsWith(saved.id))
          throw Object.assign(new Error("denied"), { code: "EACCES" });

        return actualFiles.rm(path, options);
      });

      const lock = mode === "bulk" ? new DatabaseSync(join(dataDir, "mrstreamer.db")) : null;
      lock?.exec("begin immediate");

      try {
        if (mode === "direct") await expect(downloads.remove(saved.id)).rejects.toBeDefined();
        else expect((await downloads.bulk([saved.id], "remove")).failed).toHaveLength(1);
        await vi.waitFor(() =>
          expect(told.at(-1)?.items.find((item) => item.id === saved.id)?.status.kind).toBe(
            "failed",
          ),
        );
      } finally {
        lock?.exec("rollback");
        lock?.close();
        denied.mockRestore();
      }
    },
    LONG,
  );

  it("reports bulk deletion failures and only removes explicitly selected copies", async () => {
    const { provider, subscriptionId, downloads, find } = await connected();

    const first = await downloads.add(
      movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
    );

    const second = await downloads.add(episode(provider, subscriptionId).ref);
    await vi.waitFor(
      async () => {
        expect((await find(first.id))?.status.kind).toBe("complete");
        expect((await find(second.id))?.status.kind).toBe("complete");
      },
      { timeout: LONG },
    );
    await downloads.recordProgress(second.id, 3, 10);
    const original = actualFiles.rm;

    const denied = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
      if (String(path).endsWith(first.id)) throw new Error("Read-only disk");

      return original(path, options);
    });

    try {
      const failed = await downloads.bulk([first.id], "remove");
      expect(failed.succeeded).toEqual([]);
      expect(failed.failed.map((each) => each.id)).toEqual([first.id]);
      expect((await find(first.id))?.status.kind).toBe("complete");
    } finally {
      denied.mockRestore();
    }

    expect((await downloads.bulk([first.id, first.id], "remove")).succeeded).toEqual([first.id]);
    expect(await find(first.id)).toBeUndefined();
    expect((await find(second.id))?.progress).toEqual({ position: 3, duration: 10 });
    expect(await downloads.copy(second.id)).toMatchObject({ id: second.id });
  });

  it(
    "keeps a copy moved back to the default folder across relaunch",
    async () => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;
      await downloads.setFolder(await tempDir());

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      await mkdir(join(dataDir, "downloads"), { recursive: true });
      await downloads.setFolder(join(dataDir, "downloads"));
      expect((await downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
      const moved = await downloads.copy(saved.id);
      const bytes = await readFile(moved.path);
      await started.quit();
      const again = await app(dataDir);

      try {
        expect(await again.downloads.copy(saved.id)).toEqual(moved);
        expect(await readFile(moved.path)).toEqual(bytes);
      } finally {
        await again.quit();
      }
    },
    LONG,
  );

  it("moves the exact copy with details, artwork and private progress across relaunch", async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find, dataDir } = started;
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    const saved = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await downloads.recordProgress(saved.id, 3, 10);
    await vi.waitFor(async () => expect((await find(saved.id))?.posterUrl).not.toBeNull());
    const before = await find(saved.id);
    const destination = await tempDir();
    await downloads.setFolder(destination);
    expect(await downloads.bulk([saved.id], "move")).toEqual({ succeeded: [saved.id], failed: [] });
    expect(await find(saved.id)).toEqual(before);
    const copy = await downloads.copy(saved.id);
    expect(copy.path.startsWith(destination + "/")).toBe(true);
    expect(digest(await readFile(copy.path))).toBe(digest(film.bytes));
    const played = await started.playback.openCopy(copy, DECODERS);
    expect(played.subtitles.length).toBeGreaterThan(0);
    expect(played.progress).toEqual({ position: 3, duration: 10 });
    await started.quit();
    const again = await app(dataDir);
    expect(await again.find(saved.id)).toEqual(before);
    expect((await again.downloads.copy(saved.id)).path).toBe(copy.path);
    const artwork = await again.downloads.artwork(saved.id, "poster");
    expect(await readFile(artwork!.path)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await again.quit();
  });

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
        const provider = await fakeProvider({ maxConnections: 1, longSeries: true });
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

      // Slow, not silent: three quarters of a minute in all, while another says nothing.
      for (let part = 0; part < 3; part++) {
        await slow!.send("part ");
        await vi.advanceTimersByTimeAsync(15_000);
      }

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
        await vi.waitFor(() => expect(writing.length).toBeGreaterThan(1));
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
        const quitting = quit();
        await vi.waitFor(() => expect(provider.activeStreams()).toBe(0));
        await quitting;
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
        const provider = await fakeProvider({ maxConnections: 1, slotReleaseMs: 50 });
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

  it("keeps the selected folder across relaunch and rejects missing folders", async () => {
    const first = await connected();
    const { dataDir, provider, subscriptionId } = first;
    const destination = await tempDir();
    await expect(first.downloads.setFolder(join(destination, "missing"))).rejects.toBeDefined();
    await first.downloads.setFolder(destination);
    expect((await first.downloads.folder()).path).toBe(destination);

    const saved = await first.downloads.add(
      movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
    );

    await vi.waitFor(
      async () => expect((await first.find(saved.id))?.status.kind).toBe("complete"),
      { timeout: LONG },
    );
    expect((await first.downloads.copy(saved.id)).path).toBe(
      join(destination, saved.id, "media.mkv"),
    );
    await first.quit();
    const again = await app(dataDir);
    expect((await again.downloads.folder()).path).toBe(destination);
    await again.quit();
  });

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

    const otherProvider = await fakeProvider();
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
    const otherProvider = await fakeProvider();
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
    const provider = await fakeProvider({ maxConnections: 1, slotReleaseMs: 50 });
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
    const done = await downloads.add(film.ref);
    await vi.waitFor(() => expect(told.at(-1)?.items[0]?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    // Nothing more to tell of, so no later list of the finished copy can be what finds it gone.
    await new Promise((resolve) => setTimeout(resolve, 600));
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
    await downloads.recordProgress(done.id, 3, 20);
    // The list telling of that progress has the copy, and waits for the disk's free space.
    await held.promise;
    await downloads.remove(done.id);
    // Time for a later list to be told first, were one made meanwhile.
    await new Promise((resolve) => setTimeout(resolve, 600));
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

    const other = await fakeProvider({ maxConnections: 1, slotReleaseMs: 50 });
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
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(host.asked(FILM)).toBe(files);
      expect(await readdir(join(dataDir, "downloads"))).toEqual([]);

      // Queued again and quit while it is looked up: the next start finishes it.
      const again = await second.downloads.add(ref);
      await vi.waitFor(
        async () => expect((await second.find(again.id))?.status.kind).toBe("complete"),
        { timeout: LONG },
      );
      expect(digest(await copyOf(dataDir, again.id))).toBe(digest(host.film));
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

describe.skipIf(!hasTools)("the queue", () => {
  /** How main lists the downloads now: each one's id and how it stands, in its order. */
  const standing = async (downloads: Awaited<ReturnType<typeof app>>["downloads"]) =>
    (await downloads.list()).items.map((item) => [item.id, item.status.kind]);

  const quiet = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
    if (earlier)
      await started.downloads.add(movie(started.provider, started.subscriptionId, earlier).ref);
    const id = (await started.downloads.add(film.ref)).id;
    queued.resolve();
    await vi.waitFor(
      async () => expect((await started.find(id))?.status).toMatchObject({ received: 200_000 }),
      { timeout: LONG },
    );
    await written(started.dataDir, id, 200_000);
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
    // Nothing takes it again: not the queue, nor the next start.
    await quiet(1000);
    expect(provider.fileRequests()).toBe(asked);
    await quit();
    const again = await app(dataDir);
    await quiet(1000);
    expect((await again.find(queued.id))?.status).toEqual(paused);
    expect(provider.fileRequests()).toBe(asked);
    expect(provider.fileBytes()).toBe(sent);

    // Resumed, it goes on from the partial file, which the provider proves is of the same file.
    provider.stallMovieFile(film.id, Number.MAX_SAFE_INTEGER, 0);
    await again.downloads.resume(queued.id);
    await vi.waitFor(
      async () => expect((await again.find(queued.id))?.status.kind).toBe("complete"),
      { timeout: LONG },
    );
    expect(digest(await copyOf(dataDir, queued.id))).toBe(digest(film.bytes));
    expect(provider.fileBytes() - sent).toBe(film.bytes.length - 200_000);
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
    await quiet(500);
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
    await downloads.pause(queued.id);
    const replacement = fixture("title-long-subs.mkv");
    provider.replaceMovieFile(film.id, replacement);
    provider.stallMovieFile(film.id, 30_000, 1500);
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
    // Another copy of the app holds the database's write lock past the second the app waits.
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
    const { provider, dataDir, find, quit, film, id } = await pausedUnkept();
    expect((await find(id))?.status.kind).toBe("failed");
    await quit();
    const again = await app(dataDir);
    await quiet(500);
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

    const other = await fakeProvider({ maxConnections: 1, slotReleaseMs: 50 });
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

    const other = await fakeProvider({ maxConnections: 1, slotReleaseMs: 50 });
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
    const elsewhere = await fakeProvider({ maxConnections: 1, second: true });
    const saved = await subscriptions.add(demoLogin(elsewhere));
    await onDemand.refresh(saved.id);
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

it(
  "refuses to drop a missing copy on an unplugged chosen drive and deletes it once reconnected",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find } = started;
    const external = await tempDir();
    await downloads.setFolder(external);

    const saved = await downloads.add(
      movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
    );

    await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });

    const unplugged = external + "-unplugged";
    await files.rename(external, unplugged);

    try {
      expect((await find(saved.id))?.status.kind).toBe("missing");

      await expect(downloads.remove(saved.id)).rejects.toMatchObject({
        error: {
          kind: "unexpected",
          detail: "Download folder unavailable. Reconnect it and try again.",
        },
      });

      // Recreate an empty mount directory at the same path (simulating an unmounted POSIX mount
      // point or a reused Windows drive letter): deletion must still be refused.
      await mkdir(external, { recursive: true });
      await expect(downloads.remove(saved.id)).rejects.toMatchObject({
        error: {
          kind: "unexpected",
          detail: "Download folder unavailable. Reconnect it and try again.",
        },
      });

      // Even a different `.mrstreamer-storage` marker on a replacement drive must be refused.
      await writeFile(join(external, ".mrstreamer-storage"), randomUUID());

      expect(await downloads.bulk([saved.id], "remove")).toEqual({
        succeeded: [],
        failed: [
          {
            id: saved.id,
            error: {
              kind: "unexpected",
              detail: "Download folder unavailable. Reconnect it and try again.",
            },
          },
        ],
      });

      // Row stays tracked while the drive is unplugged.
      expect((await find(saved.id))?.status.kind).toBe("missing");
    } finally {
      await rm(external, { recursive: true, force: true });
      await files.rename(unplugged, external);
    }

    // Reconnected: the copy is back, and deleting now removes both the files on disk and the row.
    expect((await find(saved.id))?.status.kind).toBe("complete");
    await downloads.remove(saved.id);
    expect(await find(saved.id)).toBeUndefined();
    expect(await copyFolders(external)).toEqual([]);

    // When the chosen drive IS connected and only the copy's own folder was removed, Delete still cleans up the row.
    const second = await downloads.add(
      movie(provider, subscriptionId, "TEST | Index at the end").ref,
    );

    await vi.waitFor(async () => expect((await find(second.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await rm(join(external, second.id), { recursive: true, force: true });
    expect((await find(second.id))?.status.kind).toBe("missing");
    await downloads.remove(second.id);
    expect(await find(second.id)).toBeUndefined();

    await started.quit();
  },
  LONG,
);

it(
  "defers unfinished download folder cleanup during subscription removal when a chosen drive is unplugged",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, roster, subscriptions, find, dataDir } = started;
    const external = await tempDir();
    await downloads.setFolder(external);
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks");
    provider.stallMovieFile(film.id, 30_000, 60_000);
    const queued = await downloads.add(film.ref);
    await vi.waitFor(
      async () =>
        expect((await find(queued.id))?.status).toMatchObject({
          kind: "transferring",
          received: 30_000,
        }),
      { timeout: LONG },
    );
    await downloads.pause(queued.id);
    expect((await find(queued.id))?.status.kind).toBe("paused");
    expect(await copyFolders(external)).toEqual([queued.id]);

    const unplugged = external + "-unplugged";
    await files.rename(external, unplugged);
    // Simulate a surviving empty mount point at the unplugged path.
    await mkdir(external, { recursive: true });

    try {
      await roster.remove(subscriptionId, false);
      expect(await subscriptions.list()).toEqual([]);
      expect((await downloads.list()).items).toEqual([]);
    } finally {
      await started.quit();
      await rm(external, { recursive: true, force: true });
      await files.rename(unplugged, external);
    }

    // Reconnected on relaunch: the deferred partial folder is swept automatically.
    const again = await app(dataDir);

    try {
      expect((await again.downloads.list()).items).toEqual([]);
      expect(await copyFolders(external)).toEqual([]);
    } finally {
      await again.quit();
    }
  },
  LONG,
);

it(
  "keeps startup completion recovery pending on a transient stat error without redownloading over the copy",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find, dataDir } = started;
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await started.quit();

    // Simulate a crash after renaming media.mp4 into place, before writing state: "complete".
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      const row = db.prepare("select record from downloads where id = ?").get(done.id);
      const parsed = arkType({ "[string]": JsonValue }).assert(JSON.parse(String(row?.["record"])));
      const { completedAt: _completedAt, ...rest } = parsed;
      db.prepare("update downloads set record = ? where id = ?").run(
        JSON.stringify({ ...rest, state: "queued", completedAt: null, size: film.bytes.length }),
        done.id,
      );
    } finally {
      db.close();
    }

    const beforeRequests = provider.fileRequests();

    const broken = await app(dataDir, {
      ...fileDisk,
      size: async (path) => {
        if (path.endsWith("media.mp4")) {
          throw Object.assign(new Error("transient EIO"), { code: "EIO" });
        }

        return fileDisk.size(path);
      },
    });

    try {
      await expect(broken.downloads.list()).rejects.toMatchObject({
        error: { kind: "unexpected" },
      });
      // Queue stays halted; no redownload overwrites the recovered copy.
      expect(provider.fileRequests()).toBe(beforeRequests);
      expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
    } finally {
      await broken.quit();
    }

    // Next healthy restart completes recovery without touching the provider.
    const recovered = await app(dataDir);

    try {
      expect((await recovered.find(done.id))?.status.kind).toBe("complete");
      expect(provider.fileRequests()).toBe(beforeRequests);
      expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
    } finally {
      await recovered.quit();
    }
  },
  LONG,
);

it(
  "does not mint markers on an empty mount at launch or relocate, and captures the real marker after reconnecting",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find, dataDir } = started;

    // Keep one copy in the default root so we can test relocate against an empty mount point.
    const firstFilm = movie(provider, subscriptionId, "TEST | Index at the end");
    const inDefault = await downloads.add(firstFilm.ref);
    await vi.waitFor(async () => expect((await find(inDefault.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });

    const external = await tempDir();
    await downloads.setFolder(external);
    await started.quit();

    // Unplug the chosen drive and leave an empty mount directory at its path before launch.
    const unplugged = external + "-unplugged";
    await files.rename(external, unplugged);
    await mkdir(external, { recursive: true });

    const launched = await app(dataDir);

    try {
      // Startup must NOT mint `.mrstreamer-storage` inside the empty mount directory.
      expect(await readdir(external)).toEqual([]);

      // Moving a copy onto the unmarked empty mount must refuse and still leave it untouched.
      expect(await launched.downloads.bulk([inDefault.id], "move")).toEqual({
        succeeded: [],
        failed: [
          {
            id: inDefault.id,
            error: { kind: "unexpected", detail: "Destination unavailable" },
          },
        ],
      });
      expect(await readdir(external)).toEqual([]);

      // Reconnect the real chosen drive, then add a new download and delete it cleanly.
      await rm(external, { recursive: true, force: true });
      await files.rename(unplugged, external);

      const secondFilm = movie(provider, subscriptionId, "TEST | Two sound tracks");
      const added = await launched.downloads.add(secondFilm.ref);
      await vi.waitFor(
        async () => expect((await launched.find(added.id))?.status.kind).toBe("complete"),
        { timeout: LONG },
      );

      // Unplugging again with an empty mount proves the newly added download captured the real marker.
      await files.rename(external, unplugged);
      await mkdir(external, { recursive: true });

      try {
        await expect(launched.downloads.remove(added.id)).rejects.toMatchObject({
          error: {
            kind: "unexpected",
            detail: "Download folder unavailable. Reconnect it and try again.",
          },
        });
      } finally {
        await rm(external, { recursive: true, force: true });
        await files.rename(unplugged, external);
      }

      await launched.downloads.remove(added.id);
      expect(await launched.find(added.id)).toBeUndefined();
      expect(await copyFolders(external)).toEqual([]);
    } finally {
      await launched.quit();
    }
  },
  LONG,
);

it(
  "treats EACCES on a chosen folder or its marker as a retryable error rather than a disconnected drive",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, roster, subscriptions, find } = started;
    const external = await tempDir();
    await downloads.setFolder(external);

    const film = movie(provider, subscriptionId, "TEST | Two sound tracks");
    provider.stallMovieFile(film.id, 30_000, 60_000);
    const queued = await downloads.add(film.ref);
    await vi.waitFor(
      async () =>
        expect((await find(queued.id))?.status).toMatchObject({
          kind: "transferring",
          received: 30_000,
        }),
      { timeout: LONG },
    );
    await downloads.pause(queued.id);

    // EACCES while reading `.mrstreamer-storage` must fail both remove and roster.remove (never defer/succeed).
    const markerDenied = vi.spyOn(files, "readFile").mockImplementation(async (path, options) => {
      if (String(path) === join(external, ".mrstreamer-storage")) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }

      return actualFiles.readFile(path, options);
    });

    try {
      await expect(downloads.remove(queued.id)).rejects.toMatchObject({
        error: {
          kind: "unexpected",
          detail: "The downloads folder can't be written. Retry, or check the disk.",
        },
      });
      await expect(roster.remove(subscriptionId, false)).rejects.toMatchObject({
        error: {
          kind: "unexpected",
          detail: "The downloads folder can't be written. Retry, or check the disk.",
        },
      });
      expect(await subscriptions.list()).toHaveLength(1);
      expect((await find(queued.id))?.status.kind).toBe("failed");
    } finally {
      markerDenied.mockRestore();
    }

    // Once EACCES clears, retrying subscription removal deletes both the partial folder and login.
    await roster.remove(subscriptionId, false);
    expect(await subscriptions.list()).toEqual([]);
    expect((await downloads.list()).items).toEqual([]);
    expect(await copyFolders(external)).toEqual([]);
    await started.quit();
  },
  LONG,
);

it(
  "holds back only the chosen-folder record on a transient startup stat error without locking Downloads or blocking roster.remove",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find, dataDir } = started;
    const external = await tempDir();
    await downloads.setFolder(external);

    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await started.quit();

    // Simulate a crash after renaming media.mp4 on the chosen drive, before writing state: "complete".
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      const row = db.prepare("select record from downloads where id = ?").get(done.id);
      const parsed = arkType({ "[string]": JsonValue }).assert(JSON.parse(String(row?.["record"])));
      const { completedAt: _completedAt, ...rest } = parsed;
      db.prepare("update downloads set record = ? where id = ?").run(
        JSON.stringify({ ...rest, state: "queued", completedAt: null, size: film.bytes.length }),
        done.id,
      );
    } finally {
      db.close();
    }

    const beforeRequests = provider.fileRequests();

    const degraded = await app(dataDir, {
      ...fileDisk,
      size: async (path) => {
        if (path.startsWith(external)) {
          throw Object.assign(new Error("stale NFS handle"), { code: "ESTALE" });
        }

        return fileDisk.size(path);
      },
    });

    try {
      // Downloads stays usable; only the chosen-folder record is held failed and not redownloaded.
      const listed = await degraded.downloads.list();
      expect(listed.items).toMatchObject([{ id: done.id, status: { kind: "failed" } }]);
      expect(provider.fileRequests()).toBe(beforeRequests);
      expect(digest(await readFile(join(external, done.id, "media.mp4")))).toBe(digest(film.bytes));

      // Removing the subscription still works even while that chosen-folder record failed startup stat.
      await degraded.roster.remove(subscriptionId, false);
      expect(await degraded.subscriptions.list()).toEqual([]);
      expect((await degraded.downloads.list()).items).toEqual([]);
      expect(await copyFolders(external)).toEqual([]);
    } finally {
      await degraded.quit();
    }
  },
  LONG,
);

it(
  "backfills `.mrstreamer-storage` onto legacy unmarked chosen-folder records once seen on disk at launch",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find, dataDir } = started;
    const external = await tempDir();
    await downloads.setFolder(external);

    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await started.quit();

    // Simulate a legacy pre-marker record and folder: strip directoryMark and remove `.mrstreamer-storage`.
    await rm(join(external, ".mrstreamer-storage"), { force: true });
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      const row = db.prepare("select record from downloads where id = ?").get(done.id);
      const parsed = arkType({ "[string]": JsonValue }).assert(JSON.parse(String(row?.["record"])));
      const { directoryMark: _stripped, ...legacy } = parsed;
      db.prepare("update downloads set record = ? where id = ?").run(
        JSON.stringify(legacy),
        done.id,
      );
    } finally {
      db.close();
    }

    // Launching with the real drive connected backfills the marker onto both disk and the record.
    const upgraded = await app(dataDir);

    try {
      expect((await upgraded.find(done.id))?.status.kind).toBe("complete");
      expect(await readFile(join(external, ".mrstreamer-storage"), "utf8")).not.toEqual("");

      // Now an empty mount directory at the unplugged path refuses deletion.
      const unplugged = external + "-unplugged";
      await files.rename(external, unplugged);
      await mkdir(external, { recursive: true });

      try {
        await expect(upgraded.downloads.remove(done.id)).rejects.toMatchObject({
          error: {
            kind: "unexpected",
            detail: "Download folder unavailable. Reconnect it and try again.",
          },
        });
      } finally {
        await rm(external, { recursive: true, force: true });
        await files.rename(unplugged, external);
      }

      await upgraded.downloads.remove(done.id);
      expect(await upgraded.find(done.id)).toBeUndefined();
      expect(await copyFolders(external)).toEqual([]);
    } finally {
      await upgraded.quit();
    }
  },
  LONG,
);

it(
  "prefers stored chosen-folder identity over a replacement drive marker at startup and refuses relocate",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find, dataDir } = started;

    const firstFilm = movie(provider, subscriptionId, "TEST | Index at the end");
    const inDefault = await downloads.add(firstFilm.ref);
    await vi.waitFor(async () => expect((await find(inDefault.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });

    const external = await tempDir();
    await downloads.setFolder(external);
    const secondFilm = movie(provider, subscriptionId, "TEST | Two sound tracks");
    const onExternal = await downloads.add(secondFilm.ref);
    await vi.waitFor(
      async () => expect((await find(onExternal.id))?.status.kind).toBe("complete"),
      { timeout: LONG },
    );
    await started.quit();

    // Mount a replacement drive with a different `.mrstreamer-storage` marker at `external` BEFORE launch.
    const originalDrive = external + "-original";
    await files.rename(external, originalDrive);
    await mkdir(external, { recursive: true });
    await writeFile(join(external, ".mrstreamer-storage"), randomUUID());

    const launched = await app(dataDir);

    try {
      expect(await launched.downloads.bulk([inDefault.id], "move")).toEqual({
        succeeded: [],
        failed: [
          {
            id: inDefault.id,
            error: { kind: "unexpected", detail: "Destination unavailable" },
          },
        ],
      });
      expect(await copyFolders(external)).toEqual([]);
      expect(digest(await copyOf(dataDir, inDefault.id))).toBe(digest(firstFilm.bytes));
    } finally {
      await launched.quit();
      await rm(external, { recursive: true, force: true });
      await files.rename(originalDrive, external);
    }
  },
  LONG,
);

it(
  "deduplicates concurrent adds for the same title when reading a chosen folder marker",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads } = started;
    const external = await tempDir();
    await downloads.setFolder(external);

    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const firstRead = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    let markerReads = 0;

    const slowMarker = vi.spyOn(files, "readFile").mockImplementation(async (path, options) => {
      if (String(path) === join(external, ".mrstreamer-storage")) {
        markerReads++;

        if (markerReads === 1) {
          firstRead.resolve();
          await releaseRead.promise;
        }
      }

      return actualFiles.readFile(path, options);
    });

    try {
      const firstAdd = downloads.add(film.ref);
      await firstRead.promise;
      const secondAdd = downloads.add(film.ref);
      releaseRead.resolve();
      const [first, second] = await Promise.all([firstAdd, secondAdd]);
      expect(first.id).toBe(second.id);
      expect((await downloads.list()).items).toHaveLength(1);
    } finally {
      slowMarker.mockRestore();
      await started.quit();
    }
  },
  LONG,
);

it(
  "does not resurrect a download removed concurrently while retry checks media size",
  async () => {
    let failTransfer = true;
    const sizeStarted = Promise.withResolvers<void>();
    const releaseSize = Promise.withResolvers<void>();
    let holdMediaSize = false;

    const disk: Disk = {
      ...fileDisk,
      size: async (path) => {
        if (holdMediaSize && path.endsWith("media.mp4")) {
          holdMediaSize = false;
          sizeStarted.resolve();
          await releaseSize.promise;
        }

        return fileDisk.size(path);
      },
      write: (path, start) => {
        if (failTransfer) {
          failTransfer = false;

          return new Writable({
            write(_chunk, _enc, done) {
              done(Object.assign(new Error("transient EIO"), { code: "EIO" }));
            },
          });
        }

        return fileDisk.write(path, start);
      },
    };

    const started = await connected({}, disk);
    const { provider, subscriptionId, downloads, find } = started;
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const failed = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(failed.id))?.status.kind).toBe("failed"), {
      timeout: LONG,
    });

    holdMediaSize = true;
    const retrying = downloads.retry(failed.id);
    await sizeStarted.promise;
    const removing = downloads.remove(failed.id);
    const settled = Promise.allSettled([retrying, removing]);
    releaseSize.resolve();

    const [retried, removed] = await settled;
    expect(removed.status).toBe("fulfilled");
    expect(retried.status).toBe("rejected");
    expect(retried.status === "rejected" ? retried.reason : null).toMatchObject({
      error: { kind: "unexpected" },
    });
    expect(await find(failed.id)).toBeUndefined();
    expect((await downloads.list()).items).toEqual([]);
    await started.quit();
  },
  LONG,
);
