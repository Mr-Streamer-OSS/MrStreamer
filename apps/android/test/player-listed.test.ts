import { describe, expect, it, vi } from "vitest";
import { sourcesOwner } from "../src/connect/sources.ts";
import { intentRegistry } from "../src/library/intents.ts";
import { libraryModel } from "../src/library/model.ts";
import { startEntries } from "../src/play-entry/entries.ts";
import type { Authority, Credentials } from "../src/platform/credentials.ts";
import type { PlayIntent } from "../src/player/intent.ts";
import type {
  Admission,
  NativeFailure,
  NativePlayer,
  Observation,
  Release,
  Track,
} from "../src/player/native.ts";
import { playerOwner, type Settled } from "../src/player/player.ts";
import { listedFirst } from "../src/player/listed.ts";
import type { MediaPreferences } from "../src/player/preferences.ts";
import { sourceStreams } from "../src/player/resolve.ts";
import { fixture } from "./library-fixture.ts";
import { nothingSaved } from "./nothing-saved.ts";

// A playlist's channel plays, live or recorded, at the address its loaded list has
// (src/player/listed.ts), and is resolved when that fails (src/player/player.ts): the saved
// sources, the resolver and the player together, against a playlist host and a native player that
// only record what they are asked.

vi.mock("expo", () => ({
  requireNativeModule: () => {
    throw new Error("tests pass their own native module");
  },
}));

/** Waits for what `check` looks at, looking again at the end of each turn rather than every 50 ms. */
const waitFor = <T>(check: () => T) => vi.waitFor(check, { interval: 0 });

const NOW = Date.UTC(2026, 10, 3, 12);
const HOUR = 60 * 60 * 1000;
const LINK = "https://lists.example/tv.m3u?token=list-token-1";
const OTHER_LINK = "https://lists.example/tv.m3u?token=list-token-2";

/** A playlist whose stream addresses carry `key`, as a provider that renews them writes it. */
const SPORTS = [
  '#EXTINF:-1 tvg-id="same" group-title="Sports",Sports',
  "http://cdn.example/sports.ts",
];

const WORLD = ['#EXTINF:-1 tvg-id="same" group-title="Adult",World', "http://cdn.example/world.ts"];

const playlist = (key: string, shared = [SPORTS, WORLD]) =>
  [
    '#EXTM3U catchup-days="2"',
    '#EXTINF:-1 tvg-id="news.uk" group-title="News",News',
    `https://cdn.example/news/index.m3u8?key=${key}`,
    '#EXTINF:-1 group-title="Kids;Animation" http-user-agent="Box/1",Cartoons',
    `http://cdn.example/${key}/cartoons.ts`,
    '#EXTINF:-1 group-title="Kids" http-referrer="https://site.example/",Cartoons',
    `http://backup.example/${key}/cartoons.ts`,
    '#EXTINF:-1 group-title="Kids",Cartoons',
    `http://third.example/${key}/cartoons.ts`,
    '#EXTINF:-1 tvg-id="dash",Not played here',
    `http://cdn.example/${key}/dash.mpd`,
    '#EXTINF:-1 catchup="append" catchup-days="3" catchup-source="?utc={utc}&lutc={lutc}",Archive',
    `http://cdn.example/${key}/archive.ts`,
    '#EXTINF:-1 catchup="flussonic" http-user-agent="Box/2",Archive HLS',
    `http://cdn.example/${key}/hls/index.m3u8`,
    '#EXTINF:-1 catchup="xc",Archive XC',
    `http://cdn.example/live/viewer/${key}/7.ts`,
    `#EXTINF:-1 catchup="default" catchup-source="https://cdn.example/${key}/{utc}-{duration}.m3u8",Archive file`,
    `http://cdn.example/${key}/file.ts`,
    "#EXTINF:-1,",
    `http://cdn.example/${key}/unnamed.ts`,
    "#EXTINF:-1,Seen at https://user:pass@cdn.example/named",
    `http://cdn.example/${key}/named.ts`,
    ...Array.from({ length: 60 }, (_, index) => [
      `#EXTINF:-1,Filler ${index}`,
      `http://cdn.example/${key}/filler/${index}.ts`,
    ]).flat(),
    ...shared.flat(),
    '#EXTINF:-1 tvg-id="last",Last',
    `http://cdn.example/${key}/last.ts`,
  ].join("\n");

const live = (channelId: string, sourceId: string): PlayIntent => ({
  kind: "live",
  sourceId,
  channelId,
  title: channelId,
});

const recording = (
  channelId: string,
  sourceId: string,
  window = { start: NOW - HOUR, end: NOW },
  from = NOW - HOUR / 2,
): PlayIntent => ({
  kind: "catch-up",
  sourceId,
  channelId,
  title: channelId,
  window,
  days: 2,
  from,
});

/** A phone signed in to a playlist whose host answers `host.body`, or `host.status`. */
async function phone() {
  const sealed = new Map<string, Authority>();
  const files: string[] = [];
  /** Every look at it moves it on by `step`. */
  const clock = { now: NOW, step: 0 };
  const now = () => (clock.now += clock.step);

  const host = {
    body: playlist("key-1"),
    status: (_read: number) => 200,
    /** What the host waits for before it answers a read, counted from 1. */
    hold: (_read: number): Promise<void> | undefined => undefined,
    /** What a read waits for after its first piece: rejecting cuts its connection. */
    rest: (_read: number): Promise<void> | undefined => undefined,
  };

  /** Each read of the link: which, and whether it was read to its end or given up. */
  const reads: {
    readonly url: string;
    readonly signal: AbortSignal | null | undefined;
    whole: boolean;
    dropped: boolean;
  }[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const read = { url: String(input), signal: init?.signal, whole: false, dropped: false };
    reads.push(read);
    const { body } = host;
    const rest = host.rest(reads.length);
    const status = host.status(reads.length);
    await host.hold(reads.length);

    if (status !== 200) return new Response("", { status });
    const bytes = new TextEncoder().encode(body);
    let at = 0;

    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (at > 0) await rest;

          if (at >= bytes.length) {
            read.whole = true;

            return controller.close();
          }

          controller.enqueue(bytes.slice(at, (at += 512)));
        },
        cancel() {
          read.dropped = true;
        },
      },
      { highWaterMark: 0 },
    );

    // React Native's types take no stream for a body; the tests' fetch has one all the same.
    return Object.defineProperty(new Response(null), "body", { value: stream });
  };

  const credentials: Credentials = {
    read: async (id) => sealed.get(id) ?? null,
    mark: async () => "mark",
    write: async (id, authority) => (sealed.set(id, authority), "mark"),
    remove: async (id) => void sealed.delete(id),
    retain: async () => {},
  };

  const sources = sourcesOwner({
    saved: nothingSaved,
    credentials,
    readJson: () => ({ kind: "missing" }),
    writeJson: (_, value) => void files.push(JSON.stringify(value)),
    fetch: fetchImpl,
    userAgent: "test",
  });

  const channels = () => {
    const state = sources.state.get();

    return state.kind === "ready" ? state.sources[0]?.channels : undefined;
  };

  const listed = () => waitFor(() => expect(channels()?.kind).toBe("ready"));

  await sources.restore();
  const connected = await sources.connect({ server: LINK, username: "", password: "" });

  if (connected.kind !== "connected") throw new Error("not connected");
  await listed();
  reads.length = 0;

  return {
    id: connected.id,
    sources,
    host,
    reads,
    files,
    sealed,
    channels,
    listed,
    credentials,
    clock,
    now,
    /** Reads the playlist for every tap, as the app does without a loaded list. */
    resolve: sourceStreams({ credentials, fetch: fetchImpl, userAgent: "test", now }),
  };
}

/** Lets what a read's last piece set going finish: it waits on nothing but promises. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * The app's player over a native one that records what it was given, says what a test says, and
 * reports as PlayerOwner.kt does: preparing once admitted, stopped then released once ended.
 */
const PREFERENCES: MediaPreferences = {
  speed: 1.5,
  text: "off",
  audio: { language: "nl", label: "Dutch", codec: "audio/mp4a-latm", height: null, bitrate: null },
};

async function playing(withList = true) {
  const app = await phone();
  const observers = new Set<(event: Observation) => void>();
  const releases = new Set<(event: Release) => void>();
  const admitted: Admission[] = [];
  const speeds: number[] = [];
  const tracks = new Set<(event: { attempt: string; tracks: readonly Track[] }) => void>();
  const chosen: (string | null)[] = [];

  /** What the native player waits for before it says a connection is closed. */
  const closing: { until: Promise<void>; outcome: Release["outcome"] } = {
    until: Promise.resolve(),
    outcome: "connections-closed",
  };

  let current: Admission | null = null;

  const observe = (change: Partial<Observation>) => {
    const { attempt, mode } = admitted.at(-1)!;

    for (const observer of observers)
      observer({
        attempt,
        phase: "playing",
        positionMs: 0,
        durationMs: null,
        bufferedMs: 0,
        live: mode === "live",
        seekable: false,
        speed: 1,
        failure: null,
        ...change,
      });
  };

  const end = () => {
    if (!current) return;
    const { attempt, sourceId = "" } = current;
    current = null;
    observe({ attempt, phase: "stopped" });
    void closing.until.then(() => {
      for (const listener of releases)
        listener({
          attempt,
          hold: { kind: "source", sourceId },
          outcome: closing.outcome,
        });
    });
  };

  const answered = async () => true;

  const native: NativePlayer = {
    admit: async (admission) => {
      end();
      current = admission;
      admitted.push(admission);
      observe({ phase: "preparing" });
    },
    pause: answered,
    resume: answered,
    seek: answered,
    setSpeed: async (_, speed) => speeds.push(speed) > 0,
    setQuality: answered,
    setAudio: async (_, track) => chosen.push(track) > 0,
    setText: async (_, track) => chosen.push(track) > 0,
    stop: async (attempt) => {
      if (attempt !== current?.attempt) return false;
      end();

      return true;
    },
    addListener: (event: string, listener: (event: never) => void) => {
      if (event === "onState") observers.add(listener as (event: Observation) => void);

      if (event === "onReleased") releases.add(listener as (event: Release) => void);

      if (event === "onTracks")
        tracks.add(listener as typeof tracks extends Set<infer L> ? L : never);

      return { remove() {} };
    },
  };

  /** One failure, which PlayerOwner.kt reports twice: as the error, then with the player's state. */
  const fail = (failure: Partial<NativeFailure>, positionMs = 0, seekable = false) => {
    const { attempt } = admitted.at(-1)!;

    for (let report = 0; report < 2; report++)
      observe({
        attempt,
        phase: "failed",
        positionMs,
        seekable,
        failure: { kind: "http", code: "ERROR_CODE_IO_BAD_HTTP_STATUS", status: null, ...failure },
      });
  };

  /** Declares a sound and subtitles the saved choices apply to. */
  const declare = () => {
    const track = { width: null, height: null, bitrate: null, supported: true };
    const text = { ...track, type: "text", codec: "text/vtt", channels: null } as const;
    const audio = { ...track, type: "audio", codec: "audio/mp4a-latm", channels: 2 } as const;

    for (const listener of tracks)
      listener({
        attempt: admitted.at(-1)!.attempt,
        tracks: [
          { ...audio, id: "0:0", language: "en", label: "English", selected: true },
          { ...audio, id: "0:1", language: "nl", label: "Dutch", selected: false },
          { ...text, id: "1:0", language: "en", label: "English", selected: true },
        ],
      });
  };

  const settled: Settled[] = [];

  const { credentials, now, resolve, sources } = app;

  const platform = {
    credentials,
    playlist: sources.playlist,
    adult: sources.adult,
    userAgent: "test",
    now,
  };

  const streams = withList ? listedFirst(resolve, platform) : { resolve };

  const player = playerOwner(
    native,
    streams.resolve,
    { read: () => PREFERENCES, write() {} },
    "listed" in streams ? streams.listed : undefined,
  );

  player.onSettled((each) => settled.push(each));
  const urls = () => admitted.map((each) => each.url);
  const given = (count: number) => waitFor(() => expect(admitted.length).toBe(count));

  const failed = () => waitFor(() => expect(player.state.get()).toMatchObject({ phase: "failed" }));

  return {
    ...app,
    player,
    admitted,
    urls,
    given,
    failed,
    observe,
    fail,
    settled,
    speeds,
    closing,
    native,
    chosen,
    declare,
    /** What Close on its notification does: ends whatever the native player has. */
    close: end,
  };
}

/** What the player is asked to play for `channelId` when `body` is read for it. */
async function main(channelId: string, body: string) {
  const { id, player, host, admitted, given } = await playing(false);
  host.body = body;
  player.play(live(channelId, id));
  await given(1);

  return admitted[0];
}

const FAILURES: [string, Partial<NativeFailure>][] = [
  ["HTTP 401", { status: 401 }],
  ["HTTP 403", { status: 403 }],
  ["HTTP 404", { status: 404 }],
  ["HTTP 458", { status: 458 }],
  ["HTTP 502", { status: 502 }],
  ["a host that moved", { kind: "network" }],
  ["an answer that is no stream", { kind: "format" }],
];

const LAST = "http://cdn.example/key-1/last.ts";

/** An admission but for its attempt, and whether it is a first try from a loaded list. */
const played = (each: Admission) => ({ ...each, attempt: null, listed: null });

/** Whether a tap on `channelId`, live unless `intent` is another, reads the playlist. */
async function taps(
  app: Awaited<ReturnType<typeof playing>>,
  channelId: string,
  intent: (channelId: string, sourceId: string) => PlayIntent = live,
) {
  const { id, player, reads, admitted, given } = app;
  const [count, before] = [admitted.length, reads.length];
  player.play(intent(channelId, id));
  await given(count + 1);

  return reads.length > before ? "reads" : "listed";
}

describe("a channel of a loaded playlist", () => {
  it("plays with nothing read, exactly as when the playlist is read for it", async () => {
    const { id, player, reads, admitted, given, channels } = await playing();
    const main = await playing(false);
    const now = channels();
    const rows = now?.kind === "ready" ? now.rows : [];
    expect(rows.length).toBeGreaterThan(60);

    for (const [index, row] of rows.entries()) {
      const channelId = row.key.slice(id.length + 1);
      player.play(live(channelId, id));
      main.player.play(live(channelId, main.id));
      await Promise.all([given(index + 1), main.given(index + 1)]);
    }

    expect(admitted.map(played)).toEqual(main.admitted.map(played));
    expect(admitted[1]).toMatchObject({ headers: { "User-Agent": "Box/1" } });
    expect(reads).toEqual([]);
    expect(main.reads.length).toBe(rows.length);
  });

  it("plays its own address whatever order a newer list has, before and after that shows", async () => {
    const { id, sources, player, reads, host, urls, given, listed, channels } = await playing();
    const late = Promise.withResolvers<void>();

    const tap = async (title: string) => {
      const now = channels();
      const rows = now?.kind === "ready" ? now.rows : now?.channels;
      const row = rows?.find((each) => each.title === title);
      const count = urls().length;
      player.play(live(row!.key.slice(id.length + 1), id));
      await given(count + 1);

      return urls().at(-1);
    };

    expect(await tap("Sports")).toBe("http://cdn.example/sports.ts");
    host.body = playlist("key-1", [WORLD, SPORTS]);
    host.rest = (read) => (read === 1 ? late.promise : undefined);
    sources.retry(id);
    await waitFor(() => expect(reads.length).toBe(1));
    expect(await tap("Sports")).toBe("http://cdn.example/sports.ts");
    expect(channels()?.kind).toBe("loading");
    late.resolve();
    await listed();
    expect(await tap("Sports")).toBe("http://cdn.example/sports.ts");
  });

  it("plays from the newest list, never from one asked for before it that answers late", async () => {
    const { id, sources, player, reads, host, urls, given, listed, channels } = await playing();
    const late = Promise.withResolvers<void>();
    // The first list asked for is held.
    host.hold = (read) => (read === 1 ? late.promise : undefined);
    host.body = playlist("key-late");
    sources.retry(id);
    await waitFor(() => expect(reads.length).toBe(1));
    host.body = playlist("key-2");
    sources.retry(id);
    await listed();
    late.resolve();
    // Nobody waits for it any more: it is let go of, and says nothing of the list shown.
    await waitFor(() => expect(reads[0]).toMatchObject({ dropped: true, whole: false }));
    await settle();
    expect(channels()?.kind).toBe("ready");
    player.play(live("last", id));
    await given(1);
    expect(urls()).toEqual(["http://cdn.example/key-2/last.ts"]);
  });

  it("is looked for in the playlist of a link saved since, and not at all once removed", async () => {
    const { id, sources, sealed, player, reads, host, urls, given, failed } = await playing();
    host.body = playlist("key-other");
    // The new login is saved before the source signs in with it.
    sealed.set(id, { kind: "m3u", link: OTHER_LINK });
    player.play(live("last", id));
    await given(1);
    expect(urls()).toEqual(["http://cdn.example/key-other/last.ts"]);
    expect(reads.map((read) => read.url)).toEqual([OTHER_LINK]);

    await sources.remove(id);
    player.play(live("last", id));
    await failed();
    expect(player.state.get()).toMatchObject({ failure: { error: { kind: "needs-secret" } } });
    expect(urls().length).toBe(1);
  });

  it("shows a failure once it played, and Try again resolves it", async () => {
    const { id, player, reads, host, urls, given, observe, fail } = await playing();
    host.body = playlist("key-2");
    player.play(live("last", id));
    await given(1);
    // As a notice that the address expired plays, and ends.
    observe({ phase: "playing" });
    fail({ kind: "network" }, 9_000);
    expect(player.state.get()).toMatchObject({ phase: "failed", failure: { kind: "native" } });
    expect(reads).toEqual([]);
    player.retry();
    await given(2);
    expect(urls()).toEqual([LAST, "http://cdn.example/key-2/last.ts"]);
  });
});

describe("a listed address that fails before it played", () => {
  it.each(FAILURES)(
    "gives way after %s to the one the playlist has now, in the same attempt",
    async (_, failure) => {
      const { id, player, reads, host, urls, given, observe, fail, settled } = await playing();
      host.body = playlist("key-2");
      const attempt = player.play(live("Cartoons|Cartoons", id));
      await given(1);
      fail(failure);
      expect(player.state.get()).toMatchObject({ attempt, phase: "preparing", failure: null });
      await given(2);
      expect(urls()).toEqual([
        "http://backup.example/key-1/cartoons.ts",
        "http://backup.example/key-2/cartoons.ts",
      ]);
      expect(reads.length).toBe(1);
      observe({ phase: "playing", positionMs: 5 });
      expect(player.state.get()).toMatchObject({ attempt, phase: "playing", positionMs: 5 });
      expect(settled).toEqual([]);
      await player.stop();
      expect(settled).toMatchObject([{ phase: "stopped" }]);
    },
  );

  it("is let go of before the next is opened, which is asked for as ever", async () => {
    const { id, player, reads, host, admitted, given, fail, closing } = await playing();
    const closed = Promise.withResolvers<void>();
    closing.until = closed.promise;
    host.body = playlist("key-2");
    player.play(live("news.uk", id));
    await given(1);
    fail({ status: 403 });
    await settle();
    expect([admitted.length, reads.length]).toEqual([1, 0]);
    closed.resolve();
    await given(2);
    expect(admitted[1]).toEqual({
      ...(await main("news.uk", playlist("key-2"))),
      attempt: admitted[0]!.attempt,
    });
    // Only the first is one the native player asks for once.
    expect(admitted.map((each) => each.listed)).toEqual([true, undefined]);
  });

  it("is a failure as ever when its reader may still be open, with no second one opened", async () => {
    const { id, player, reads, admitted, given, failed, fail, closing } = await playing();
    closing.outcome = "unconfirmed";
    player.play(live("last", id));
    await given(1);
    fail({ status: 404 });
    await failed();
    expect(player.state.get()).toMatchObject({
      failure: { kind: "native", failure: { status: 404 } },
    });
    expect([admitted.length, reads.length]).toEqual([1, 0]);
    expect(await player.release(() => true)).toEqual([]);
  });

  it("starts nothing by itself once the viewer paused it, however often its failure is told", async () => {
    const { id, player, reads, admitted, given, observe, fail } = await playing();
    player.play(live("last", id));
    await given(1);
    observe({ phase: "paused" });
    fail({ status: 404 });
    // Watch opened again asks for the player's state once more.
    fail({ status: 404 });
    expect(player.state.get()).toMatchObject({ phase: "failed" });
    await settle();
    expect([admitted.length, reads.length]).toEqual([1, 0]);
  });

  it("plays a channel that is slow to start, at the same address", async () => {
    const { id, player, urls, given, observe, fail } = await playing();
    player.play(live("last", id));
    await given(1);
    fail({ status: 404 });
    await given(2);
    observe({ phase: "playing" });
    expect(urls()).toEqual([LAST, LAST]);
    expect(player.state.get()).toMatchObject({ phase: "playing", failure: null });
  });

  it.each<[string, (app: Awaited<ReturnType<typeof playing>>) => void | Promise<void>, object]>([
    [
      "is gone from the playlist",
      ({ host }) => void (host.body = "#EXTM3U"),
      { kind: "channel-not-found" },
    ],
    [
      "has a link that is refused",
      ({ host }) => void (host.status = () => 403),
      { kind: "incomplete-login" },
    ],
    [
      "can't be reached",
      ({ host }) =>
        void (host.hold = async () => {
          throw new TypeError("Network request failed");
        }),
      { kind: "unreachable" },
    ],
    ["was removed", ({ id, sources }) => sources.remove(id), { kind: "needs-secret" }],
  ])("says why, with no address, when the channel or its source %s", async (_, change, error) => {
    const app = await playing();
    const { id, sources, player, files, admitted, given, failed, fail, settled } = app;
    player.play(live("last", id));
    await given(1);
    await change(app);
    fail({ status: 404 });
    await failed();
    expect(player.state.get()).toMatchObject({ failure: { kind: "resolve", error } });
    await player.stop();
    expect(settled).toEqual([]);
    expect(admitted.length).toBe(1);
    expect(await player.release(() => true)).toEqual([]);
    const kept = JSON.stringify([player.state.get(), sources.state.get(), files]);

    for (const secret of ["list-token", "key-1", "cdn.example/"])
      expect(kept).not.toContain(secret);
  });

  it.each(["before it failed", "before it was let go of"])(
    "gives way to the playlist of a link that replaced its own %s",
    async (moment) => {
      const { id, sources, player, reads, host, urls, given, listed, fail, closing } =
        await playing();

      const closed = Promise.withResolvers<void>();
      closing.until = closed.promise;
      player.play(live("last", id));
      await given(1);

      if (moment === "before it was let go of") fail({ status: 403 });
      host.body = playlist("key-other");
      await sources.connect({ server: OTHER_LINK, username: "", password: "" }, undefined, id);
      await listed();
      reads.length = 0;

      if (moment === "before it failed") fail({ status: 403 });
      closed.resolve();
      await given(2);
      expect(urls().at(-1)).toBe("http://cdn.example/key-other/last.ts");
      expect(reads.map((read) => read.url)).toEqual([OTHER_LINK]);
    },
  );

  it.each(["before it was let go of", "while the playlist is read"])(
    "gives way to another channel chosen %s",
    async (moment) => {
      const { id, player, reads, host, urls, given, fail, closing } = await playing();
      const held = Promise.withResolvers<void>();

      if (moment === "while the playlist is read") host.hold = () => held.promise;
      else closing.until = held.promise;
      player.play(live("last", id));
      await given(1);
      fail({ status: 403 });
      await (moment === "while the playlist is read"
        ? waitFor(() => expect(reads.length).toBe(1))
        : settle());
      const attempt = player.play(live("news.uk", id));
      const released = player.release((hold) => hold.kind === "file");
      await given(2);
      held.resolve();
      await settle();
      await settle();
      expect(urls()).toEqual([LAST, "https://cdn.example/news/index.m3u8?key=key-1"]);
      expect(player.state.get()).toMatchObject({ attempt, intent: { channelId: "news.uk" } });
      expect(await released).toEqual([]);

      for (const read of reads) expect(read.signal?.aborted).toBe(true);
    },
  );

  it.each(["before it was let go of", "while the playlist is read"])(
    "is stopped %s, and released for its source",
    async (moment) => {
      const { id, player, reads, host, admitted, given, fail, closing } = await playing();
      const held = Promise.withResolvers<void>();

      if (moment === "while the playlist is read") host.hold = () => held.promise;
      else closing.until = held.promise;
      const attempt = player.play(live("last", id));
      await given(1);
      fail({ status: 403 });
      await (moment === "while the playlist is read"
        ? waitFor(() => expect(reads.length).toBe(1))
        : settle());
      const released = player.release(() => true);
      held.resolve();

      const release = {
        attempt,
        hold: { kind: "source", sourceId: id },
        outcome: "connections-closed",
      };

      // Nothing is held any more while a channel is resolved.
      expect(await released).toEqual(moment === "while the playlist is read" ? [] : [release]);
      await settle();
      expect(player.state.get()).toEqual({ kind: "idle" });
      expect(admitted.length).toBe(1);
    },
  );

  it("is stopped for good when its notification is closed as it fails", async () => {
    const { id, player, reads, native, admitted, given, fail, close, settled } = await playing();
    const { stop } = native;
    const reached = Promise.withResolvers<void>();
    player.play(live("last", id));
    await given(1);
    // Close reaches the native player first: it has nothing left to stop.
    native.stop = async (attempt) => reached.promise.then(() => stop(attempt));
    fail({ status: 403 });
    close();
    reached.resolve();
    await waitFor(() => expect(player.state.get()).toEqual({ kind: "idle" }));
    await settle();
    expect([admitted.length, reads.length, settled.length]).toEqual([1, 0, 0]);
  });

  it.each<[string, (app: Awaited<ReturnType<typeof playing>>) => void | Promise<void>]>([
    ["closed", ({ player }) => player.stop()],
    ["left for another channel", ({ id, player }) => void player.play(live("news.uk", id))],
    ["paused, then closed", ({ player, observe }) => (observe({ phase: "paused" }), player.stop())],
    [
      "paused, refused, then closed",
      ({ player, observe, fail }) => (
        observe({ phase: "paused" }),
        fail({ status: 403 }),
        player.stop()
      ),
    ],
  ])("isn't saved as watched when it is %s before it played", async (_, leave) => {
    const app = await playing();
    app.player.play(live("last", app.id));
    await app.given(1);
    await leave(app);
    await settle();
    expect(app.settled).toEqual([]);
  });

  it("is a failure as ever when the native player can't let go of it", async () => {
    const { id, player, reads, native, given, failed, fail, close } = await playing();
    player.play(live("last", id));
    await given(1);
    native.stop = async () => {
      throw new Error("React context lost");
    };

    fail({ status: 403 });
    await failed();
    expect(player.state.get()).toMatchObject({ failure: { failure: { status: 403 } } });
    expect(reads).toEqual([]);
    // It is the native player's still: closing it there closes it here.
    close();
    expect(player.state.get()).toEqual({ kind: "idle" });
  });

  it("is a failure as ever when the native player refuses it, and the next channel plays", async () => {
    const { id, player, native, urls, given, failed } = await playing();
    const { admit } = native;
    native.admit = async () => {
      throw new Error("React context lost");
    };

    player.play(live("last", id));
    await failed();
    native.admit = admit;
    player.play(live("news.uk", id));
    await given(1);
    expect(urls()).toEqual(["https://cdn.example/news/index.m3u8?key=key-1"]);
  });

  it("leaves the saved sound and subtitles to the one that plays after it", async () => {
    const { id, player, given, fail, declare, chosen } = await playing();
    player.play(live("news.uk", id));
    await given(1);
    declare();
    expect(chosen).toEqual(["0:1", null]);
    fail({ status: 404 });
    await given(2);
    declare();
    expect(chosen).toEqual(["0:1", null, "0:1", null]);
  });

  it.each(["before its address is let go of", "once the other plays"])(
    "leaves what was asked of it behind: a refusal %s is no error of the one that plays",
    async (when) => {
      const { id, player, native, given, observe, fail, declare, closing } = await playing();
      const { setAudio } = native;
      const answer = Promise.withResolvers<boolean>();
      const released = Promise.withResolvers<void>();
      closing.until = released.promise;
      player.play(live("news.uk", id));
      await given(1);
      declare();
      native.setAudio = () => answer.promise;
      const choice = player.media.audio("0:1");
      fail({ status: 404 });

      if (when === "before its address is let go of") {
        answer.resolve(false);
        await choice;
      }

      released.resolve();
      await given(2);
      native.setAudio = setAudio!;
      observe({ phase: "playing" });
      answer.resolve(false);
      expect(await choice).toBe(false);
      expect(player.media.state.get().error).toBeNull();
    },
  );

  it("keeps its attempt, so a movie chosen meanwhile plays once its details are in", async () => {
    const { id, player, reads, host, sealed, urls, given, fail } = await playing();
    sealed.set("source", {
      kind: "xtream",
      server: "http://tv.example",
      username: "viewer",
      password: "hunter2",
    });

    const { source } = fixture();

    const model = libraryModel({
      sources: () => [{ ...source, reader: source }],
      language: () => "en",
    });

    await model.refresh();
    const intents = intentRegistry();
    const history = Promise.withResolvers<[]>();
    const open = vi.fn();

    const stop = startEntries({
      starts: () => {},
      intents,
      player,
      library: () => model,
      open,
      refused: vi.fn(),
      progress: () => history.promise,
      subscribe: () => () => {},
    });

    try {
      const title = model.made("movie").list("all")[0]!;
      const version = title.versions[0]!;
      const late = Promise.withResolvers<void>();
      host.hold = () => late.promise;
      host.body = playlist("key-2");
      const attempt = player.play(live("last", id));
      await given(1);

      const film = intents.state.get().play?.(
        {
          kind: "title",
          media: "movie",
          sourceId: "source",
          id: version.id,
          container: "mp4",
          title: "Film",
        },
        { kind: "movie", sourceId: "source", titleKey: title.key, titleId: title.id, version },
      );

      fail({ status: 403 });
      await waitFor(() => expect(reads.length).toBe(1));
      expect(player.state.get()).toMatchObject({ attempt, phase: "resolving" });
      late.resolve();
      await given(2);
      history.resolve([]);
      await film;
      await given(3);
      expect(urls().at(-1)).toBe(`http://tv.example/movie/viewer/hunter2/${version.id}.mp4`);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it("is not what Home's preview plays: that is resolved as ever", async () => {
    const { id, player, reads, admitted, given } = await playing();
    player.preview(live("news.uk", id));
    await given(1);
    expect(reads.length).toBe(1);
    expect(admitted[0]).not.toHaveProperty("listed");
  });

  it.each([
    ["channel", live, "last"],
    ["recording", recording, "Archive"],
  ] as const)(
    "leaves a %s's second failure, Try again and history as without a list",
    async (_, intent, channelId) => {
      const outcome = async (withList: boolean) => {
        const { id, player, admitted, given, failed, fail, settled } = await playing(withList);
        player.play(intent(channelId, id));
        await given(1);
        fail({ status: 404 });

        if (withList) {
          await given(2);
          fail({ status: 404 });
        }

        await failed();
        const shown = { ...player.state.get(), attempt: null };
        const count = admitted.length;
        player.retry();
        await given(count + 1);
        fail({ status: 404 });
        await failed();
        await player.stop();

        return { shown, settled };
      };

      expect(await outcome(true)).toEqual(await outcome(false));
    },
  );
});

describe("the list after an address of it failed", () => {
  it("is used as before but for the last channel that failed, with the same address still", async () => {
    const app = await playing();
    const { id, player, given, fail } = app;

    const refuse = async (channelId: string) => {
      const count = app.admitted.length;
      player.play(live(channelId, id));
      await given(count + 1);
      fail({ status: 404 });
      await given(count + 2);
    };

    await refuse("last");
    expect(await taps(app, "news.uk")).toBe("listed");
    expect(await taps(app, "last")).toBe("reads");
    await refuse("news.uk");
    expect(await taps(app, "last")).toBe("listed");
    expect(await taps(app, "news.uk")).toBe("reads");
  });

  it("is used as before when the playlist no longer has the channel", async () => {
    const app = await playing();
    const { id, player, host, given, failed, fail } = app;
    const { body } = host;
    host.body = "#EXTM3U";
    player.play(live("last", id));
    await given(1);
    fail({ status: 404 });
    await failed();
    host.body = body;
    expect(await taps(app, "news.uk")).toBe("listed");
  });

  it("is not used until it is loaded anew, when the playlist asks for other headers", async () => {
    const app = await playing();
    const { id, player, host, given, fail } = app;
    host.body = host.body.replace("https://site.example/", "https://site.example/2");
    player.play(live("Cartoons|Cartoons", id));
    await given(1);
    fail({ status: 403 });
    await given(2);
    expect(await taps(app, "news.uk")).toBe("reads");
  });

  it("is not used once its link is refused as it is loaded anew, nor kept from another failure", async () => {
    const app = await playing();
    const { id, sources, host, channels } = app;
    host.status = () => 503;
    sources.retry(id);
    await waitFor(() => expect(channels()?.kind).toBe("failed"));
    host.status = () => 200;
    expect(await taps(app, "last")).toBe("listed");
    host.status = () => 403;
    sources.retry(id);
    await waitFor(() => expect(channels()).toMatchObject({ error: { kind: "incomplete-login" } }));
    host.status = () => 200;
    expect(await taps(app, "last")).toBe("reads");
  });

  it("is not used until it is loaded anew, when the playlist has another address", async () => {
    const app = await playing();
    const { id, player, sources, host, given, fail, listed } = app;
    host.body = playlist("key-2");
    player.play(live("last", id));
    await given(1);
    fail({ status: 403 });
    await given(2);
    expect(await taps(app, "news.uk")).toBe("reads");
    expect(await taps(app, "last")).toBe("reads");
    sources.retry(id);
    await listed();
    expect(await taps(app, "news.uk")).toBe("listed");
  });

  it("is not used until it is loaded anew, when the playlist link is refused", async () => {
    const app = await playing();
    const { id, player, host, given, failed, fail } = app;
    host.status = () => 403;
    player.play(live("last", id));
    await given(1);
    fail({ status: 403 });
    await failed();
    host.status = () => 200;
    expect(await taps(app, "news.uk")).toBe("reads");
  });

  it("is used as before when the playlist couldn't be reached", async () => {
    const app = await playing();
    const { id, player, host, given, failed, fail } = app;
    host.status = () => 503;
    player.play(live("last", id));
    await given(1);
    fail({ kind: "network" });
    await failed();
    host.status = () => 200;
    expect(await taps(app, "news.uk")).toBe("listed");
  });
});

describe("a recording of a loaded playlist's channel", () => {
  it("plays with nothing read, exactly as when the playlist is read for it", async () => {
    const { id, player, reads, admitted, given } = await playing();
    const main = await playing(false);
    // Off the minute, which an Xtream Codes archive starts on.
    const start = NOW - HOUR + 30_000;

    const intents = (sourceId: string) =>
      ["Archive", "Archive HLS", "Archive XC", "Archive file"].flatMap((channelId) => [
        recording(channelId, sourceId),
        recording(channelId, sourceId, { start, end: NOW }, start),
        // No window to trust the end of.
        recording(channelId, sourceId, { start, end: start - 1 }),
      ]);

    for (const [index, intent] of intents(id).entries()) {
      player.play(intent);
      main.player.play(intents(main.id)[index]!);
      await Promise.all([given(index + 1), main.given(index + 1)]);
    }

    expect(admitted.map(played)).toEqual(main.admitted.map(played));
    expect(reads).toEqual([]);
    expect(main.reads.length).toBe(admitted.length);

    const [first, last] = [(NOW - HOUR) / 1000, NOW / 1000];
    const shared = { attempt: expect.any(String), mode: "archive", sourceId: id, listed: true };

    expect([admitted[0], admitted[3], admitted[7], admitted[9]]).toEqual([
      {
        ...shared,
        url: `http://cdn.example/key-1/archive.ts?utc=${first}&lutc=${last}`,
        headers: { "User-Agent": "test" },
        format: "mpegts",
        startMs: HOUR / 2,
        archiveDurationMs: HOUR,
        title: "Archive",
      },
      {
        ...shared,
        url: `http://cdn.example/key-1/hls/index-${first}-3600.m3u8`,
        headers: { "User-Agent": "Box/2" },
        format: "hls",
        startMs: HOUR / 2,
        archiveDurationMs: HOUR,
        title: "Archive HLS",
      },
      {
        ...shared,
        url: "http://cdn.example/timeshift/viewer/key-1/60/2026-11-03:11-00/7.ts",
        headers: { "User-Agent": "test" },
        format: "mpegts",
        startMs: 30_000,
        archiveDurationMs: HOUR,
        title: "Archive XC",
      },
      {
        ...shared,
        url: `https://cdn.example/key-1/${first}-3600.m3u8`,
        headers: { "User-Agent": "test" },
        format: "hls",
        startMs: HOUR / 2,
        archiveDurationMs: HOUR,
        title: "Archive file",
      },
    ]);
  });

  it("keeps its list when one fails and is resolved, though each address names its moment", async () => {
    const app = await playing();
    const { id, player, reads, clock, urls, given, fail } = app;
    clock.step = 1_000;
    player.play(recording("Archive", id));
    await given(1);
    fail({ status: 404 });
    await given(2);
    const [first, second] = urls().map((url) => url.split("&lutc="));
    expect(second![0]).toBe(first![0]);
    expect(Number(second![1])).toBeGreaterThan(Number(first![1]));
    expect(reads.length).toBe(1);
    expect(await taps(app, "news.uk")).toBe("listed");

    const other = (...ids: [string, string]) =>
      recording(...ids, { start: NOW - 2 * HOUR, end: NOW - HOUR });

    // The one that failed last is resolved, another of its channel isn't.
    expect(await taps(app, "Archive", recording)).toBe("reads");
    expect(await taps(app, "Archive", other)).toBe("listed");
  });

  it("gives way to the one the playlist has now, in the same attempt", async () => {
    const app = await playing();
    const { id, player, sources, reads, host, files, admitted, given, observe, fail } = app;
    const { settled, speeds, listed } = app;
    host.body = playlist("key-2");
    const attempt = player.play(recording("Archive HLS", id));
    await given(1);
    observe({ phase: "buffering", positionMs: HOUR / 2, seekable: true });
    fail({ status: 403 }, HOUR / 2);
    expect(player.state.get()).toMatchObject({ attempt, phase: "preparing", failure: null });
    await given(2);
    expect(admitted[1]).toMatchObject({
      attempt,
      url: `http://cdn.example/key-2/hls/index-${(NOW - HOUR) / 1000}-3600.m3u8`,
      startMs: HOUR / 2,
    });
    expect(admitted.map((each) => each.listed)).toEqual([true, undefined]);
    expect(reads.length).toBe(1);
    expect(settled).toEqual([]);
    observe({ phase: "playing" });
    // Set again for the one that plays.
    expect(speeds).toEqual([1.5, 1.5]);

    const kept = JSON.stringify([player.state.get(), sources.state.get(), files]);

    for (const secret of ["list-token", "key-", "cdn.example/", "{utc}"])
      expect(kept).not.toContain(secret);

    // The playlist moved on from its list.
    expect(await taps(app, "news.uk")).toBe("reads");
    sources.retry(id);
    await listed();
    expect(await taps(app, "Archive", recording)).toBe("listed");
  });

  it.each([
    ["on from where it was moved to", true, HOUR / 2 + 60_000, HOUR / 2 + 60_000],
    ["from its start once moved there", true, 0, 0],
    ["from where it was asked when it can't be moved, at 0 as it is", false, 0, HOUR / 2],
  ])("gives way before it played %s", async (_, seekable, positionMs, startMs) => {
    const { id, player, admitted, given, observe, fail } = await playing();
    player.play(recording("Archive HLS", id));
    await given(1);
    expect(admitted[0]).toMatchObject({ startMs: HOUR / 2 });
    observe({ phase: "buffering", positionMs: HOUR / 2, seekable });
    observe({ phase: "buffering", positionMs, seekable });
    fail({ status: 403 }, positionMs, seekable);
    await given(2);
    expect(admitted[1]).toMatchObject({ url: admitted[0]!.url, startMs });
  });

  it.each([
    ["recording", "live address", "key-1/file.ts", "key-2/file.ts", recording, live],
    ["channel", "archive", "key-1/{utc}", "key-2/{utc}", live, recording],
  ] as const)(
    "leaves its list once a failed %s finds its channel's other %s, its own the same",
    async (_, _other, before, now, failing, other) => {
      const app = await playing();
      const { id, player, host, urls, given, fail } = app;
      host.body = host.body.replace(before, now);
      player.play(failing("Archive file", id));
      await given(1);
      fail({ status: 404 });
      await given(2);
      expect(urls()[1]).toBe(urls()[0]);
      expect(await taps(app, "Archive file", other)).toBe("reads");
      expect(urls()[2]).toContain("/key-2/");
    },
  );

  it.each([
    ["a stream without an archive", 'catchup="append" ', "", 1],
    ["another archive", "&lutc={lutc}", "", 0],
    ["other headers", 'catchup="append" ', 'catchup="append" http-user-agent="Box/3" ', 0],
  ])("isn't played from a list the playlist moved on from: %s", async (_, now, before, reads) => {
    const app = await playing();
    const { id, sources, host, admitted, fail, given, listed } = app;
    const { body } = host;
    host.body = body.replace(now, before);
    sources.retry(id);
    await listed();
    app.reads.length = 0;
    host.body = body;
    app.player.play(recording("Archive", id));
    await given(1);
    // Without an address to try, it is resolved at once.
    expect(app.reads.length).toBe(reads);

    if (reads === 0) {
      fail({ status: 404 });
      await given(2);
    }

    expect(admitted.at(-1)).toMatchObject({
      url: `http://cdn.example/key-1/archive.ts?utc=${(NOW - HOUR) / 1000}&lutc=${NOW / 1000}`,
      headers: { "User-Agent": "test" },
    });
    expect(admitted.at(-1)).not.toHaveProperty("listed");
    expect(await taps(app, "news.uk")).toBe("reads");
  });

  it("says why it doesn't play when its channel keeps none, or no longer that long ago", async () => {
    const { id, player, reads, admitted, failed } = await playing();
    player.play(recording("last", id));
    await failed();
    expect(player.state.get()).toMatchObject({ failure: { error: { reason: "none" } } });
    expect(reads.length).toBe(1);
    const start = NOW - 49 * HOUR;
    player.play(recording("Archive", id, { start, end: start + HOUR }));
    await failed();
    expect(player.state.get()).toMatchObject({ failure: { error: { reason: "outside" } } });
    expect(reads.length).toBe(1);
    expect(admitted).toEqual([]);
  });

  it("is looked for in the playlist of a link saved since, and not at all once removed", async () => {
    const { id, sources, sealed, player, reads, host, urls, given, failed } = await playing();
    host.body = playlist("key-other");
    // The new login is saved before the source signs in with it.
    sealed.set(id, { kind: "m3u", link: OTHER_LINK });
    player.play(recording("Archive HLS", id));
    await given(1);
    expect(urls()).toEqual([
      `http://cdn.example/key-other/hls/index-${(NOW - HOUR) / 1000}-3600.m3u8`,
    ]);
    expect(reads.map((read) => read.url)).toEqual([OTHER_LINK]);
    await sources.remove(id);
    player.play(recording("Archive HLS", id));
    await failed();
    expect(player.state.get()).toMatchObject({ failure: { error: { kind: "needs-secret" } } });
    expect(urls().length).toBe(1);
  });

  it("isn't played from a list that is loaded anew while its login is read", async () => {
    const { id, sources, player, host, reads, urls, given, credentials, listed } = await playing();
    const { read } = credentials;
    const reached = Promise.withResolvers<void>();
    credentials.read = async (source) => reached.promise.then(() => read(source));
    host.body = playlist("key-2");
    player.play(recording("Archive HLS", id));
    sources.retry(id);
    await listed();
    reads.length = 0;
    reached.resolve();
    await given(1);
    expect(urls()[0]).toContain("/key-2/");
    expect(reads.length).toBe(1);
  });

  it("isn't played once its channel is listed for adults", async () => {
    const { id, sources, player, host, admitted, failed, listed } = await playing();
    host.body = host.body.replace('catchup="append"', 'group-title="XXX" $&');
    sources.retry(id);
    await listed();
    player.play(recording("Archive", id));
    await failed();
    expect(player.state.get()).toMatchObject({ failure: { error: { kind: "channel-not-found" } } });
    expect(admitted).toEqual([]);
  });
});
