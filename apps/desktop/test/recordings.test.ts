// Recordings through the real main runtime: the fake provider at the HTTP boundary, its live
// fixtures captured to a temporary data folder, and ffprobe and the app's own copy playback for
// what was written. Schedules, a running recording's index and retention have files beside this one.
import { type as arkType } from "arktype";
import { DatabaseSync, constants as sqlite } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createServer, get as httpGet, type IncomingMessage } from "node:http";
import {
  chmod,
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import * as fs from "node:fs/promises";
import type { Writable } from "node:stream";
import type { RecordingPlan } from "@mrstreamer/contracts/recordings";
import { DEFAULT_SUBTITLE_TIMING } from "@mrstreamer/contracts/online-subtitles";
import { ownedId } from "@mrstreamer/contracts/subscription";
import { streamsToPlay } from "@mrstreamer/core/catalogue/variants";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Effect, Stream } from "effect";
import { installingOnceStopsKept } from "../src/main/recordings/restart.ts";
import { readRecordings } from "../src/main/recordings/store.ts";
import { mainLayer } from "../src/main/runtime.ts";
import { Library } from "../src/main/services/library.ts";
import { Playback } from "../src/main/services/playback.ts";
import { Recordings } from "../src/main/services/recordings.ts";
import { ProfileSessions } from "../src/main/services/profiles.ts";
import { Roster } from "../src/main/services/roster.ts";
import { Subscriptions } from "../src/main/services/subscription.ts";
import { Updates } from "../src/main/services/updates.ts";
import { startFakeHls } from "./fake-hls.ts";
import { fixture, liveStreams, type FakeProviderOptions } from "./fake-provider.ts";
import { subtitlesOfCopy } from "../src/main/platform/saved-subtitles.ts";
import {
  collect,
  demoLogin,
  fakeProvider,
  promised,
  runtimeFor,
  tempDir,
  testConfig,
} from "./support.ts";
import {
  hasTools,
  TRACKS,
  app,
  connected,
  until,
  movableClock,
  pausedNow,
  written,
  atOnce,
  allClosed,
  fileOf,
  leftBehind,
  probe,
  decodes,
  GUIDED,
  TRACKS_FIXTURE,
  reading,
} from "./recordings-app.ts";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
}));

/** A release the update sources offer. */
const RELEASE = {
  version: { major: 0, minor: 3, patch: 0, nightly: null },
  feedUrl: "https://example.test/download/v0.3.0",
  notes: "",
  page: "https://example.test/releases/v0.3.0",
};

/** Apply a real SQLite authorization rule until restored or the test finishes. */
function authorizeSqlite(authorize: NonNullable<Parameters<DatabaseSync["setAuthorizer"]>[0]>) {
  const connections = new Set<DatabaseSync>();
  const prepare = DatabaseSync.prototype.prepare;

  const adapter = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
    this: DatabaseSync,
    sql: string,
  ) {
    connections.add(this);
    this.setAuthorizer(authorize);

    return prepare.call(this, sql);
  });

  let restored = false;

  const restore = () => {
    if (restored) return;
    restored = true;
    adapter.mockRestore();

    for (const db of connections) if (db.isOpen) db.setAuthorizer(null);
  };

  onTestFinished(restore);

  return restore;
}

/**
 * Expects `run` to fail as SQLite refuses its write of anyone's progress in a copy, at once: what a
 * database locked by another process refuses only after the second the app gives it.
 */
async function refusedProgress<A>(run: () => Promise<A>) {
  const restore = authorizeSqlite((action, table) =>
    table === "profile_copy_progress" &&
    (action === sqlite.SQLITE_INSERT || action === sqlite.SQLITE_UPDATE)
      ? sqlite.SQLITE_DENY
      : sqlite.SQLITE_OK,
  );

  try {
    await expect(run()).rejects.toMatchObject({ error: { kind: "unexpected" } });
  } finally {
    restore();
  }
}

/** How many pictures ffmpeg decodes from the file. */
function decodedFrames(path: string): number {
  const result = spawnSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-count_frames",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=nb_read_frames",
      "-of",
      "csv=p=0",
      path,
    ],
    { encoding: "utf8" },
  );

  // Once per program that lists the picture.
  return Number.parseInt(result.stdout, 10) || 0;
}

/** A channel's recording sent again and again, a third of a second of it each tenth, without end. */
const looping: NonNullable<FakeProviderOptions["streams"]> = (source, out, signal) => {
  const recording = fixture(source.fixture ?? "h264-aac.mpegts");
  const step = Math.ceil(recording.length / 10);
  let offset = 0;

  const timer = setInterval(() => {
    out.write(recording.subarray(offset, offset + step));
    offset += step;

    if (offset >= recording.length) offset = 0;
  }, 100);

  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
};

/** The variant playlists Watch's multivariant playlist at `url` names, in its order. */
async function variantsOf(url: string): Promise<string[]> {
  const text = await (await fetch(url)).text();

  return text
    .split("\n")
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => new URL(line, url).href);
}

/** What Playback has told Watch of the quality it holds, as it says it. */
function heldQualities(runtime: Awaited<ReturnType<typeof app>>["runtime"]) {
  const told: { readonly sessionId: string; readonly variant: string | null }[] = [];
  runtime.runFork(
    Effect.gen(function* () {
      const playback = yield* Playback;
      yield* Stream.runForEach(playback.fixed, (each) => Effect.sync(() => void told.push(each)));
    }),
  );

  return async () => [...told];
}

/**
 * Plays an HLS session's playlist as hls.js does near the live edge: reads it over and over
 * and each of its last three segments not read yet, whole. `reaches` waits until it read `count`.
 */
function playing(url: string) {
  const read = new Set<number>();
  const stopped = new AbortController();

  const run = (async () => {
    while (!stopped.signal.aborted) {
      const answer = await fetch(url, { signal: stopped.signal }).catch(() => null);
      const text = answer?.ok ? await answer.text().catch(() => "") : "";
      const lines = text.split("\n");
      const sequence = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1] ?? 0);

      const segments = lines
        .filter((line) => line && !line.startsWith("#"))
        .map((address, index) => ({ address, sequence: sequence + index }));

      for (const segment of segments.slice(-3)) {
        if (read.has(segment.sequence) || stopped.signal.aborted) continue;

        const media = await fetch(new URL(segment.address, url), { signal: stopped.signal })
          .then((each) => each.arrayBuffer())
          .catch(() => null);

        if (media && media.byteLength > 0) read.add(segment.sequence);
      }

      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  })();

  const stop = async () => {
    stopped.abort();
    await run;
  };

  // Also when the test fails before it stops it.
  onTestFinished(stop);

  return {
    segments: () => read.size,
    reaches: async (count: number) =>
      expect(
        await until(
          async () => read.size,
          (size) => size >= count,
        ),
      ).toBeGreaterThanOrEqual(count),
    stop,
  };
}

describe.skipIf(!hasTools)("recordings", () => {
  it("records a live channel to its stop time with every track, and plays it back here", async () => {
    const clock = movableClock();

    const { provider, dataDir, channel, recordings, playback } = await connected({
      streams: atOnce,
    });

    const stop = Date.now() + 10_000;
    const answer = await recordings.start(channel(TRACKS), stop, {});
    expect(answer.kind).toBe("started");

    if (answer.kind !== "started") return;
    expect(answer.recording).toMatchObject({
      title: "Subtitles and two sound tracks",
      status: { kind: "recording" },
    });
    expect(provider.activeStreams()).toBe(1);
    await until(recordings.list, ([first]) => first?.bytes === fixture(TRACKS_FIXTURE).length);
    // It goes on to its stop time, and no further.
    await clock.passTo(stop - 1000);
    expect((await recordings.list())[0]?.status).toEqual({ kind: "recording" });
    await clock.passTo(stop);

    const [done] = await until(recordings.list, ([first]) => first?.status.kind !== "recording");
    expect(done?.status).toEqual({ kind: "complete" });
    expect(done?.ended).toBeGreaterThanOrEqual(stop);
    expect(provider.activeStreams()).toBe(0);
    const file = await fileOf(dataDir, done!);
    expect(file.name).toMatch(/^Subtitles and two sound tracks - \d{4}-\d\d-\d\d \d\d\.\d\d\.ts$/);
    expect(done?.bytes).toBe(file.size);
    // The packets as the provider sent them: no more than what it streamed.
    expect(file.size).toBeLessThanOrEqual(fixture(TRACKS_FIXTURE).length);
    expect(probe(file.path)).toEqual(["h264", "aac", "aac", "dvb_subtitle", "dvb_teletext"]);
    expect(decodes(file.path)).toBe(true);

    const copy = await recordings.copy(done!.id);
    const session = await playback.openCopy(copy!, ["h264", "aac"]);
    expect(session.audio).toHaveLength(2);
    expect(session.duration).toBeGreaterThan(0);
    const served = await fetch(session.url);
    expect(served.ok).toBe(true);
    await served.body?.cancel();
  });

  it("records the channel Watch plays from Watch's own request, and either stops without the other", async () => {
    const { provider, dataDir, channel, subscriptionId, recordings, playback } = await connected({
      slotReleaseMs: 300,
      streams: looping,
    });

    const watching = await playback.open(channel(TRACKS), ["h264", "aac"]);
    const player = reading(await fetch(watching.url));
    await player.next(16 * 1024);
    const asked = provider.streamRequests();
    const of = { channel: channel(TRACKS).id, variants: [channel(TRACKS).id] };
    expect(await recordings.connections(subscriptionId, of)).toEqual({
      limit: 1,
      uses: ["watch"],
      shares: true,
    });

    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    expect(await recordings.connections(subscriptionId)).toEqual({ limit: 1, uses: ["recording"] });
    // Watch plays on through the recording's start.
    await player.next(64 * 1024);

    // Watch stops: the recording goes on, on the same request.
    await playback.close(watching.sessionId);
    await player.closed;
    const growing = async () => (await recordings.list())[0]?.bytes ?? 0;
    const before = await growing();
    expect(await until(growing, (bytes) => bytes > before + 64 * 1024)).toBeGreaterThan(
      before + 64 * 1024,
    );
    expect(provider.activeStreams()).toBe(1);

    // Watch again joins it, though the recording holds the only connection.
    const again = await playback.open(channel(TRACKS), ["h264", "aac"]);
    const second = reading(await fetch(again.url));
    await second.next(16 * 1024);
    expect(provider.streamRequests()).toBe(asked);

    // The recording stops: Watch plays on.
    await recordings.stop(answer.recording.id);
    const watched = await second.next(160 * 1024);
    expect(provider.activeStreams()).toBe(1);
    expect(provider.streamRequests()).toBe(asked);

    // The last reader leaving ends the provider's request.
    await playback.close(again.sessionId);
    expect(await allClosed(provider)).toBe(true);

    const [done] = await recordings.list();
    expect(done?.status).toEqual({ kind: "stopped" });
    const file = await fileOf(dataDir, done!);
    expect(probe(file.path)).toEqual(["h264", "aac", "aac", "dvb_subtitle", "dvb_teletext"]);
    expect(decodes(file.path)).toBe(true);
    const joined = join(dataDir, "watched.ts");
    await writeFile(joined, watched);
    expect(decodedFrames(joined)).toBeGreaterThan(0);
  }, 30_000);

  it("takes no connection Watch holds on another channel, and keeps the one it holds from Watch", async () => {
    // The provider frees a closed stream's slot a moment after it closes, as real panels do.
    const { provider, channel, subscriptionId, recordings, playback } = await connected({
      slotReleaseMs: 300,
    });

    const watching = await playback.open(channel("TEST | H.264 + AAC"), ["h264", "aac"]);
    const player = await fetch(watching.url);
    await player.body?.getReader().read();
    expect(provider.activeStreams()).toBe(1);
    const before = provider.streamRequests();

    const busy = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});
    expect(busy).toEqual({ kind: "busy", connections: { limit: 1, uses: ["watch"] } });
    expect(provider.streamRequests()).toBe(before);
    expect(await recordings.list()).toEqual([]);

    // Chosen by the viewer: what plays stops first, and the recording takes its connection.
    const started = await recordings.start(channel(TRACKS), Date.now() + 60_000, {
      stopPlaying: true,
    });

    expect(started.kind).toBe("started");
    expect(await playback.playing(watching.sessionId)).toBeNull();
    await expect(
      playback.open(channel("TEST | H.264 + AAC"), ["h264", "aac"]),
    ).rejects.toMatchObject({
      error: { kind: "recording-holds" },
    });
    expect(await recordings.connections(subscriptionId)).toEqual({ limit: 1, uses: ["recording"] });
    expect((await recordings.list())[0]?.status).toEqual({ kind: "recording" });
  });

  it("records beside Watch where the account allows two connections", async () => {
    const { channel, subscriptionId, recordings, playback } = await connected({
      maxConnections: 2,
    });

    await playback.open(channel(TRACKS), ["h264", "aac"]);
    expect(await recordings.connections(subscriptionId)).toEqual({ limit: 2, uses: ["watch"] });
    const started = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});
    expect(started.kind).toBe("started");
    // Watching goes on, and moves to another channel of the subscription.
    await playback.open(channel("TEST | H.264 + AAC"), ["h264", "aac"]);
    expect((await recordings.connections(subscriptionId)).uses.toSorted()).toEqual([
      "recording",
      "watch",
    ]);
  });

  it.each([
    { admitted: 1, now: 2, watch: "opens" },
    { admitted: 2, now: 1, watch: "is refused" },
  ])(
    "holds Watch to the account's current limit: admitted under $admitted, now $now, Watch $watch",
    async ({ admitted, now, watch }) => {
      // The provider takes two; its login answer says what `limit` says, as a changed plan would.
      const provider = await fakeProvider({ live: true, maxConnections: 2, slotReleaseMs: 0 });
      let limit = admitted;

      const host = createServer(async (request, response) => {
        const url = new URL(request.url ?? "/", provider.url);

        if (url.pathname !== "/player_api.php" || url.searchParams.has("action")) {
          response.writeHead(307, { Location: url.href }).end();

          return;
        }

        const answer = (await (await fetch(url)).json()) as { user_info: object };
        const user_info = { ...answer.user_info, max_connections: String(limit) };
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ ...answer, user_info }));
      });

      await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
      onTestFinished(() => {
        host.closeAllConnections();
        host.close();
      });
      const address = host.address();

      if (!address || arkType.keywords.string.root.allows(address)) throw new Error("No address");
      const { subscriptions, library, recordings, playback } = await app(await tempDir());

      const { id: subscriptionId } = await subscriptions.add({
        ...demoLogin(provider),
        server: `http://127.0.0.1:${address.port}`,
      });

      await library.refresh(subscriptionId);
      const found = provider.catalogue.channels.find((each) => each.name === TRACKS)!;
      const channel = { subscriptionId, id: String(found.streamId) };
      expect((await recordings.start(channel, Date.now() + 60_000, {})).kind).toBe("started");

      limit = now;
      await subscriptions.recheck(subscriptionId);
      expect(await recordings.connections(subscriptionId)).toEqual({
        limit: now,
        uses: ["recording"],
      });
      // Another channel: one the recording reads would share its connection.
      const other = provider.catalogue.channels.find((each) => each.name === "TEST | H.264 + AAC")!;

      const opening = playback.open({ subscriptionId, id: String(other.streamId) }, [
        "h264",
        "aac",
      ]);

      if (watch === "opens") await expect(opening).resolves.toBeTruthy();
      else await expect(opening).rejects.toMatchObject({ error: { kind: "recording-holds" } });
    },
  );

  it("stops once its request ended and its file closed, keeping what it captured", async () => {
    const { provider, dataDir, channel, subscriptionId, recordings } = await connected({
      streams: atOnce,
    });

    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    const sent = fixture(TRACKS_FIXTURE).length;
    const [capturing] = await until(recordings.list, ([first]) => first?.bytes === sent);
    expect(capturing).toMatchObject({ status: { kind: "recording" }, bytes: sent });

    await recordings.stop(answer.recording.id);
    // Answered once the provider's request ended. The provider frees its slot as it hears the
    // close, which writing down how it ended gives it the turns for.
    await new Promise((resolve) => setImmediate(resolve));
    expect(provider.activeStreams()).toBe(0);
    expect(await recordings.connections(subscriptionId)).toEqual({ limit: 1, uses: [] });
    const [stopped] = await recordings.list();
    expect(stopped?.status).toEqual({ kind: "stopped" });
    const file = await fileOf(dataDir, stopped!);
    expect(stopped?.bytes).toBe(file.size);
    expect(decodes(file.path)).toBe(true);
  });

  it("stops with its subscription, before its login goes", async () => {
    const { provider, channel, subscriptionId, recordings, roster } = await connected();
    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    await until(recordings.list, ([first]) => (first?.bytes ?? 0) > 0);
    await roster.remove(subscriptionId, false);
    // As in the stop above: the removal's own writes give the provider the turns to hear it.
    expect(provider.activeStreams()).toBe(0);
    expect((await recordings.list())[0]?.status).toEqual({ kind: "stopped" });
  });

  it("stops with its subscription while it waits for the stream's first program", async () => {
    // A stream that sends nothing yet, its connection open.
    const { provider, channel, subscriptionId, recordings, roster } = await connected({
      streams: (_source, out) => out.write(Buffer.alloc(0)),
    });

    const starting = recordings.start(channel(TRACKS), Date.now() + 60_000, {});
    starting.catch(() => {});
    await until(
      async () => provider.activeStreams(),
      (open) => open === 1,
    );
    await roster.remove(subscriptionId, false);
    expect(provider.activeStreams()).toBe(0);
    await expect(starting).rejects.toBeTruthy();
    expect(await recordings.list()).toEqual([]);
  });

  it("stops with its subscription when it becomes active as the subscription goes", async () => {
    let source: Writable | undefined;

    const { provider, dataDir, channel, subscriptionId, recordings } = await connected({
      streams: (_channel, out) => {
        source = out;
        out.write(Buffer.alloc(0));
      },
    });

    const starting = recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    const started = starting.then(
      () => true,
      () => false,
    );

    const openingDeadline = Date.now() + 10_000;

    while (!source) {
      if (Date.now() >= openingDeadline) throw new Error("No stream opened");
      await new Promise((resolve) => setImmediate(resolve));
    }

    source.write(fixture("h264-aac.mpegts"));
    // Its program table is being written: it becomes active while the subscription goes.
    const folder = join(dataDir, "recordings");

    const writing = () =>
      readdirSync(folder, { withFileTypes: true }).some(
        (entry) =>
          entry.isDirectory() &&
          readdirSync(join(folder, entry.name)).some(
            (file) => statSync(join(folder, entry.name, file)).size > 0,
          ),
      );

    const writingDeadline = Date.now() + 10_000;

    while (!existsSync(folder) || !writing()) {
      if (Date.now() >= writingDeadline) throw new Error("No program table was written");
      await new Promise((resolve) => setImmediate(resolve));
    }

    await recordings.subscriptionGone(subscriptionId);
    expect(provider.activeStreams()).toBe(0);
    expect(await started).toBe(true);
    expect((await recordings.list()).map((each) => each.status)).toEqual([{ kind: "stopped" }]);
  });

  it("stops with its subscription while its playlist is read again to start", async () => {
    // An M3U subscription reads its playlist again for a channel's stream after a restart.
    const provider = await fakeProvider({ live: true, slotReleaseMs: 0 });
    const tracks = provider.catalogue.channels.find((each) => each.name === TRACKS)!;
    const playlist = `#EXTM3U\n#EXTINF:-1,${TRACKS}\n${provider.url}/live/demo/demo/${tracks.streamId}.ts\n`;
    let held: Promise<void> | null = null;
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();

    const host = createServer(async (_request, response) => {
      if (held) {
        asked.resolve();
        await held;
      }

      response.writeHead(200, { "Content-Type": "audio/x-mpegurl" }).end(playlist);
    });

    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      answer.resolve();
      host.closeAllConnections();
      host.close();
    });
    const address = host.address();

    if (!address || arkType.keywords.string.root.allows(address)) throw new Error("No address");
    const dataDir = await tempDir();
    const before = await app(dataDir);

    const { id: subscriptionId } = await before.subscriptions.add({
      server: `http://127.0.0.1:${address.port}/playlist.m3u`,
      username: "",
      password: "",
    });

    await before.library.refresh(subscriptionId);
    const channel = (await before.library.channels({})).find((each) => each.title === TRACKS)!;
    await before.quit();

    const { recordings, roster } = await app(dataDir);
    held = answer.promise;
    const starting = recordings.start({ subscriptionId, id: channel.id }, Date.now() + 60_000, {});
    starting.catch(() => {});
    await asked.promise;
    await roster.remove(subscriptionId, false);
    answer.resolve();
    await expect(starting).rejects.toBeTruthy();
    expect(await allClosed(provider)).toBe(true);
    expect(await recordings.list()).toEqual([]);
  });

  it("pauses when the provider's stream breaks off, then records the rest of its time after the gap", async () => {
    // Half the recording, then the provider closes the stream; asked again, it sends on.
    let asked = 0;

    const half = (() => {
      const recording = fixture(TRACKS_FIXTURE);

      return recording.subarray(0, Math.floor(recording.length / 188 / 2) * 188);
    })();

    const breaking = (source: Parameters<typeof liveStreams>[0], out: Writable) => {
      asked++;

      if (asked === 1) out.end(half);
      else out.write(fixture(source.fixture ?? "h264-aac.mpegts"));
    };

    const clock = movableClock();
    const { dataDir, channel, recordings, provider } = await connected({ streams: breaking });
    const stop = Date.now() + 10_000;
    const answer = await recordings.start(channel(TRACKS), stop, {});
    expect(answer.kind).toBe("started");

    // All of both answers is written: only its stop time is left.
    const [going] = await until(
      recordings.list,
      ([first]) => first?.bytes === half.length + fixture(TRACKS_FIXTURE).length,
    );

    expect(going?.status).toEqual({ kind: "recording" });
    await clock.passTo(stop);

    const [ended] = await until(
      recordings.list,
      ([first]) => first?.status.kind !== "recording" && first?.status.kind !== "paused",
    );

    // Its time ran to the stop, with what broke off missed in between: nothing filled it.
    expect(ended?.status).toEqual({ kind: "partial", cut: "stream" });
    expect(ended?.ended).toBeGreaterThanOrEqual(stop);
    expect(ended?.gaps).toEqual([
      { from: expect.any(Number), to: expect.any(Number), why: "stream" },
    ]);
    expect(asked).toBe(2);
    const file = await fileOf(dataDir, ended!);
    expect(file.size).toBe(ended?.bytes);
    expect(file.size).toBe(half.length + fixture(TRACKS_FIXTURE).length);
    expect(decodes(file.path)).toBe(true);
    expect(await allClosed(provider)).toBe(true);
  });

  it("never goes on with a paused recording the viewer stopped", async () => {
    let asked = 0;

    const { channel, recordings, provider, subscriptionId } = await connected({
      streams: (_source, out) => {
        asked++;

        // The first answer breaks off; every later one is refused while it pauses.
        if (asked === 1) out.end(fixture("h264-aac.mpegts"));
        else out.destroy();
      },
    });

    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    await until(recordings.list, ([first]) => first?.status.kind === "paused");
    await recordings.stop(answer.recording.id);
    const [stopped] = await recordings.list();
    expect(stopped?.status).toEqual({ kind: "stopped" });
    const tries = asked;
    await recordings.check();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(asked).toBe(tries);
    expect((await recordings.list())[0]?.status).toEqual({ kind: "stopped" });
    expect(await allClosed(provider)).toBe(true);
    expect((await recordings.connections(subscriptionId)).uses).toEqual([]);
  });

  it("lists a paused recording whose time ran out as not saved while its end can't be written", async () => {
    const clock = movableClock();
    let asked = 0;

    const { dataDir, channel, recordings } = await connected({
      streams: (_source, out) => {
        asked++;

        // The first answer breaks off; every later one is refused, so it stays paused.
        if (asked === 1) out.end(fixture("h264-aac.mpegts"));
        else out.destroy();
      },
    });

    const stop = Date.now() + 10_000;
    const answer = await recordings.start(channel(TRACKS), stop, {});

    if (answer.kind !== "started") throw new Error("Not started");
    await written(dataDir, pausedNow());
    const manifest = join(dataDir, "recordings", "recordings.json");
    await rename(manifest, `${manifest}.saved`);
    await mkdir(manifest);
    await clock.passTo(stop);
    await recordings.check();
    const [ended] = await recordings.list();
    expect(ended).toMatchObject({ status: { kind: "partial", cut: "stream" }, unsaved: true });

    await rm(manifest, { recursive: true });
    await rename(`${manifest}.saved`, manifest);
    await recordings.check();
    expect((await recordings.list())[0]?.unsaved).toBeUndefined();
  });

  it("ends a recording whose provider keeps answering with a short clip", async () => {
    let asked = 0;

    const { channel, recordings } = await connected({
      streams: (_source, out) => {
        asked++;
        out.end(fixture("h264-aac.mpegts"));
      },
    });

    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");

    // Each check asks again at once, as a wake does.
    const [ended] = await until(
      async () => {
        await recordings.check();

        return recordings.list();
      },
      ([first]) => first?.status.kind !== "recording" && first?.status.kind !== "paused",
    );

    expect(ended?.status).toEqual({ kind: "partial", cut: "stream" });
    expect(asked).toBe(3);
  });

  it("never goes on after a relaunch with one that ended by itself, unwritten, then was stopped or quit", async () => {
    for (const how of ["stopped", "quit"] as const) {
      const first = Promise.withResolvers<Writable>();
      let answers = 0;

      const { dataDir, subscriptionId, channel, recordings, quit, provider } = await connected({
        streams: (_source, out) => {
          if (++answers === 1) {
            out.write(fixture("h264-aac.mpegts"));
            first.resolve(out);
          } else out.end(fixture("h264-aac.mpegts"));
        },
      });

      const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

      if (answer.kind !== "started") throw new Error("Not started");
      const manifest = join(dataDir, "recordings", "recordings.json");
      await rename(manifest, `${manifest}.saved`);
      await mkdir(manifest);
      // It can only end after the manifest write is refused, even if setup was delayed.
      (await first.promise).end();

      const [ended] = await until(
        async () => {
          await recordings.check();

          return recordings.list();
        },
        ([first]) => first?.status.kind === "partial" && first.unsaved === true,
      );

      expect(ended).toMatchObject({ status: { kind: "partial", cut: "stream" }, unsaved: true });

      if (how === "stopped")
        await expect(recordings.stop(answer.recording.id)).rejects.toMatchObject({
          error: { kind: "unexpected", detail: "Recordings could not be saved." },
        });
      await quit();
      await rm(manifest, { recursive: true });
      await rename(`${manifest}.saved`, manifest);

      const again = await app(dataDir);
      onTestFinished(again.quit);
      await again.library.refresh(subscriptionId);
      const asked = provider.streamRequests();
      await again.recordings.check();
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(provider.streamRequests()).toBe(asked);
      expect((await again.recordings.list())[0]?.status).toEqual(
        how === "stopped" ? { kind: "stopped" } : { kind: "partial", cut: "quit" },
      );
    }
  });

  it("pauses from what it last wrote when the stream falls silent, not from when that was noticed", async () => {
    const clock = movableClock();
    let wrote = 0;

    const { channel, recordings } = await connected({
      streams: (_source, out) => {
        if (wrote) return out.destroy();
        out.write(fixture("h264-aac.mpegts"));
        wrote = Date.now();
      },
    });

    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");

    await until(recordings.list, ([first]) => first?.bytes === fixture("h264-aac.mpegts").length);
    await clock.passTo(wrote + 14_000);
    expect((await recordings.list())[0]?.status).toEqual({ kind: "recording" });
    await clock.pass(3000);
    const [paused] = await until(recordings.list, ([first]) => first?.status.kind === "paused");

    const gap = paused?.gaps?.[0];
    expect(gap?.why).toBe("stream");
    // The silence watchdog notices after 15 seconds; the gap begins where the bytes stopped.
    expect(gap!.from - wrote).toBeLessThan(5000);
    await recordings.stop(answer.recording.id);
  });

  it("cancels a start under way as the computer sleeps, keeping nothing", async () => {
    const { promise: requested, resolve: arrived } = Promise.withResolvers<void>();
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();

    const { channel, recordings, provider } = await connected({
      streams: (source, out, signal) => {
        arrived();
        void gate.then(() => liveStreams(source, out, signal));
      },
    });

    onTestFinished(() => open());
    const starting = recordings.start(channel(TRACKS), Date.now() + 60_000, {});
    await requested;
    await recordings.suspend();
    open();
    await expect(starting).rejects.toBeDefined();
    expect(await recordings.list()).toEqual([]);
    expect(await allClosed(provider)).toBe(true);
  });

  it("lists a paused recording's Stop as not saved while it can't be written", async () => {
    let asked = 0;

    const { dataDir, channel, recordings } = await connected({
      streams: (_source, out) => {
        asked++;

        if (asked === 1) out.end(fixture("h264-aac.mpegts"));
        else out.destroy();
      },
    });

    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    await written(dataDir, pausedNow());
    const manifest = join(dataDir, "recordings", "recordings.json");
    await rename(manifest, `${manifest}.saved`);
    await mkdir(manifest);
    await expect(recordings.stop(answer.recording.id)).rejects.toMatchObject({
      error: { kind: "unexpected", detail: "Recordings could not be saved." },
    });
    expect((await recordings.list())[0]).toMatchObject({
      status: { kind: "stopped" },
      unsaved: true,
    });
  });

  it("ends a paused recording the viewer stopped or quit as of then after a relaunch, its end unwritten", async () => {
    for (const how of ["stopped", "quit"] as const) {
      let asked = 0;

      const { dataDir, subscriptionId, channel, recordings, quit, provider } = await connected({
        streams: (_source, out) => {
          asked++;

          if (asked === 1) out.end(fixture("h264-aac.mpegts"));
          else out.destroy();
        },
      });

      const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

      if (answer.kind !== "started") throw new Error("Not started");
      const manifest = join(dataDir, "recordings", "recordings.json");
      // Its pause is written down; only its end can't be.
      await written(dataDir, pausedNow());
      await rename(manifest, `${manifest}.saved`);
      await mkdir(manifest);
      // Some time passes paused, which its gap keeps until it was ended.
      const waited = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 300));

      if (how === "stopped")
        await expect(recordings.stop(answer.recording.id)).rejects.toMatchObject({
          error: { kind: "unexpected" },
        });
      await quit();
      const gone = Date.now();
      await rm(manifest, { recursive: true });
      await rename(`${manifest}.saved`, manifest);

      const again = await app(dataDir);
      onTestFinished(again.quit);
      await again.library.refresh(subscriptionId);
      const requests = provider.streamRequests();
      await again.recordings.check();
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(provider.streamRequests()).toBe(requests);
      const [kept] = await again.recordings.list();
      expect(kept?.status).toEqual(
        how === "stopped" ? { kind: "stopped" } : { kind: "partial", cut: "quit" },
      );
      const gap = kept?.gaps?.at(-1);
      // Closed as it was ended, not as the app ran again.
      expect(gap?.to).toBeGreaterThanOrEqual(waited + 250);
      expect(gap?.to).toBeLessThanOrEqual(gone);
      expect(kept?.ended).toBe(gap?.to);
    }
  });

  it("reads one whose time was over when it was stopped as ended by the quit, not stopped", async () => {
    const clock = movableClock();
    const { dataDir, channel, recordings, quit } = await connected();
    const stop = Date.now() + 10_000;
    const answer = await recordings.start(channel(TRACKS), stop, {});

    if (answer.kind !== "started") throw new Error("Not started");
    const manifest = join(dataDir, "recordings", "recordings.json");
    await rename(manifest, `${manifest}.saved`);
    await mkdir(manifest);
    await clock.passTo(stop);
    await until(recordings.list, ([first]) => first?.status.kind === "complete");
    await expect(recordings.stop(answer.recording.id)).rejects.toMatchObject({
      error: { kind: "unexpected" },
    });
    await quit();
    await rm(manifest, { recursive: true });
    await rename(`${manifest}.saved`, manifest);
    const left = readdirSync(join(dataDir, "recordings", answer.recording.id));
    expect(left).not.toContain(".mrstreamer-stopped");
    expect(left).not.toContain(".mrstreamer-quit");

    const again = await app(dataDir);
    onTestFinished(again.quit);
    expect((await again.recordings.list())[0]?.status).toEqual({ kind: "partial", cut: "quit" });
  });

  it("pauses as the computer sleeps and records the rest after it wakes", async () => {
    const { dataDir, channel, recordings, provider } = await connected();
    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    await until(recordings.list, ([first]) => (first?.bytes ?? 0) > 0);
    const asked = provider.streamRequests();
    await recordings.suspend();
    // Nothing goes on while the computer sleeps, until it wakes and checks.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(provider.streamRequests()).toBe(asked);
    const [paused] = await recordings.list();
    expect(paused?.status).toEqual({ kind: "paused", why: "away" });
    expect(await allClosed(provider)).toBe(true);
    const before = paused!.bytes;

    await recordings.check();

    const [going] = await until(
      recordings.list,
      ([first]) => first?.status.kind === "recording" && first.bytes > before,
    );

    expect(going?.gaps).toEqual([
      { from: expect.any(Number), to: expect.any(Number), why: "away" },
    ]);
    await recordings.stop(answer.recording.id);
    const [stopped] = await recordings.list();
    expect(stopped?.status).toEqual({ kind: "stopped" });
    expect(stopped?.gaps).toHaveLength(1);
    expect((await fileOf(dataDir, stopped!)).size).toBe(stopped?.bytes);
  });

  it("goes on after the system shut the app down, missing the time it was away", async () => {
    const { dataDir, subscriptionId, channel, recordings, quit } = await connected();
    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    await until(recordings.list, ([first]) => (first?.bytes ?? 0) > 0);
    await recordings.leave("away");
    await quit();

    const again = await app(dataDir);
    onTestFinished(again.quit);
    await again.library.refresh(subscriptionId);
    await again.recordings.check();

    const [going] = await until(
      again.recordings.list,
      ([first]) => first?.status.kind === "recording",
    );

    expect(going).toMatchObject({ id: answer.recording.id });
    expect(going?.gaps).toEqual([
      { from: expect.any(Number), to: expect.any(Number), why: "away" },
    ]);
    await again.recordings.stop(answer.recording.id);
  });

  it("shows an automatic end it couldn't write down, and writes it once storage works again", async () => {
    const clock = movableClock();
    const { dataDir, channel, subscriptionId, provider, recordings } = await connected();
    const stop = Date.now() + 10_000;
    const started = await recordings.start(channel(TRACKS), stop, {});

    if (started.kind !== "started") throw new Error("Not started");
    const manifest = join(dataDir, "recordings", "recordings.json");
    await rename(manifest, `${manifest}.saved`);
    await mkdir(manifest);
    await clock.passTo(stop);

    const [ended] = await until(
      recordings.list,
      ([first]) => first?.status.kind === "complete" && first.unsaved === true,
    );

    expect(ended).toMatchObject({ status: { kind: "complete" }, unsaved: true });
    await expect(recordings.stop(started.recording.id)).rejects.toMatchObject({
      error: { kind: "unexpected", detail: "Recordings could not be saved." },
    });
    expect(await allClosed(provider)).toBe(true);
    expect((await recordings.connections(subscriptionId)).uses).toEqual([]);

    // Its own check tries again, and the list no longer says it is unsaved.
    await rm(manifest, { recursive: true });
    await rename(`${manifest}.saved`, manifest);
    await recordings.check();
    const [saved] = await recordings.list();
    expect(saved?.unsaved).toBeUndefined();
    expect(JSON.parse(await readFile(manifest, "utf8"))).toMatchObject({
      recordings: [
        {
          id: started.recording.id,
          bytes: ended?.bytes,
          ended: ended?.ended,
          status: { kind: "complete" },
        },
      ],
    });
  });

  it("ends with the app as cut short by the quit, and is there after the next start", async () => {
    const { dataDir, channel, recordings, quit, provider } = await connected({
      streams: atOnce,
    });

    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    await until(recordings.list, ([first]) => first?.bytes === fixture(TRACKS_FIXTURE).length);
    await quit();
    expect(await allClosed(provider)).toBe(true);

    const again = await app(dataDir);
    const [kept] = await again.recordings.list();
    expect(kept).toMatchObject({
      id: answer.recording.id,
      status: { kind: "partial", cut: "quit" },
    });
    expect(kept?.bytes).toBe((await fileOf(dataDir, kept!)).size);
    await again.recordings.remove(kept!.id);
    expect(await again.recordings.list()).toEqual([]);
    await expect(readdir(join(dataDir, "recordings", kept!.id))).rejects.toThrow();
  });

  it("never goes on after a relaunch with one the viewer stopped or quit, though its end couldn't be written", async () => {
    for (const how of ["stopped", "quit"] as const) {
      const { dataDir, subscriptionId, channel, recordings, quit, provider } = await connected();
      const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

      if (answer.kind !== "started") throw new Error("Not started");
      await until(recordings.list, ([first]) => (first?.bytes ?? 0) > 0);
      // Storage refuses the end, so recordings.json still says it records.
      const manifest = join(dataDir, "recordings", "recordings.json");
      await rename(manifest, `${manifest}.saved`);
      await mkdir(manifest);

      if (how === "stopped")
        await expect(recordings.stop(answer.recording.id)).rejects.toMatchObject({
          error: { kind: "unexpected", detail: "Recordings could not be saved." },
        });
      await quit();
      await rm(manifest, { recursive: true });
      await rename(`${manifest}.saved`, manifest);

      const again = await app(dataDir);
      onTestFinished(again.quit);
      await again.library.refresh(subscriptionId);
      const asked = provider.streamRequests();
      await again.recordings.check();
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(provider.streamRequests()).toBe(asked);
      expect((await again.recordings.list())[0]).toMatchObject({
        id: answer.recording.id,
        status: how === "stopped" ? { kind: "stopped" } : { kind: "partial", cut: "quit" },
      });
    }
  });

  it("never goes on with one the viewer stopped, its end unwritten, once its chosen folder is back after a relaunch without it", async () => {
    const { dataDir, subscriptionId, channel, recordings, quit, provider } = await connected();
    const chosen = join(await tempDir(), "Mr. Streamer");
    await recordings.setFolder(chosen);
    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    await until(recordings.list, ([first]) => (first?.bytes ?? 0) > 0);
    // Storage refuses the end, so only the mark in its folder says it was stopped.
    const manifest = join(dataDir, "recordings", "recordings.json");
    await rename(manifest, `${manifest}.saved`);
    await mkdir(manifest);
    await expect(recordings.stop(answer.recording.id)).rejects.toMatchObject({
      error: { detail: "Recordings could not be saved." },
    });
    await quit();
    await rm(manifest, { recursive: true });
    await rename(`${manifest}.saved`, manifest);
    // Relaunched while the drive is away, its mount point's empty folder in its place.
    await rename(chosen, `${chosen}.away`);
    await mkdir(chosen);

    const again = await app(dataDir);
    onTestFinished(again.quit);
    await again.library.refresh(subscriptionId);
    const asked = provider.streamRequests();
    await again.recordings.check();
    expect((await again.recordings.list())[0]?.status).toMatchObject({ kind: "paused" });
    await rm(chosen, { recursive: true });
    await rename(`${chosen}.away`, chosen);
    await again.recordings.check();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(provider.streamRequests()).toBe(asked);
    expect((await again.recordings.list())[0]).toMatchObject({
      id: answer.recording.id,
      status: { kind: "stopped" },
    });
  });

  it("refuses an update's install while a Stop is neither written nor marked, then keeps it ended after a relaunch", async () => {
    // Stopped while it captures, and stopped once it had ended by itself, its end unwritten.
    for (const how of ["capturing", "ended"] as const) {
      const { dataDir, subscriptionId, channel, recordings, quit, provider } = await connected(
        how === "ended" ? { streams: (_source, out) => out.end(fixture("h264-aac.mpegts")) } : {},
      );

      // The update's install as the app makes it, around an installer that only counts.
      let installs = 0;
      const confirmed: boolean[] = [];

      const installer = installingOnceStopsKept(
        {
          download: async () => {},
          install: async () => void installs++,
        },
        recordings.keepStops,
        (confirm) => confirmed.push(confirm),
      );

      const updates = await promised(
        runtimeFor(
          Updates.layer({
            dataDir,
            installed: "0.2.0",
            discover: async () => [RELEASE],
            installer,
          }),
        ),
        Updates,
      );

      await updates.check();
      await updates.download();
      const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

      if (answer.kind !== "started") throw new Error("Not started");
      // Storage refuses both the end in recordings.json and the mark in the recording's folder.
      const manifest = join(dataDir, "recordings", "recordings.json");
      const mark = join(dataDir, "recordings", answer.recording.id, ".mrstreamer-stopped");

      if (how === "capturing") await until(recordings.list, ([first]) => (first?.bytes ?? 0) > 0);
      // It asks again at once, and that answer ends as soon.
      else await written(dataDir, pausedNow(2));
      await rename(manifest, `${manifest}.saved`);
      await mkdir(manifest);
      await symlink(join(dataDir, "gone", "mark"), mark);

      if (how === "ended")
        await until(
          async () => {
            await recordings.check();

            return recordings.list();
          },
          ([first]) => first?.status.kind === "partial",
        );
      await expect(recordings.stop(answer.recording.id)).rejects.toMatchObject({
        error: { kind: "unexpected" },
      });
      await updates.restart();
      expect((await updates.status()).update).toEqual({
        kind: "failed",
        step: "install",
        version: "0.3.0",
        detail:
          "A recording you stopped couldn't be saved as stopped. Check its storage, then try again.",
      });
      expect([installs, confirmed]).toEqual([0, []]);

      // Storage works again: Try again, then the restart writes it and installs.
      await rm(mark);
      await rm(manifest, { recursive: true });
      await rename(`${manifest}.saved`, manifest);
      expect((await updates.download()).update).toEqual({ kind: "ready", version: "0.3.0" });
      await updates.restart();
      expect([installs, confirmed]).toEqual([1, [true]]);
      expect((await recordings.list())[0]?.unsaved).toBeUndefined();
      // The quit then writes nothing more, so only what the install kept can end it after a relaunch.
      await rename(manifest, `${manifest}.kept`);
      await mkdir(manifest);
      await quit();
      await rm(manifest, { recursive: true });
      await rename(`${manifest}.kept`, manifest);

      const again = await app(dataDir);
      onTestFinished(again.quit);
      await again.library.refresh(subscriptionId);
      const asked = provider.streamRequests();
      await again.recordings.check();
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(provider.streamRequests()).toBe(asked);
      expect((await again.recordings.list())[0]).toMatchObject({
        id: answer.recording.id,
        status: how === "capturing" ? { kind: "stopped" } : { kind: "partial", cut: "stream" },
      });
    }
  });

  it("holds new recordings back for an update's restart only once nothing records", async () => {
    const { channel, recordings, provider } = await connected();
    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    expect(await recordings.holdStarts(true)).toBe(false);
    await recordings.stop(answer.recording.id);
    expect(await recordings.holdStarts(true)).toBe(true);
    const asked = provider.streamRequests();
    await expect(recordings.start(channel(TRACKS), Date.now() + 60_000, {})).rejects.toMatchObject({
      error: { kind: "stream" },
    });
    expect(provider.streamRequests()).toBe(asked);
    // The restart didn't go ahead: recordings start again.
    await recordings.holdStarts(false);
    const again = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (again.kind !== "started") throw new Error("Not started");
    await recordings.stop(again.recording.id);
  });

  it("refuses a channel whose stream holds no MPEG-TS program, leaving nothing behind", async () => {
    const { dataDir, channel, subscriptionId, recordings } = await connected({
      streams: (_source, out) => out.end(Buffer.alloc(64 * 1024, 0x20)),
    });

    await expect(recordings.start(channel(TRACKS), Date.now() + 60_000, {})).rejects.toMatchObject({
      error: { kind: "stream", failure: { kind: "unsupported" } },
    });
    expect(await recordings.list()).toEqual([]);
    expect(await recordings.connections(subscriptionId)).toEqual({ limit: 1, uses: [] });
    expect(await leftBehind(dataDir)).toEqual([]);
  });

  it.each(["initial save", "capture", "capture marker", "capture cleanup"] as const)(
    "only lists a failed start that reached inventory (%s)",
    async (failure) => {
      const { dataDir, channel, recordings, runtime, provider, quit } = await connected({
        streams: (_source, out) => out.end(Buffer.alloc(64 * 1024, 0x20)),
      });

      const heard = await collect(runtime, recordings.changes);
      const manifest = join(dataDir, "recordings", "recordings.json");
      const write = fs.writeFile;

      const marker = vi.spyOn(fs, "writeFile").mockImplementation(async (path, data, options) => {
        if (failure === "capture marker" && String(path).endsWith(".mrstreamer-failed"))
          throw new Error("failed-start marker refused");

        return write(path, data, options);
      });

      const original = fs.rename;
      const writing = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let refuse = true;
      let stalled = false;

      const adapter = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (refuse && to === manifest) {
          const inventory = JSON.parse(await fs.readFile(from, "utf8"));

          if (inventory.recordings.length === 0) {
            if (!stalled) {
              stalled = true;
              writing.resolve();
              await release.promise;

              if (!refuse) return original(from, to);
            }
          } else if (failure !== "initial save") return original(from, to);

          throw new Error("inventory replacement refused");
        }

        return original(from, to);
      });

      onTestFinished(async () => {
        release.resolve();
        adapter.mockRestore();
        marker.mockRestore();
        await quit();
      });
      const starting = recordings.start(channel(TRACKS), Date.now() + 60_000, {});
      starting.catch(() => {});
      await writing.promise;

      try {
        if (failure === "initial save") expect(await recordings.list()).toEqual([]);
        else
          expect(await recordings.list()).toMatchObject([
            { status: { kind: "missing" }, unsaved: true },
          ]);
      } finally {
        if (failure === "capture cleanup") refuse = false;
        release.resolve();
      }

      await expect(starting).rejects.toMatchObject({
        error: { kind: failure === "initial save" ? "unexpected" : "stream" },
      });

      if (failure === "initial save") {
        expect(existsSync(manifest)).toBe(false);
        expect(provider.streamRequests()).toBe(0);
        expect(await recordings.list()).toEqual([]);
        expect(heard.every((list) => list.length === 0)).toBe(true);
      } else if (failure === "capture" || failure === "capture marker") {
        expect(await recordings.list()).toMatchObject([
          { status: { kind: "missing" }, unsaved: true },
        ]);
        expect(heard.at(-1)).toMatchObject([{ status: { kind: "missing" }, unsaved: true }]);
      } else expect(heard.at(-1)).toEqual([]);

      refuse = false;
      await recordings.check();
      expect(await recordings.list()).toEqual([]);
      expect(heard.at(-1)).toEqual([]);
    },
  );

  it("takes a failed start's record out of recordings.json once storage works, unasked", async () => {
    const clock = movableClock();
    // The stream answers once recordings.json can't be written, with no MPEG-TS program.
    const asked = Promise.withResolvers<Writable>();

    const { dataDir, channel, recordings } = await connected({
      streams: (_source, out) => asked.resolve(out),
    });

    const starting = recordings.start(channel(TRACKS), Date.now() + 60_000, {});
    starting.catch(() => {});
    const out = await asked.promise;
    const manifest = join(dataDir, "recordings", "recordings.json");
    expect(await leftBehind(dataDir)).toHaveLength(2);
    await rename(manifest, `${manifest}.saved`);
    await mkdir(manifest);
    out.end(Buffer.alloc(64 * 1024, 0x20));
    await expect(starting).rejects.toMatchObject({
      error: { kind: "stream", failure: { kind: "unsupported" } },
    });
    // Storage works again: the check writes recordings.json by itself, without the record.
    await rm(manifest, { recursive: true });

    // The check it asked for as it failed may have been refused as well: the next is 10 seconds on.
    const kept = await until(
      async () => {
        await clock.pass(1000);

        return readFile(manifest, "utf8").catch(() => null);
      },
      (text) => text !== null,
    );

    expect(JSON.parse(kept ?? "null")).toMatchObject({ recordings: [] });
    // Its folder, marked as recordings.json couldn't take its record out, goes after that write.
    expect(
      await until(
        () => leftBehind(dataDir),
        (left) => left.length === 0,
      ),
    ).toEqual([]);
  });

  // Only the chmod cases need a user whose reads permissions can actually refuse.
  for (const where of [
    "data",
    "chosen",
    "chosen late",
    "chosen expired",
    "chosen absent",
    "chosen replaced",
  ] as const) {
    const away = where === "chosen absent" || where === "chosen replaced";
    const permissions = where !== "data" && !away;
    it.skipIf(permissions && (process.getuid?.() === 0 || process.platform === "win32"))(
      `never records a failed start after a Quit and relaunch, though recordings.json kept its record (${where})`,
      async () => {
        const clock = movableClock();
        const asked = Promise.withResolvers<Writable>();

        const { dataDir, subscriptionId, channel, recordings, quit, provider } = await connected({
          streams: (_source, out) => asked.resolve(out),
        });

        const chosen = join(await tempDir(), "Mr. Streamer");

        if (where !== "data") await recordings.setFolder(chosen);

        const stop = Date.now() + 60_000;
        const starting = recordings.start(channel(TRACKS), stop, {});
        starting.catch(() => {});
        const out = await asked.promise;
        // Only recordings.json is refused from here: the recording's folder can still be written.
        const manifest = join(dataDir, "recordings", "recordings.json");
        await rename(manifest, `${manifest}.saved`);
        await mkdir(manifest);
        out.end(Buffer.alloc(64 * 1024, 0x20));
        await expect(starting).rejects.toMatchObject({
          error: { kind: "stream", failure: { kind: "unsupported" } },
        });
        await quit();
        // The quit couldn't write it either: its folder stays, marked.
        const place = where === "data" ? join(dataDir, "recordings") : chosen;
        const [folder] = (await readdir(place)).filter((name) => !name.includes("."));
        expect(existsSync(join(place, folder!, ".mrstreamer-failed"))).toBe(true);
        await rm(manifest, { recursive: true });
        await rename(`${manifest}.saved`, manifest);

        const before = provider.streamRequests();
        let again: Awaited<ReturnType<typeof app>>;

        try {
          if (away) {
            await rename(chosen, `${chosen}.away`);

            // A drive's mount point keeps an empty folder in its place.
            if (where === "chosen replaced") await mkdir(chosen);
            await clock.passTo(stop);
          } else if (permissions) {
            await chmod(chosen, 0);
            await expect(stat(join(place, folder!, ".mrstreamer-failed"))).rejects.toMatchObject({
              code: "EACCES",
            });

            if (where === "chosen expired") await clock.passTo(stop);
          }

          again = await app(dataDir);
          onTestFinished(again.quit);
          await again.library.refresh(subscriptionId);

          if (where !== "data") {
            await again.recordings.check();

            if (where === "chosen late") {
              await clock.passTo(stop);
              await again.recordings.check();
            }

            // An unread marker cannot say a failed start became an ended recording.
            expect(await again.recordings.list()).toMatchObject([{ status: { kind: "paused" } }]);
            expect(provider.streamRequests()).toBe(before);
          }
        } finally {
          if (away) {
            await rm(chosen, { recursive: true, force: true });
            await rename(`${chosen}.away`, chosen);
          } else if (permissions) await chmod(chosen, 0o700);
        }

        await again.recordings.check();
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(provider.streamRequests()).toBe(before);
        expect(await again.recordings.list()).toEqual([]);

        // recordings.json is written without its record, and its folder goes.
        const left = async () => [
          ...(await leftBehind(dataDir)).filter((name) => name !== "storage.json"),
          ...(await readdir(chosen).catch(() => [])).filter(
            (name) => name !== ".mrstreamer-storage",
          ),
        ];

        expect(await until(left, (names) => names.length === 0)).toEqual([]);
      },
      20_000,
    );
  }

  it("keeps raw transport messages out of a recording's start failure", async () => {
    const { channel, recordings } = await connected({
      streams: (_source, out) => out.destroy(),
    });

    await expect(recordings.start(channel(TRACKS), Date.now() + 60_000, {})).rejects.toMatchObject({
      error: { kind: "stream", failure: { kind: "network", detail: "" } },
    });
  });

  it("ends a start whose provider never sends response headers, releasing its connection", async () => {
    const clock = movableClock();
    const asked = Promise.withResolvers<void>();

    const { dataDir, channel, subscriptionId, provider, recordings } = await connected({
      // writeHead buffers the headers until a first write, which never comes here.
      streams: () => asked.resolve(),
    });

    const asking = Date.now();
    const starting = recordings.start(channel(TRACKS), asking + 60_000, {});
    let ended = false;

    const ending = starting
      .finally(() => {
        ended = true;
      })
      .catch(() => {});

    await asked.promise;
    // It has 15 seconds to answer.
    await clock.passTo(asking + 14_000);
    expect(ended).toBe(false);
    await clock.pass(3000);
    await ending;
    await expect(starting).rejects.toMatchObject({
      error: {
        kind: "stream",
        failure: { kind: "network", detail: "The provider did not answer in time." },
      },
    });
    expect(provider.streamRequests()).toBe(1);
    expect(await allClosed(provider)).toBe(true);
    expect((await recordings.connections(subscriptionId)).uses).toEqual([]);
    expect(await recordings.list()).toEqual([]);
    expect(await leftBehind(dataDir)).toEqual([]);
  });

  it("goes on to the channel's next stream when one has no program, from the file's start", async () => {
    const clock = movableClock();
    const junk = "TEST | H.264 + AAC";
    // A name with what file systems refuse, longer in bytes than one takes whole.
    const long = `News/Sport: "live"? <a|b>*\t${"長い番組名".repeat(24)}`;

    const { dataDir, channel, provider, recordings } = await connected({
      channelOf: (each) => (each.name === TRACKS ? { ...each, name: long } : each),
      // It sends what isn't MPEG-TS, and keeps its connection open.
      streams: (source, out) =>
        source.name === junk
          ? out.write(Buffer.alloc(64 * 1024, 0x20))
          : out.write(fixture(TRACKS_FIXTURE)),
    });

    const stop = Date.now() + 10_000;

    const answer = await recordings.start(channel(long), stop, {
      variants: [channel(junk).id, channel(long).id],
    });

    expect(answer.kind).toBe("started");
    // The first stream's request ended: only the recording's holds the one connection.
    expect(provider.activeStreams()).toBe(1);
    await until(recordings.list, ([first]) => first?.bytes === fixture(TRACKS_FIXTURE).length);
    await clock.passTo(stop);
    const [done] = await until(recordings.list, ([first]) => first?.status.kind !== "recording");
    const file = await fileOf(dataDir, done!);
    expect(Buffer.byteLength(file.name)).toBeLessThanOrEqual(255);
    // oxlint-disable-next-line no-control-regex -- control characters are what it must not hold
    expect(file.name).not.toMatch(/[\u0000-\u001f<>:"/\\|?*]/);
    expect(file.size).toBe(done?.bytes);
    expect((await readFile(file.path))[0]).toBe(0x47);
    expect(decodes(file.path)).toBe(true);
    expect(provider.streamRequests()).toBe(2);
  });

  it("records an HLS channel's segments one after another, and refuses one it can't read", async () => {
    const host = await startFakeHls();
    onTestFinished(() => host.close());
    const dataDir = await tempDir();
    const { recordings, subscriptions, library } = await app(dataDir);

    const { id: subscriptionId } = await subscriptions.add({
      server: host.link,
      username: "",
      password: "",
    });

    await library.refresh(subscriptionId);
    const channel = (name: string) => ({ subscriptionId, id: `${name}.test` });

    // The fixture's playlist ends after four segments: its stream is over, so the recording ends
    // with it, early, and never records them again.
    const answer = await recordings.start(channel("compatible"), Date.now() + 60_000, {});
    expect(answer.kind).toBe("started");
    const [ended] = await until(recordings.list, ([first]) => first?.status.kind !== "recording");
    expect(ended?.status).toEqual({ kind: "partial", cut: "stream" });
    expect(ended?.gaps).toBeUndefined();
    const file = await fileOf(dataDir, ended!);
    expect(file.size).toBe(4 * fixture("h264-aac.mpegts").length);
    expect(probe(file.path)).toEqual(["h264", "aac"]);
    expect(decodes(file.path)).toBe(true);

    // Its sound comes from a rendition of its own, which capture doesn't join.
    await expect(
      recordings.start(channel("excluded"), Date.now() + 60_000, {}),
    ).rejects.toMatchObject({ error: { kind: "stream", failure: { kind: "unsupported" } } });
    expect(await recordings.list()).toHaveLength(1);
  });

  it("records the HLS channel Watch plays from Watch's own playlist and segments, and either stops without the other", async () => {
    // A new segment each second, its playlist's address sending on to one under a token.
    const host = await startFakeHls({ live: { segmentMs: 1000 }, tokens: true });
    onTestFinished(() => host.close());
    const dataDir = await tempDir();
    const { recordings, subscriptions, library, playback } = await app(dataDir);

    const { id: subscriptionId } = await subscriptions.add({
      server: host.link,
      username: "",
      password: "",
    });

    await library.refresh(subscriptionId);
    const channel = { subscriptionId, id: "compatible.test" };
    const of = { channel: channel.id, variants: [channel.id] };

    const watching = await playback.open(channel, ["h264", "aac"]);
    expect(watching.format).toBe("hls");
    const player = playing(watching.url);
    await player.reaches(2);
    expect(await recordings.connections(subscriptionId, of)).toEqual({
      limit: 1,
      uses: ["watch"],
      shares: true,
    });

    // The playlist names one stream: recording it takes no connection more.
    const answer = await recordings.start(channel, Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    expect(await recordings.connections(subscriptionId)).toEqual({ limit: 1, uses: ["recording"] });
    const growing = async () => (await recordings.list())[0]?.bytes ?? 0;
    await until(growing, (bytes) => bytes > 0);
    await player.reaches(player.segments() + 2);

    // Watch stops: the recording goes on. Watch again joins it.
    await player.stop();
    await playback.close(watching.sessionId);
    const before = await growing();
    expect(await until(growing, (bytes) => bytes > before)).toBeGreaterThan(before);
    const again = await playback.open(channel, ["h264", "aac"]);
    const second = playing(again.url);
    await second.reaches(2);

    // The recording stops: Watch plays on.
    await recordings.stop(answer.recording.id);
    await second.reaches(second.segments() + 2);
    await second.stop();
    await playback.close(again.sessionId);

    // The provider sent each segment once, whoever read it.
    const sequences = host
      .requests()
      .flatMap((path) => /^\/media\/t\d+\/compatible-(\d+)\.ts$/.exec(path)?.[1] ?? []);

    expect(sequences.length).toBeGreaterThan(4);
    expect(new Set(sequences).size).toBe(sequences.length);
    // And nothing more once the last reader left: a capture reads its playlist again every half
    // second, and Watch sooner.
    const asked = host.requests().length;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(host.requests().length).toBe(asked);
    expect(host.stats().active).toBe(0);

    const [done] = await recordings.list();
    expect(done?.status).toEqual({ kind: "stopped" });
    const file = await fileOf(dataDir, done!);
    expect(probe(file.path)).toEqual(["h264", "aac"]);
    expect(decodes(file.path)).toBe(true);
  }, 30_000);

  it("records a shared HLS channel on while Watch's segment read stands paused or is dropped, and gives Watch that segment whole", async () => {
    // Each segment comes in parts over most of its second, so Watch drops one mid-answer.
    const host = await startFakeHls({ live: { segmentMs: 1000 }, deliveryMs: 800 });
    onTestFinished(() => host.close());
    const dataDir = await tempDir();
    const { recordings, subscriptions, library, playback } = await app(dataDir);

    const { id: subscriptionId } = await subscriptions.add({
      server: host.link,
      username: "",
      password: "",
    });

    await library.refresh(subscriptionId);
    const channel = { subscriptionId, id: "compatible.test" };
    const watching = await playback.open(channel, ["h264", "aac"]);
    expect(watching.format).toBe("hls");

    /** Watch asks for its playlist's newest segment and reads none of it until told to. */
    const newest = async () => {
      const text = await (await fetch(watching.url)).text();
      const address = text.split("\n").findLast((line) => line && !line.startsWith("#"))!;

      const answer = await new Promise<IncomingMessage>((resolve, reject) =>
        httpGet(new URL(address, watching.url), resolve).on("error", reject),
      );

      answer.pause();
      onTestFinished(() => void answer.destroy());

      return answer;
    };

    /** All of a segment Watch reads on. */
    const whole = async (answer: IncomingMessage) => {
      const body: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => body.push(chunk));
      await new Promise((resolve) => answer.once("end", resolve).resume());

      return Buffer.concat(body);
    };

    await whole(await newest());
    const answer = await recordings.start(channel, Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    const growing = async () => (await recordings.list())[0]?.bytes ?? 0;
    const segment = fixture("h264-aac.mpegts").length;

    /** The recording takes in `count` segments more. */
    const grows = async (count: number) => {
      const to = (await growing()) + count * segment;
      expect(await until(growing, (bytes) => bytes >= to)).toBeGreaterThanOrEqual(to);
    };

    await grows(1);

    // Paused: the recording reads that segment and the ones after it without waiting for Watch.
    const paused = await newest();
    expect(paused.statusCode).toBe(200);
    await grows(3);
    // Read again, Watch gets all of it.
    expect((await whole(paused)).equals(fixture("h264-aac.mpegts"))).toBe(true);

    // Dropped: the recording goes on as before.
    (await newest()).destroy();
    await grows(2);
    await recordings.stop(answer.recording.id);
    await playback.close(watching.sessionId);

    // The provider sent each segment once, and nothing more once the last reader left.
    const sequences = host
      .requests()
      .flatMap((path) => /^\/media\/compatible-(\d+)\.ts$/.exec(path)?.[1] ?? []);

    expect(new Set(sequences).size).toBe(sequences.length);
    expect(
      await until(
        async () => host.stats().active,
        (active) => active === 0,
      ),
    ).toBe(0);
    const [done] = await recordings.list();
    expect(done?.status).toEqual({ kind: "stopped" });
    expect(done?.gaps).toBeUndefined();
    expect(decodes((await fileOf(dataDir, done!)).path)).toBe(true);
  }, 30_000);

  it("records the quality Watch plays of an HLS channel offered in several, holding Watch to it until the recording stops", async () => {
    const host = await startFakeHls({ live: { segmentMs: 1000 }, qualities: ["hd", "sd", "uhd"] });
    onTestFinished(() => host.close());
    const dataDir = await tempDir();
    const { recordings, subscriptions, library, playback, runtime } = await app(dataDir);
    const held = heldQualities(runtime);

    const { id: subscriptionId } = await subscriptions.add({
      server: host.link,
      username: "",
      password: "",
    });

    await library.refresh(subscriptionId);
    const channel = { subscriptionId, id: "qualities.test" };
    const of = { channel: channel.id, variants: [channel.id] };

    // Watch plays it in 720 lines.
    const watching = await playback.open(channel, ["h264", "aac"]);
    const [hd, sd] = await variantsOf(watching.url);
    let player = playing(sd!);
    await player.reaches(2);
    expect(await recordings.connections(subscriptionId, of)).toEqual({
      limit: 1,
      uses: ["watch"],
      shares: true,
    });

    // Recording it takes no connection more, and holds Watch to 720.
    const sharedFrom = host.requests().length;
    const answer = await recordings.start(channel, Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    expect(await recordings.connections(subscriptionId)).toEqual({ limit: 1, uses: ["recording"] });
    expect(await until(held, (each) => each.length > 0)).toEqual([
      { sessionId: watching.sessionId, variant: sd },
    ]);
    const growing = async () => (await recordings.list())[0]?.bytes ?? 0;
    await until(growing, (bytes) => bytes > 0);
    // Watch asking for 1080 meanwhile reads 720 still.
    await player.stop();
    player = playing(hd!);
    await player.reaches(6);

    // The recording stops: Watch picks its quality again, and reads 1080.
    await recordings.stop(answer.recording.id);
    const sharedTo = host.requests().length;
    expect((await until(held, (each) => each.length > 1)).at(-1)).toEqual({
      sessionId: watching.sessionId,
      variant: null,
    });

    const asked = (name: string, from = 0, to = host.requests().length) =>
      host
        .requests()
        .slice(from, to)
        .flatMap((path) => new RegExp(`^/media/${name}-(\\d+)\\.ts$`).exec(path)?.[1] ?? []);

    await until(
      async () => asked("qualities-hd", sharedTo).length,
      (count) => count > 0,
    );
    await player.stop();
    await playback.close(watching.sessionId);

    // While both read, the provider sent 720 alone, each segment once.
    const shared = asked("qualities-sd", sharedFrom, sharedTo);
    expect(shared.length).toBeGreaterThan(1);
    expect(new Set(shared).size).toBe(shared.length);
    expect(
      host
        .requests()
        .slice(sharedFrom, sharedTo)
        .filter((path) => path.includes("qualities-hd")),
    ).toEqual([]);
    const [done] = await recordings.list();
    expect(done?.status).toEqual({ kind: "stopped" });
    const file = await fileOf(dataDir, done!);
    expect(probe(file.path)).toEqual(["h264", "mp3"]);
    expect(decodes(file.path)).toBe(true);
  }, 30_000);

  it("holds Watch joining a recording of an HLS channel to the recorded quality, and shares none it can't record", async () => {
    const host = await startFakeHls({ live: { segmentMs: 1000 }, qualities: ["hd", "sd", "uhd"] });
    onTestFinished(() => host.close());
    const dataDir = await tempDir();
    const { recordings, subscriptions, library, playback, runtime } = await app(dataDir);
    const held = heldQualities(runtime);

    const { id: subscriptionId } = await subscriptions.add({
      server: host.link,
      username: "",
      password: "",
    });

    await library.refresh(subscriptionId);
    const channel = { subscriptionId, id: "qualities.test" };
    const of = { channel: channel.id, variants: [channel.id] };

    // Recorded alone, in the most lines it records: 1080.
    const answer = await recordings.start(channel, Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    await until(
      async () => (await recordings.list())[0]?.bytes ?? 0,
      (bytes) => bytes > 0,
    );
    // Watch joins it on its connection, held to 1080 though it asks for 720.
    const watching = await playback.open(channel, ["h264", "aac"]);
    const [hd, sd, uhd] = await variantsOf(watching.url);
    expect(await until(held, (each) => each.length > 0)).toEqual([
      { sessionId: watching.sessionId, variant: hd },
    ]);
    const player = playing(sd!);
    await player.reaches(2);
    expect(host.requests().filter((path) => path.includes("qualities-sd"))).toEqual([]);
    // A player that can't decode the recorded quality asks for a repaired stream of its own,
    // which never shares: the recording holds the only connection, so it is refused.
    await expect(playback.open(channel, ["h264", "aac"], { repair: true })).rejects.toMatchObject({
      error: { kind: "recording-holds" },
    });
    await recordings.stop(answer.recording.id);
    // It recorded 1080, whose sound is AAC, not 720's MP3.
    const [done] = await until(recordings.list, ([first]) => first?.status.kind === "stopped");
    expect(probe((await fileOf(dataDir, done!)).path)).toEqual(["h264", "aac"]);
    expect((await until(held, (each) => each.length > 1)).at(-1)).toEqual({
      sessionId: watching.sessionId,
      variant: null,
    });
    await player.stop();

    // 2160 lines are more than a recording takes: recording them would need a connection more.
    const big = playing(uhd!);
    await big.reaches(1);
    expect(await recordings.connections(subscriptionId, of)).toEqual({
      limit: 1,
      uses: ["watch"],
      shares: false,
    });
    expect(await recordings.start(channel, Date.now() + 60_000, {})).toEqual({
      kind: "busy",
      connections: { limit: 1, uses: ["watch"] },
    });
    await big.stop();
    await playback.close(watching.sessionId);
  }, 30_000);

  it("takes a connection of its own for another of a playlist's channels at the same address", async () => {
    const provider = await fakeProvider({ live: true, maxConnections: 1, streams: looping });
    const listed = provider.catalogue.channels.find((each) => each.name === TRACKS)!;
    const address = `${provider.url}/live/demo/demo/${listed.streamId}.ts`;

    const host = createServer((_request, response) =>
      response.end(
        `#EXTM3U\n#EXTINF:-1 tvg-id="a",Logical A\n${address}\n#EXTINF:-1 tvg-id="b",Logical B\n${address}\n`,
      ),
    );

    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      host.closeAllConnections();
      host.close();
    });
    const port = (host.address() as { port: number }).port;
    const { recordings, subscriptions, library, playback } = await app(await tempDir());

    const { id: subscriptionId } = await subscriptions.add({
      server: `http://127.0.0.1:${port}/list.m3u`,
      username: "",
      password: "",
    });

    await library.refresh(subscriptionId);
    const channels = await library.channels({});

    const [a, b] = ["Logical A", "Logical B"].map((title) => {
      const found = channels.find((each) => each.title === title);

      if (!found) throw new Error(`No channel ${title}`);

      return { subscriptionId, id: found.id };
    });

    const started = await recordings.start(a!, Date.now() + 60_000, {});
    expect(started.kind).toBe("started");
    const asked = provider.streamRequests();
    const ofChannel = ({ id }: { id: string }) => ({ channel: id, variants: [id] });
    expect((await recordings.connections(subscriptionId, ofChannel(b!))).shares).toBe(false);
    await expect(playback.open(b!, ["h264", "aac"])).rejects.toMatchObject({
      error: { kind: "recording-holds" },
    });
    expect(provider.streamRequests()).toBe(asked);

    // The channel it records is shared.
    expect((await recordings.connections(subscriptionId, ofChannel(a!))).shares).toBe(true);
    const watching = await playback.open(a!, ["h264", "aac"]);
    await reading(await fetch(watching.url)).next(16 * 1024);
    expect(provider.streamRequests()).toBe(asked);
    await playback.close(watching.sessionId);
  });

  it("records from a channel's next stream when its playlist no longer names the one Auto tries first", async () => {
    const host = await startFakeHls();
    onTestFinished(() => host.close());

    // One channel's HD and SD feeds, both the fixture's playable stream.
    const playlist = (...feeds: string[]) => ({
      body: [
        "#EXTM3U",
        ...feeds.flatMap((feed) => [
          `#EXTINF:-1 group-title="News" http-user-agent="HlsFixture/1.0",Newsroom ${feed}`,
          `${host.origin}/media/compatible.m3u8?feed=${feed}`,
        ]),
        "",
      ].join("\n"),
    });

    host.overrides.set("/list.m3u", playlist("HD", "SD"));
    const dataDir = await tempDir();
    const first = await app(dataDir);

    const { id: subscriptionId } = await first.subscriptions.add({
      server: host.link,
      username: "",
      password: "",
    });

    await first.library.refresh(subscriptionId);
    const [listed] = await first.library.channels({});

    if (!listed) throw new Error("No channel");
    const tried = streamsToPlay(listed, {}, undefined).map(({ id }) => id);
    expect(tried).toHaveLength(2);
    await first.quit();

    // The playlist dropped the first while the app was closed; the channel list on disk has both.
    const kept = tried[1]!.endsWith("@HD") ? "HD" : "SD";
    host.overrides.set("/list.m3u", playlist(kept));
    const { recordings, quit } = await app(dataDir);
    onTestFinished(quit);
    const answer = await recordings.start(ownedId(listed), Date.now() + 60_000, {});
    expect(answer.kind).toBe("started");
    const [ended] = await until(recordings.list, ([each]) => each?.status.kind !== "recording");
    expect(ended?.bytes).toBe(4 * fixture("h264-aac.mpegts").length);
  });

  it("takes no connection a download holds, and a download waits for the one it holds", async () => {
    const { provider, channel, subscriptionId, recordings, downloads, onDemand } =
      await connected();

    await onDemand.refresh(subscriptionId);

    const film = provider.titles.movies.find((each) =>
      each.name.startsWith("TEST | Two sound tracks and subtitles"),
    )!;

    provider.stallMovieFile(film.id, 200_000, 60_000);
    const queued = await downloads.add({ kind: "movie", subscriptionId, id: String(film.id) });

    const statusOf = async () =>
      (await downloads.list()).items.find((each) => each.id === queued.id)?.status.kind;

    await until(statusOf, (status) => status === "transferring");

    const busy = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});
    expect(busy).toEqual({ kind: "busy", connections: { limit: 1, uses: ["download"] } });

    await downloads.pause(queued.id);
    const started = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (started.kind !== "started") throw new Error("Not started");
    await downloads.resume(queued.id);
    expect(await until(statusOf, (status) => status === "waiting")).toBe("waiting");
    expect(provider.activeStreams()).toBe(1);

    await recordings.stop(started.recording.id);
    expect(await until(statusOf, (status) => status !== "waiting")).not.toBe("waiting");
  });

  it("takes the connection Watch gave up for it back from a download that started meanwhile", async () => {
    const { provider, channel, subscriptionId, recordings, downloads, onDemand, playback } =
      await connected();

    await onDemand.refresh(subscriptionId);

    const film = provider.titles.movies.find((each) =>
      each.name.startsWith("TEST | Two sound tracks and subtitles"),
    )!;

    provider.stallMovieFile(film.id, 200_000, 60_000);
    const watching = await playback.open(channel(TRACKS), ["h264", "aac"]);
    const queued = await downloads.add({ kind: "movie", subscriptionId, id: String(film.id) });

    const statusOf = async () =>
      (await downloads.list()).items.find((each) => each.id === queued.id)?.status.kind;

    expect(await statusOf()).toBe("waiting");

    // Record's Stop playing closes the player before it asks to record: the download wakes first.
    await playback.close(watching.sessionId);
    expect(await until(statusOf, (status) => status === "transferring")).toBe("transferring");

    const started = await recordings.start(channel(TRACKS), Date.now() + 60_000, {
      stopPlaying: true,
    });

    expect(started.kind).toBe("started");
    expect(await until(statusOf, (status) => status === "waiting")).toBe("waiting");
    expect(await recordings.connections(subscriptionId)).toEqual({ limit: 1, uses: ["recording"] });
  });

  it("refuses a stop time already past or more than 12 hours ahead, asking the provider nothing", async () => {
    const { provider, channel, recordings } = await connected();

    for (const stop of [Date.now() - 1000, Date.now() + 12 * 60 * 60 * 1000 + 60_000]) {
      await expect(recordings.start(channel(TRACKS), stop, {})).rejects.toMatchObject({
        error: { kind: "invalid-input" },
      });
    }

    expect(provider.streamRequests()).toBe(0);
  });

  it("goes on after a crash that came as it started, before it captured anything", async () => {
    // The first request answers nothing, so the start waits for its program table; later ones
    // send the stream and stay open.
    let asked = 0;

    const { dataDir, subscriptionId, channel, recordings, quit, provider } = await connected({
      streams: (_source, out) => {
        asked++;

        if (asked > 1) out.write(fixture("h264-aac.mpegts"));
      },
    });

    const stop = Date.now() + 10_000;
    recordings.start(channel(TRACKS), stop, {}).catch(() => {});
    await until(
      async () => provider.streamRequests(),
      (requests) => requests > 0,
    );
    // What a crash would leave on disk now, while the start still waits.
    const crashed = await tempDir();
    await cp(dataDir, crashed, { recursive: true });
    await quit();

    const again = await app(crashed);
    onTestFinished(again.quit);
    await again.library.refresh(subscriptionId);
    await again.recordings.check();

    const [going] = await until(
      again.recordings.list,
      ([first]) => first?.status.kind === "recording" && first.bytes > 0,
    );

    // Owed from the start it was asked for: what it missed is a gap, not a new recording.
    expect(going).toMatchObject({
      stop,
      gaps: [{ from: expect.any(Number), to: expect.any(Number), why: "away" }],
    });
    await again.recordings.stop(going!.id);
  });

  it("reads one it never saw end as cut by the quit once its time is over, else as paused since its file was written", async () => {
    const dataDir = await tempDir();

    const record = (id: string, file: string) => ({
      id,
      file,
      channel: { subscriptionId: "gone", id: "1" },
      channelName: "Channel",
      title: "Programme",
      start: 1_000,
      stop: 2_000,
      ended: null,
      bytes: 0,
      status: { kind: "recording" },
    });

    const crashed = "00000000-0000-4000-8000-000000000001";
    const gone = "00000000-0000-4000-8000-000000000002";
    const going = "00000000-0000-4000-8000-000000000003";
    // A folder a crash left before its record was written, and one of the viewer's own.
    const stray = "00000000-0000-4000-8000-000000000004";

    for (const id of [crashed, going, stray])
      await mkdir(join(dataDir, "recordings", id), { recursive: true });
    await mkdir(join(dataDir, "recordings", "mine"));
    await writeFile(join(dataDir, "recordings", crashed, "a.ts"), fixture("h264-aac.mpegts"));
    await writeFile(join(dataDir, "recordings", going, "c.ts"), fixture("h264-aac.mpegts"));
    const written = (await stat(join(dataDir, "recordings", going, "c.ts"))).mtimeMs;
    await writeFile(
      join(dataDir, "recordings", "recordings.json"),
      JSON.stringify({
        version: 1,
        recordings: [
          record(crashed, "a.ts"),
          { ...record(gone, "b.ts"), status: { kind: "complete" } },
          { ...record(going, "c.ts"), stop: 2_000_000_000_000 },
        ],
      }),
    );
    const { recordings, quit } = await app(dataDir);
    onTestFinished(quit);
    const listed = await recordings.list();
    expect(listed.find((each) => each.id === crashed)).toMatchObject({
      status: { kind: "partial", cut: "quit" },
      bytes: fixture("h264-aac.mpegts").length,
    });
    expect(listed.find((each) => each.id === gone)?.status).toEqual({ kind: "missing" });
    expect(listed.find((each) => each.id === going)).toMatchObject({
      status: { kind: "paused", why: "away" },
      gaps: [{ from: written, to: null, why: "away" }],
    });
    expect(existsSync(join(dataDir, "recordings", stray))).toBe(false);
    expect(existsSync(join(dataDir, "recordings", "mine"))).toBe(true);
  });

  describe("active recording progress", () => {
    async function started() {
      const provider = await fakeProvider({ live: true, streams: looping });
      const dataDir = await tempDir();

      const runtime = runtimeFor(
        mainLayer({
          ...testConfig(dataDir),
          ffmpeg: "ffmpeg",
          ffprobe: "ffprobe",
          profiles: {
            consent: { read: Effect.succeed(true), write: () => Effect.void },
            stopInteractive: () => Effect.void,
          },
        }),
      );

      onTestFinished(() => runtime.dispose());
      const subscriptions = await promised(runtime, Subscriptions);
      const library = await promised(runtime, Library);
      const recordings = await promised(runtime, Recordings);
      const profiles = await promised(runtime, ProfileSessions);
      const { id: subscriptionId } = await subscriptions.add(demoLogin(provider));
      await library.refresh(subscriptionId);
      const source = provider.catalogue.channels.find((each) => each.name === TRACKS);

      if (!source) throw new Error("No channel");

      const answer = await recordings.start(
        { subscriptionId, id: String(source.streamId) },
        Date.now() + 120_000,
        {},
      );

      if (answer.kind !== "started") throw new Error("Not started");
      const { id } = answer.recording;
      expect(
        (
          await until(
            recordings.list,
            ([each]) => each?.status.kind === "recording" && each.bytes > 0,
          )
        )[0]?.status.kind,
      ).toBe("recording");

      return { dataDir, runtime, recordings, profiles, id };
    }

    it("saves and retries active progress for its captured profile after switching, without opening the copy", async () => {
      const { dataDir, runtime, recordings, profiles, id } = await started();
      const original = await profiles.active();
      await recordings.recordProgress(id, 9, 90);
      const created = await profiles.create("Other viewer");
      const captured = await profiles.switch(created.id);
      await recordings.recordProgress(id, 11, 90, captured);
      await profiles.switch(original.id);
      // Its copy, admitted while it records, carries the captured viewer's own progress.
      expect((await recordings.copy(id, captured))?.progress).toEqual({
        position: 11,
        duration: 90,
      });
      const lock = new DatabaseSync(join(dataDir, "mrstreamer.db"));

      try {
        lock.exec("begin immediate");
        await expect(recordings.recordProgress(id, 42, 90, captured)).rejects.toMatchObject({
          error: { kind: "unexpected" },
        });
      } finally {
        if (lock.isTransaction) lock.exec("rollback");
        lock.close();
      }

      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_001);

      try {
        await recordings.check();
      } finally {
        clock.mockRestore();
      }

      expect((await recordings.list())[0]?.status.kind).toBe("recording");
      await recordings.stop(id);
      expect((await recordings.copy(id, captured))?.progress).toEqual({
        position: 42,
        duration: 90,
      });
      expect((await recordings.copy(id))?.progress).toEqual({ position: 9, duration: 90 });
      await runtime.dispose();
      const restarted = await app(dataDir);
      onTestFinished(restarted.quit);
      expect((await restarted.recordings.copy(id, captured))?.progress).toEqual({
        position: 42,
        duration: 90,
      });
      expect((await restarted.recordings.copy(id))?.progress).toEqual({
        position: 9,
        duration: 90,
      });
    });
    it("retires an active recording's retained retry after owner deletion without recreating progress", async () => {
      const { recordings, profiles, id } = await started();
      const original = await profiles.active();
      await recordings.recordProgress(id, 9, 90, original);
      const created = await profiles.create("Leaving viewer");
      const captured = await profiles.switch(created.id);
      await recordings.recordProgress(id, 11, 90, captured);
      await profiles.switch(original.id);
      await refusedProgress(() => recordings.recordProgress(id, 55, 90, captured));
      await profiles.remove(captured.id);
      expect((await profiles.list()).some((each) => each.id === captured.id)).toBe(false);
      // Observe SQLite's public boundary: a retired retry neither writes nor checks its owner again.
      let registryReads = 0;
      let progressWrites = 0;

      const restore = authorizeSqlite((action, table) => {
        if (action === sqlite.SQLITE_READ && table === "profiles") registryReads++;

        if (
          table === "profile_copy_progress" &&
          (action === sqlite.SQLITE_INSERT || action === sqlite.SQLITE_UPDATE)
        )
          progressWrites++;

        return sqlite.SQLITE_OK;
      });

      let now = Date.now();

      for (const first of [true, false]) {
        // From now on, as the retry counts from the refused save, a moment after the clock was read.
        now = Math.max(now, Date.now()) + 10_001;
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);

        try {
          await recordings.check();
        } finally {
          clock.mockRestore();
        }

        if (first) expect(registryReads).toBeGreaterThan(0);
        else expect(registryReads).toBe(0);
        expect(progressWrites).toBe(0);
        registryReads = 0;
      }

      restore();
      expect((await recordings.list())[0]?.status.kind).toBe("recording");
      await recordings.stop(id);
      await expect(recordings.copy(id, captured)).rejects.toMatchObject({
        error: { kind: "unexpected" },
      });
      expect((await recordings.copy(id))?.progress).toEqual({ position: 9, duration: 90 });
    });
  });

  it("keeps personal progress while inventory writes fail, and lists a missing copy before playback", async () => {
    const clock = movableClock();
    const { dataDir, channel, recordings, quit } = await connected();
    const stop = Date.now() + 10_000;
    const answer = await recordings.start(channel(TRACKS), stop, {});

    if (answer.kind !== "started") throw new Error("Not started");
    const { id } = answer.recording;
    await clock.passTo(stop);
    await until(recordings.list, ([first]) => first?.status.kind === "complete");
    const manifest = join(dataDir, "recordings", "recordings.json");
    // Listed before it is written: storage refuses only once its end is written down.
    await until(
      async () => (await readFile(manifest, "utf8").catch(() => "")).includes('"kind":"complete"'),
      Boolean,
    );
    await rename(manifest, `${manifest}.saved`);
    await mkdir(manifest);
    await recordings.recordProgress(id, 42, 90);
    expect((await recordings.copy(id))?.progress).toEqual({ position: 42, duration: 90 });
    // A background inventory save neither stores nor resets personal progress.
    await rm(manifest, { recursive: true });
    await rename(`${manifest}.saved`, manifest);
    await recordings.check();
    expect((await recordings.copy(id))?.progress).toEqual({ position: 42, duration: 90 });
    await quit();

    const again = await app(dataDir);
    onTestFinished(again.quit);
    expect((await again.recordings.copy(id))?.progress).toEqual({ position: 42, duration: 90 });
    // Removed outside the app after the list was read: playback is refused and the list says so.
    const [listed] = await again.recordings.list();
    expect(listed?.status).toEqual({ kind: "complete" });
    const heard = await collect(again.runtime, again.recordings.changes);
    await rm(join(dataDir, "recordings", id), { recursive: true });
    await expect(again.recordings.copy(id)).rejects.toMatchObject({
      error: { kind: "stream", failure: { kind: "unavailable" } },
    });
    expect(heard.at(-1)?.[0]?.status).toEqual({ kind: "missing" });
  });

  it("seeds legacy recording progress once, retries a refused write and keeps zero across inventory updates and provider removal", async () => {
    const { dataDir, channel, recordings, quit, roster, subscriptionId } = await connected();
    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    const { id } = answer.recording;
    // Any captured recording has progress to seed: it is stopped once it holds some.
    expect(
      (await until(recordings.list, ([first]) => (first?.bytes ?? 0) > 0))[0]?.bytes,
    ).toBeGreaterThan(0);
    await recordings.stop(id);
    await roster.remove(subscriptionId, true);
    await quit();
    const path = join(dataDir, "recordings", "recordings.json");
    const legacy = await readRecordings(path);

    if (legacy.kind !== "read") throw new Error("Unreadable fixture");

    // What an earlier build kept in the inventory; a stale writer may save it again later.
    const stale = JSON.stringify({
      version: 1,
      recordings: legacy.items.map((record) => ({
        ...record,
        progress: { position: 42, duration: 90 },
      })),
    });

    await writeFile(path, stale);
    await writeFile(join(dataDir, "recordings", "schedules.json"), "{ not json");
    const again = await app(dataDir);
    onTestFinished(again.quit);

    // Seeding and playback keep the last saved value.
    await refusedProgress(() => again.recordings.copy(id));
    expect((await again.recordings.copy(id))?.progress).toEqual({ position: 42, duration: 90 });
    await refusedProgress(() => again.recordings.recordProgress(id, 0, 90));
    expect((await again.recordings.copy(id))?.progress).toEqual({ position: 42, duration: 90 });
    // The final player save can fail just as the player closes: the runtime retries it.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_001);

    try {
      await again.recordings.check();
    } finally {
      clock.mockRestore();
    }

    expect((await again.recordings.copy(id))?.progress).toEqual({ position: 0, duration: 90 });
    await again.quit();
    await writeFile(path, stale);
    const last = await app(dataDir);
    onTestFinished(last.quit);
    expect((await last.recordings.copy(id))?.progress).toEqual({ position: 0, duration: 90 });
  });

  it.each(["deleted", "tombstoned"] as const)(
    "retires captured-owner progress retries only after the owner is %s, retaining registry failures",
    async (state) => {
      const first = await connected();
      const answer = await first.recordings.start(first.channel(TRACKS), Date.now() + 60_000, {});

      if (answer.kind !== "started") throw new Error("Not started");
      const { id } = answer.recording;
      // Progress ownership needs a captured copy, not an elapsed recording deadline.
      expect(
        (await until(first.recordings.list, ([each]) => (each?.bytes ?? 0) > 0))[0]?.bytes,
      ).toBeGreaterThan(0);
      await first.recordings.stop(id);
      await first.quit();

      const runtime = runtimeFor(
        mainLayer({
          ...testConfig(first.dataDir),
          profiles: {
            consent: { read: Effect.succeed(true), write: () => Effect.void },
            stopInteractive: () => Effect.void,
          },
        }),
      );

      onTestFinished(() => runtime.dispose());
      const recordings = await promised(runtime, Recordings);
      const profiles = await promised(runtime, ProfileSessions);
      const original = await profiles.active();
      await recordings.recordProgress(id, 9, 90, original);
      const created = await profiles.create("Captured viewer");
      const captured = await profiles.switch(created.id);
      await recordings.recordProgress(id, 11, 90, captured);

      // SQLite's public authorization seam refuses storage operations and counts registry reads.
      // No recordings collaborator or pending-retry state is replaced or inspected.
      let refuseWrites = true;
      let refuseRegistry = false;
      let refuseDeletion = false;
      let registryReads = 0;

      const restore = authorizeSqlite((action, table) => {
        if (action === sqlite.SQLITE_READ && table === "profiles") {
          registryReads++;

          if (refuseRegistry) return sqlite.SQLITE_DENY;
        }

        if (
          refuseWrites &&
          table === "profile_copy_progress" &&
          (action === sqlite.SQLITE_INSERT || action === sqlite.SQLITE_UPDATE)
        )
          return sqlite.SQLITE_DENY;

        if (refuseDeletion && action === sqlite.SQLITE_DELETE && table === "profiles")
          return sqlite.SQLITE_DENY;

        return sqlite.SQLITE_OK;
      });

      // Keep the advancing retry deadlines monotonic without changing real timers.
      let now = Date.now();

      const retry = async () => {
        // From now on, as the retry counts from the refused save, a moment after the clock was read.
        now = Math.max(now, Date.now()) + 10_001;
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);

        try {
          await recordings.check();
        } finally {
          clock.mockRestore();
        }
      };

      await expect(recordings.recordProgress(id, 42, 90, captured)).rejects.toMatchObject({
        error: { kind: "unexpected" },
      });
      expect((await recordings.copy(id, captured))?.progress).toEqual({
        position: 11,
        duration: 90,
      });
      await profiles.switch(original.id);
      refuseWrites = false;
      refuseRegistry = true;
      registryReads = 0;
      await recordings.check();
      expect(registryReads).toBe(0);
      await retry();
      expect(registryReads).toBeGreaterThan(0);
      refuseRegistry = false;
      expect((await recordings.copy(id, captured))?.progress).toEqual({
        position: 11,
        duration: 90,
      });
      await retry();
      expect((await recordings.copy(id, captured))?.progress).toEqual({
        position: 42,
        duration: 90,
      });
      expect((await recordings.copy(id))?.progress).toEqual({ position: 9, duration: 90 });

      const durable = await app(first.dataDir);
      onTestFinished(durable.quit);
      expect((await durable.recordings.copy(id, captured))?.progress).toEqual({
        position: 42,
        duration: 90,
      });
      expect((await durable.recordings.copy(id))?.progress).toEqual({ position: 9, duration: 90 });
      await durable.quit();

      refuseWrites = true;
      await expect(recordings.recordProgress(id, 55, 90, captured)).rejects.toMatchObject({
        error: { kind: "unexpected" },
      });
      refuseWrites = false;

      if (state === "tombstoned") {
        // A refused registry delete leaves the owner tombstoned.
        refuseDeletion = true;
        await expect(profiles.remove(captured.id)).rejects.toMatchObject({
          error: { kind: "unexpected" },
        });
        refuseDeletion = false;
        expect((await profiles.list()).find((each) => each.id === captured.id)?.deleting).toBe(
          true,
        );
      } else {
        await profiles.remove(captured.id);
        expect((await profiles.list()).some((each) => each.id === captured.id)).toBe(false);
      }

      registryReads = 0;
      await retry();
      expect(registryReads).toBeGreaterThan(0);
      registryReads = 0;
      await retry();
      expect(registryReads).toBe(0);
      await expect(recordings.copy(id, captured)).rejects.toMatchObject({
        error: { kind: "unexpected" },
      });
      expect((await recordings.list()).find((each) => each.id === id)?.status.kind).toBe("stopped");
      expect((await recordings.copy(id))?.progress).toEqual({ position: 9, duration: 90 });
      restore();
      await runtime.dispose();
      const restarted = await app(first.dataDir);
      onTestFinished(restarted.quit);
      expect((await restarted.recordings.copy(id))?.progress).toEqual({
        position: 9,
        duration: 90,
      });
      await expect(restarted.recordings.copy(id, captured)).rejects.toMatchObject({
        error: { kind: "unexpected" },
      });
    },
  );

  it("retries captured-owner recording progress without a profile registry", async () => {
    const ahead = movableClock();
    const { dataDir, runtime, recordings, channel, quit } = await connected();
    onTestFinished(quit);
    const stop = Date.now() + 10_000;
    const answer = await recordings.start(channel(TRACKS), stop, {});

    if (answer.kind !== "started") throw new Error("Not started");
    const { id } = answer.recording;
    await ahead.passTo(stop);
    expect(
      (await until(recordings.list, ([each]) => each?.status.kind === "complete"))[0]?.status.kind,
    ).toBe("complete");
    const profiles = await promised(runtime, ProfileSessions);
    const captured = await profiles.active();
    await recordings.recordProgress(id, 11, 90, captured);
    // A standalone copy-progress adapter can have no profiles table at all.
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      db.exec("pragma foreign_keys = off; drop table profiles");
    } finally {
      db.close();
    }

    await refusedProgress(() => recordings.recordProgress(id, 42, 90, captured));
    expect((await recordings.copy(id, captured))?.progress).toEqual({ position: 11, duration: 90 });

    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_001);

    try {
      await recordings.check();
    } finally {
      clock.mockRestore();
    }

    expect((await recordings.copy(id, captured))?.progress).toEqual({ position: 42, duration: 90 });
    await quit();
    const restarted = await app(dataDir);
    onTestFinished(restarted.quit);
    expect((await restarted.recordings.copy(id, captured))?.progress).toEqual({
      position: 42,
      duration: 90,
    });
  });

  it("projects retained recording identity and independent captured-owner resume after provider removal and restart", async () => {
    const provider = await fakeProvider({ live: true });
    const dataDir = await tempDir();

    const config = {
      ...testConfig(dataDir),
      ffmpeg: "ffmpeg",
      ffprobe: "ffprobe",
      profiles: {
        consent: { read: Effect.succeed(true), write: () => Effect.void },
        stopInteractive: () => Effect.void,
      },
    };

    const runtime = runtimeFor(mainLayer(config));
    onTestFinished(() => runtime.dispose());
    const recordings = await promised(runtime, Recordings);
    const subscriptions = await promised(runtime, Subscriptions);
    const library = await promised(runtime, Library);
    const roster = await promised(runtime, Roster);
    const { id: subscriptionId } = await subscriptions.add(demoLogin(provider));
    await library.refresh(subscriptionId);
    const source = provider.catalogue.channels.find((each) => each.name === TRACKS)!;
    const channel = () => ({ subscriptionId, id: String(source.streamId) });
    const profiles = await promised(runtime, ProfileSessions);
    const original = await profiles.active();
    const made = await profiles.create("Resume viewer");
    const other = await profiles.switch(made.id);
    await profiles.switch(original.id);
    const started = await recordings.start(channel(), Date.now() + 60_000, {});

    if (started.kind !== "started") throw new Error("Not started");
    const { id } = started.recording;
    await recordings.recordProgress(id, 0, 90, original);
    await recordings.recordProgress(id, 42, 90, other);
    expect((await recordings.resume(original)).items).toMatchObject([
      {
        recording: { id, channel: channel(), status: { kind: "recording" } },
        progress: { position: 0, duration: 90, at: expect.any(Number) },
      },
    ]);
    await roster.remove(subscriptionId, true);
    await runtime.dispose();
    const restarted = runtimeFor(mainLayer(config));
    onTestFinished(() => restarted.dispose());
    const again = { recordings: await promised(restarted, Recordings), runtime: restarted };
    expect((await again.recordings.resume(original)).items).toMatchObject([
      { recording: { id, channel: channel() }, progress: { position: 0, duration: 90 } },
    ]);
    expect((await again.recordings.resume(other)).items).toMatchObject([
      { recording: { id }, progress: { position: 42, duration: 90 } },
    ]);
    const current = await promised(again.runtime, ProfileSessions);
    await current.remove(other.id);
    await expect(again.recordings.resume(other)).rejects.toMatchObject({
      error: { kind: "unexpected" },
    });
    await rm((await again.recordings.copy(id, original))!.path);
    expect((await again.recordings.resume(original)).items).toEqual([]);
  });

  it("migrates legacy resume times as unknown, keeps seeds and zero, and orders exact ids deterministically", async () => {
    const dataDir = await tempDir();

    const ids = [
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000004",
    ];

    const records = ids.map((id) => ({
      id,
      file: "a.ts",
      channel: { subscriptionId: "gone", id: "1" },
      channelName: "Gone",
      title: "Same title",
      start: 1000,
      stop: 2000,
      ended: 2000,
      bytes: 100,
      status: { kind: "complete" },
      progress: { position: 33, duration: 90 },
    }));

    for (const id of ids) {
      await mkdir(join(dataDir, "recordings", id), { recursive: true });
      await writeFile(join(dataDir, "recordings", id, "a.ts"), fixture("h264-aac.mpegts"));
    }

    await writeFile(
      join(dataDir, "recordings", "recordings.json"),
      JSON.stringify({ version: 1, recordings: records }),
    );
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));
    db.exec(
      "create table profile_copy_progress (profile_id text not null, kind text not null, copy_id text not null, position real, duration real, primary key (profile_id, kind, copy_id))",
    );
    db.prepare("insert into profile_copy_progress values ('default', 'recording', ?, 33, 90)").run(
      ids[0]!,
    );
    db.prepare(
      "insert into profile_copy_progress values ('default', 'recording', ?, null, null)",
    ).run(ids[3]!);
    db.close();
    const { recordings, quit } = await app(dataDir);
    onTestFinished(quit);
    // Enumeration does not turn legacy inventory into a playback write.
    const migrationLock = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      migrationLock.exec("begin immediate");
      await expect(recordings.resume()).rejects.toMatchObject({ error: { kind: "unexpected" } });
    } finally {
      migrationLock.exec("rollback");
      migrationLock.close();
    }

    expect((await recordings.resume()).items.map(({ recording }) => recording.id)).toEqual([
      ids[0],
    ]);

    for (const id of ids.toReversed())
      expect((await recordings.copy(id))?.progress).toEqual(
        id === ids[3] ? null : { position: 33, duration: 90 },
      );
    expect(
      (await recordings.resume()).items.map(({ recording, progress }) => [
        recording.id,
        progress.at,
      ]),
    ).toEqual(ids.slice(0, 3).map((id) => [id, null]));
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);

    try {
      await recordings.recordProgress(ids[2]!, 0, 90);
      await recordings.recordProgress(ids[1]!, 120, 90);
    } finally {
      clock.mockRestore();
    }

    expect(
      (await recordings.resume()).items.map(({ recording, progress }) => [
        recording.id,
        progress.position,
        progress.at,
      ]),
    ).toEqual([
      [ids[1], 90, now],
      [ids[2], 0, now],
      [ids[0], 33, null],
    ]);
    const lock = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      lock.exec("alter table profile_copy_progress rename to unavailable_progress");
      await expect(recordings.resume()).rejects.toMatchObject({ error: { kind: "unexpected" } });
    } finally {
      lock.exec("alter table unavailable_progress rename to profile_copy_progress");
      lock.close();
    }

    expect((await recordings.resume()).items).toHaveLength(3);
  });

  it("retains the user's watch time when a failed recording save retries after a newer write", async () => {
    const { recordings, channel } = await connected();
    const ids: string[] = [];

    for (let i = 0; i < 2; i++) {
      const started = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

      if (started.kind !== "started") throw new Error("Not started");
      ids.push(started.recording.id);
      await recordings.stop(started.recording.id);
    }

    await recordings.recordProgress(ids[0]!, 1, 90);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);

    try {
      await refusedProgress(() => recordings.recordProgress(ids[0]!, 42, 90));
      clock.mockReturnValue(now + 1);
      await recordings.recordProgress(ids[1]!, 0, 90);
      clock.mockReturnValue(now + 10_001);
      await recordings.check();
    } finally {
      clock.mockRestore();
    }

    expect(
      (await recordings.resume()).items.map(({ recording, progress }) => [
        recording.id,
        progress.position,
        progress.at,
      ]),
    ).toEqual([
      [ids[1], 0, now + 1],
      [ids[0], 42, now],
    ]);
  });

  it("deletes what was saved for a recording's subtitles with it, and only its own", async () => {
    const clock = movableClock();
    const { channel, recordings, savedSubtitles } = await connected({ maxConnections: 2 });
    const ids: string[] = [];
    const stop = Date.now() + 10_000;

    for (const name of [TRACKS, GUIDED]) {
      const answer = await recordings.start(channel(name), stop, {});

      if (answer.kind !== "started") throw new Error("Not started");
      ids.push(answer.recording.id);
    }

    await clock.passTo(stop);
    await until(recordings.list, (list) => list.every((each) => each.status.kind === "complete"));
    const files = ids.map((id) => subtitlesOfCopy(id, { kind: "movie", id }));

    for (const file of files) await savedSubtitles.timing(file, DEFAULT_SUBTITLE_TIMING);
    await recordings.remove(ids[0]!);
    expect(await savedSubtitles.read(files[0]!)).toBeNull();
    expect(await savedSubtitles.read(files[1]!)).not.toBeNull();
  });

  it("pauses at the space recordings may take and goes on once there is room, keeping every file", async () => {
    const { dataDir, channel, recordings, provider } = await connected();
    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    await until(recordings.list, ([first]) => (first?.bytes ?? 0) > 0);
    const { used } = await recordings.setLimits({ keepFree: 0, space: 1 });
    expect(used).toBeGreaterThan(0);
    const [paused] = await until(recordings.list, ([first]) => first?.status.kind === "paused");
    expect(paused?.status).toEqual({ kind: "paused", why: "space" });
    expect(await allClosed(provider)).toBe(true);
    const beforeResume = await readFile((await fileOf(dataDir, paused!)).path);
    expect(beforeResume.length).toBe(paused?.bytes);

    await recordings.setLimits({ keepFree: 0, space: null });

    const [going] = await until(
      recordings.list,
      ([first]) => first?.status.kind === "recording" && first.bytes > paused!.bytes,
    );

    expect(going?.gaps).toEqual([
      { from: expect.any(Number), to: expect.any(Number), why: "space" },
    ]);
    const afterResume = await readFile((await fileOf(dataDir, going!)).path);
    expect(afterResume.subarray(0, beforeResume.length)).toEqual(beforeResume);
    await recordings.stop(answer.recording.id);
  });

  it("starts nothing while the disk has less free than it keeps, asking the provider nothing", async () => {
    const { dataDir, channel, recordings, provider } = await connected();
    await recordings.setLimits({ keepFree: Number.MAX_SAFE_INTEGER, space: null });
    // As on a fresh profile, its folder isn't there yet: its disk is still measured.
    await rm(join(dataDir, "recordings"), { recursive: true });
    const asked = () => [provider.streamRequests(), provider.guideRequests()];
    const before = asked();
    await expect(recordings.start(channel(TRACKS), Date.now() + 60_000, {})).rejects.toMatchObject({
      error: { kind: "unexpected", detail: "There isn't enough free space to record." },
    });
    expect(asked()).toEqual(before);
    expect(await recordings.list()).toEqual([]);
  });

  it("keeps both of a folder and a limit changed at once, also after a relaunch", async () => {
    const { dataDir, recordings, quit } = await connected();
    const folder = join(await tempDir(), "Mr. Streamer");
    await Promise.all([
      recordings.setFolder(folder),
      recordings.setLimits({ keepFree: 1024 ** 3, space: 2 * 1024 ** 3 }),
    ]);
    const kept = { folder, keepFree: 1024 ** 3, space: 2 * 1024 ** 3 };
    expect(await recordings.storage()).toMatchObject(kept);
    await quit();
    const again = await app(dataDir);
    onTestFinished(again.quit);
    expect(await again.recordings.storage()).toMatchObject(kept);
  });

  it("records into the folder the viewer chose, deletes from there, and leaves folders it didn't make", async () => {
    const clock = movableClock();
    const { dataDir, channel, recordings, quit } = await connected();
    const folder = join(await tempDir(), "Mr. Streamer");
    expect((await recordings.setFolder(folder)).folder).toBe(folder);
    const stop = Date.now() + 10_000;
    const answer = await recordings.start(channel(TRACKS), stop, {});

    if (answer.kind !== "started") throw new Error("Not started");
    const { id } = answer.recording;
    await clock.passTo(stop);
    await until(recordings.list, ([first]) => first?.status.kind === "complete");
    expect(readdirSync(join(folder, id)).filter((name) => name.endsWith(".ts"))).toHaveLength(1);
    expect(existsSync(join(dataDir, "recordings", id))).toBe(false);
    await quit();

    // Beside it, a folder of another app's named like a recording's, and one this app made and a
    // crash left without its record.
    const theirs = join(folder, "00000000-0000-4000-8000-0000000000aa");
    const stray = join(folder, "00000000-0000-4000-8000-0000000000bb");
    await mkdir(theirs);
    await mkdir(stray);
    await writeFile(join(stray, ".mrstreamer-recording"), join(dataDir, "recordings"));
    // Another profile's, recording to the same folder.
    const other = join(folder, "00000000-0000-4000-8000-0000000000cc");
    await mkdir(other);
    await writeFile(join(other, ".mrstreamer-recording"), join(await tempDir(), "recordings"));
    const again = await app(dataDir);
    onTestFinished(again.quit);
    expect(existsSync(theirs)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(stray)).toBe(false);
    expect((await again.recordings.storage()).folder).toBe(folder);
    expect((await again.recordings.list())[0]?.status).toEqual({ kind: "complete" });
    await again.recordings.remove(id);
    expect(existsSync(join(folder, id))).toBe(false);

    // A chosen folder that isn't there, as on a drive not plugged in, isn't made anew.
    await rm(folder, { recursive: true });
    await expect(
      again.recordings.start(channel(TRACKS), Date.now() + 1000, {}),
    ).rejects.toMatchObject({
      error: {
        detail:
          "The folder for recordings isn't there. Connect its drive, or choose it again in Settings.",
      },
    });
    expect(existsSync(folder)).toBe(false);
  });

  // An empty folder left at the chosen folder's place, as a drive's mount point while it is away.
  for (const { when, stale } of [
    { when: "capturing", stale: false },
    { when: "starting", stale: false },
    { when: "capturing", stale: true },
  ] as const)
    it(`records nothing into an empty folder at the chosen folder's place, and goes on there once it is back (${when}${stale ? ", stale failed marker" : ""})`, async () => {
      // Starting, the first request answers nothing, so the start waits for its program table.
      let asked = 0;

      const { dataDir, subscriptionId, channel, recordings, quit, provider } = await connected({
        streams: (_source, out) => {
          asked++;

          if (when === "capturing" || asked > 1) out.write(fixture("h264-aac.mpegts"));
        },
      });

      const chosen = join(await tempDir(), "Mr. Streamer");
      await recordings.setFolder(chosen);
      recordings.start(channel(TRACKS), Date.now() + 60_000, {}).catch(() => {});
      let data = dataDir;

      if (when === "capturing") {
        await until(recordings.list, ([first]) => (first?.bytes ?? 0) > 0);
        await recordings.leave("away");
      } else {
        await until(
          async () => provider.streamRequests(),
          (requests) => requests > 0,
        );
        // What a crash would leave on disk now; the quit then takes out the folder the start made,
        // so its record is all there is, as when the crash came before its folder was made.
        data = await tempDir();
        await cp(dataDir, data, { recursive: true });
      }

      await quit();
      const [id] = readdirSync(chosen).filter((name) => !name.startsWith("."));
      expect(id === undefined).toBe(when === "starting");

      const before = id
        ? readdirSync(join(chosen, id))
            .filter((name) => name.endsWith(".ts"))
            .reduce((sum, name) => sum + statSync(join(chosen, id, name)).size, 0)
        : 0;

      await rename(chosen, `${chosen}.away`);
      await mkdir(chosen);

      if (stale) {
        await writeFile(join(chosen, ".mrstreamer-storage"), "another-storage-folder");
        await mkdir(join(chosen, id!));
        await writeFile(join(chosen, id!, ".mrstreamer-failed"), "");
      }

      const requests = provider.streamRequests();
      const again = await app(data);
      onTestFinished(again.quit);

      try {
        await again.library.refresh(subscriptionId);
        await again.recordings.check();
        await new Promise((resolve) => setTimeout(resolve, 500));
        const [paused] = await again.recordings.list();
        expect(paused?.status).toMatchObject({ kind: "paused" });

        if (!stale)
          await expect(
            again.recordings.start(channel(TRACKS), Date.now() + 60_000, {}),
          ).rejects.toMatchObject({
            error: {
              detail:
                "The folder for recordings isn't there. Connect its drive, or choose it again in Settings.",
            },
          });
        expect(provider.streamRequests()).toBe(requests);
        expect(readdirSync(chosen).sort()).toEqual(
          stale ? [".mrstreamer-storage", id!].sort() : [],
        );
        // Chosen again, as the refusal says, that empty folder takes new recordings, but this one
        // goes on only in the folder it began in.
        await again.recordings.setFolder(chosen);
        await again.recordings.check();
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(provider.streamRequests()).toBe(requests);
        expect(readdirSync(chosen).sort()).toEqual(
          stale ? [".mrstreamer-storage", id!].sort() : [".mrstreamer-storage"],
        );

        if (stale) expect(existsSync(join(chosen, id!, ".mrstreamer-failed"))).toBe(true);
      } finally {
        await rm(chosen, { recursive: true });
        await rename(`${chosen}.away`, chosen);
      }

      // Back, and chosen again too, its mark stays: it goes on there, the same recording, appended
      // to its file.
      await again.recordings.setFolder(chosen);
      await again.recordings.check();

      const [going] = await until(
        again.recordings.list,
        ([first]) => first?.status.kind === "recording" && first.bytes > before,
      );

      expect(going?.status.kind).toBe("recording");
      expect(going?.bytes).toBeGreaterThan(before);
      expect(readdirSync(chosen).filter((name) => !name.startsWith("."))).toEqual([going!.id]);
      expect(
        readdirSync(join(chosen, going!.id)).filter((name) => name.endsWith(".ts")),
      ).toHaveLength(1);
      await again.recordings.stop(going!.id);
    });

  it("dates the gap of one a crash left on a drive away from its file's last write, through another relaunch and another recording", async () => {
    const { dataDir, subscriptionId, channel, recordings, quit } = await connected();
    const chosen = join(await tempDir(), "Mr. Streamer");
    await recordings.setFolder(chosen);
    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Not started");
    const { id } = answer.recording;
    await until(recordings.list, ([first]) => (first?.bytes ?? 0) > 0);
    // What a crash would leave: recordings.json as it was while it captured.
    const crashed = await tempDir();
    await cp(dataDir, crashed, { recursive: true });
    await recordings.leave("away");
    await quit();
    const [name] = readdirSync(join(chosen, id)).filter((each) => each.endsWith(".ts"));
    const written = statSync(join(chosen, id, name!)).mtimeMs;
    await rename(chosen, `${chosen}.away`);
    await mkdir(chosen);

    // Away: another recording, beside recordings.json, writes recordings.json meanwhile.
    const away = await app(crashed);
    await away.library.refresh(subscriptionId);
    await away.recordings.setFolder(join(crashed, "recordings"));
    const other = await away.recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (other.kind !== "started") throw new Error("Not started");
    await away.recordings.stop(other.recording.id);
    await away.recordings.leave("away");
    await away.quit();
    await rm(chosen, { recursive: true });
    await rename(`${chosen}.away`, chosen);

    const again = await app(crashed);
    onTestFinished(again.quit);
    await again.library.refresh(subscriptionId);
    await again.recordings.check();

    const going = await until(
      async () => (await again.recordings.list()).find((each) => each.id === id),
      (found) => found?.status.kind === "recording",
    );

    expect(going?.gaps).toEqual([
      { from: Math.min(written, answer.recording.stop), to: expect.any(Number), why: "away" },
    ]);
    await again.recordings.stop(id);
  });

  it("records nothing into an empty folder put at the chosen folder's place while its playlist is read again", async () => {
    // An M3U subscription reads its playlist again for a channel's stream after a restart.
    const provider = await fakeProvider({ live: true, slotReleaseMs: 0 });
    const tracks = provider.catalogue.channels.find((each) => each.name === TRACKS)!;
    const playlist = `#EXTM3U\n#EXTINF:-1,${TRACKS}\n${provider.url}/live/demo/demo/${tracks.streamId}.ts\n`;
    let held: Promise<void> | null = null;
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();

    const host = createServer(async (_request, response) => {
      if (held) {
        asked.resolve();
        await held;
      }

      response.writeHead(200, { "Content-Type": "audio/x-mpegurl" }).end(playlist);
    });

    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      answer.resolve();
      host.closeAllConnections();
      host.close();
    });
    const address = host.address();

    if (!address || arkType.keywords.string.root.allows(address)) throw new Error("No address");
    const dataDir = await tempDir();
    const before = await app(dataDir);

    const { id: subscriptionId } = await before.subscriptions.add({
      server: `http://127.0.0.1:${address.port}/playlist.m3u`,
      username: "",
      password: "",
    });

    await before.library.refresh(subscriptionId);
    const channel = (await before.library.channels({})).find((each) => each.title === TRACKS)!;
    const chosen = join(await tempDir(), "Mr. Streamer");
    await before.recordings.setFolder(chosen);
    await before.quit();

    const { recordings, quit } = await app(dataDir);
    onTestFinished(quit);
    held = answer.promise;
    const starting = recordings.start({ subscriptionId, id: channel.id }, Date.now() + 60_000, {});
    starting.catch(() => {});
    await asked.promise;
    // The drive goes while the playlist is read, leaving its mount point's empty folder.
    await rename(chosen, `${chosen}.away`);
    await mkdir(chosen);
    answer.resolve();
    await expect(starting).rejects.toMatchObject({
      error: {
        detail:
          "The folder for recordings isn't there. Connect its drive, or choose it again in Settings.",
      },
    });
    expect(readdirSync(chosen)).toEqual([]);
    expect(await recordings.list()).toEqual([]);
    expect(await allClosed(provider)).toBe(true);
  });

  it("leaves a storage file it can't read as it is, and starts or changes nothing meanwhile", async () => {
    const { dataDir, channel, provider, quit } = await connected();
    await quit();
    const path = join(dataDir, "recordings", "storage.json");
    await mkdir(join(dataDir, "recordings"), { recursive: true });
    const unreadable = JSON.stringify({ version: 2, keepFree: 0, space: null });
    await writeFile(path, unreadable);
    const { recordings, quit: quitAgain } = await app(dataDir);
    onTestFinished(quitAgain);

    const unread = {
      error: { kind: "unexpected", detail: "Recording settings could not be read." },
    };

    await expect(recordings.storage()).rejects.toMatchObject(unread);
    await expect(recordings.setLimits({ keepFree: 0, space: null })).rejects.toMatchObject(unread);
    await expect(recordings.start(channel(TRACKS), Date.now() + 60_000, {})).rejects.toMatchObject(
      unread,
    );
    expect(await readFile(path, "utf8")).toBe(unreadable);
    expect(provider.streamRequests()).toBe(0);
  });

  it("leaves a recordings file it can't read as it is, and records or schedules nothing meanwhile", async () => {
    const { dataDir, channel, provider } = await connected();
    const path = join(dataDir, "recordings", "recordings.json");
    await mkdir(join(dataDir, "recordings"), { recursive: true });

    const slot: RecordingPlan = {
      kind: "slot",
      channel: channel(TRACKS),
      days: [0, 1, 2, 3, 4, 5, 6],
      at: 0,
      minutes: 30,
      title: "Night",
      padding: { before: 0, after: 0 },
    };

    const unread = { error: { kind: "unexpected", detail: "Recordings could not be read." } };

    for (const unreadable of ["{ not json", JSON.stringify({ version: 2, recordings: [] })]) {
      await writeFile(path, unreadable);
      const { recordings } = await app(dataDir);
      await expect(recordings.list()).rejects.toMatchObject({ error: { kind: "unexpected" } });
      await expect(
        recordings.start(channel(TRACKS), Date.now() + 60_000, {}),
      ).rejects.toMatchObject({ error: { kind: "unexpected" } });
      // A schedule saved now would never record: no check runs until the file can be read.
      await expect(recordings.schedule(slot)).rejects.toMatchObject(unread);
      expect(await readFile(path, "utf8")).toBe(unreadable);
    }

    expect(existsSync(join(dataDir, "recordings", "schedules.json"))).toBe(false);
    expect(provider.streamRequests()).toBe(0);
  });
});

it("publishes recording progress invalidations for the original owner on immediate and retry success only", async () => {
  const dataDir = await tempDir();

  const runtime = runtimeFor(
    mainLayer({
      ...testConfig(dataDir),
      profiles: {
        consent: { read: Effect.succeed(true), write: () => Effect.void },
        stopInteractive: () => Effect.void,
      },
    }),
  );

  onTestFinished(() => runtime.dispose());
  const provider = await fakeProvider({ live: true });
  const subscriptions = await promised(runtime, Subscriptions);
  const library = await promised(runtime, Library);
  const recordings = await promised(runtime, Recordings);
  const { id: subscriptionId } = await subscriptions.add(demoLogin(provider));
  await library.refresh(subscriptionId);
  const source = provider.catalogue.channels.find((each) => each.name === TRACKS)!;

  const answer = await recordings.start(
    { subscriptionId, id: String(source.streamId) },
    Date.now() + 60_000,
    {},
  );

  if (answer.kind !== "started") throw new Error("Not started");
  const { id } = answer.recording;
  const profiles = await promised(runtime, ProfileSessions);
  const original = await profiles.active();
  const other = await profiles.create("Other", original);
  const captured = await profiles.switch(other.id, original);
  const service = await runtime.runPromise(Recordings);
  const changes = await collect(runtime, service.progressChanges);
  await recordings.recordProgress(id, 11, 90, captured);
  await vi.waitFor(() => expect(changes).toEqual([{ owner: captured, id }]));
  await refusedProgress(() => recordings.recordProgress(id, 42, 90, captured));
  expect(changes).toHaveLength(1);

  await profiles.switch(original.id, captured);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_001);

  try {
    await recordings.check();
  } finally {
    clock.mockRestore();
  }

  await vi.waitFor(() =>
    expect(changes).toEqual([
      { owner: captured, id },
      { owner: captured, id },
    ]),
  );
  await refusedProgress(() => recordings.recordProgress(id, 55, 90, captured));
  const current = await profiles.active();
  await profiles.remove(captured.id, current);
  const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 20_002);

  try {
    await recordings.check();
  } finally {
    later.mockRestore();
  }

  expect(changes).toHaveLength(2);
});
