import {
  fileRequest,
  indexRecording,
  recordingFile,
  type RecordingExtent,
  type RecordingFile,
} from "../src/main/playback/file-source.ts";
import { openHlsTsInput } from "../src/main/playback/hls-ts-input.ts";
import { createInspector, createTableInspector } from "../src/main/playback/inspect.ts";
import { inspectStart } from "../src/main/playback/live-start.ts";
import { createTimestampShift } from "../src/main/playback/ts-shift.ts";
import { readMp4Start } from "../src/renderer/src/player/mp4.ts";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  appendFile,
  rename,
  rm,
  truncate,
  mkdir,
  readdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Preferences } from "@mrstreamer/contracts/preferences";
import type { Codec, PaneId } from "@mrstreamer/contracts/playback";
import type { ActiveProfile } from "@mrstreamer/contracts/profiles";
import type { OwnedId } from "@mrstreamer/contracts/subscription";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import { captureKey, FellBehind, LiveCaptures } from "../src/main/playback/live-capture.ts";
import { historyStore } from "../src/main/playback/live-history.ts";
import { PlaybackCoordination } from "../src/main/services/playback-coordination.ts";
import { Playback } from "../src/main/services/playback.ts";
import { Subscriptions } from "../src/main/services/subscription.ts";
import { captionDecoder } from "@mrstreamer/core/subtitles/captions";
import { pesReader } from "@mrstreamer/core/subtitles/transport";
import { startFakeHls } from "./fake-hls.ts";
import { PLAYLIST_CHANNELS, startFakePlaylist } from "./fake-playlist.ts";
import { fixture, type FakeProvider } from "./fake-provider.ts";
import { quickClock } from "./quick-clock.ts";
import {
  collect,
  demoLogin,
  fakeProvider,
  holdableFetch,
  promised,
  runtimeFor,
  tempDir,
  testSecrets,
  userAgent,
} from "./support.ts";
import { defined } from "@mrstreamer/core/defined";

/** What Chromium on Linux decodes: no HEVC, no AC-3, no MP2. */
const LINUX: readonly Codec[] = ["h264", "aac", "mp3", "opus"];

/** What Chromium on an Apple silicon Mac decodes. */
const MAC: readonly Codec[] = ["h264", "hevc", "hevc-10bit", "aac", "mp3", "opus"];

// CI points this at the bundled build; locally the ffmpeg on PATH will do.
const FFMPEG = process.env["MR_STREAMER_FFMPEG"] ?? "ffmpeg";
const FFPROBE = FFMPEG === "ffmpeg" ? "ffprobe" : FFMPEG.replace(/ffmpeg(\.exe)?$/, "ffprobe$1");
const hasFfmpeg = spawnSync(FFMPEG, ["-version"]).status === 0;

/**
 * Playback on a connected fake provider that allows one connection and frees it as soon as a
 * stream closes, unless `slotReleaseMs` says otherwise. `open` takes a channel of the connected
 * subscription by the provider's id; `service` is playback itself, and `tracksChanged` the
 * session ids it said that of so far. `dispose` ends it, as quitting the app does.
 */
async function connectedPlayback(
  options: {
    slotReleaseMs?: number;
    ffmpeg?: boolean;
    rewind?: boolean;
    maxConnections?: number;
  } = {},
) {
  const provider = await fakeProvider({
    maxConnections: options.maxConnections ?? 1,
    slotReleaseMs: options.slotReleaseMs ?? 0,
  });

  const runtime = runtimeFor(
    Playback.layer({ userAgent, ffmpeg: options.ffmpeg ? FFMPEG : null }).pipe(
      Layer.provideMerge(PlaybackCoordination.layer),
      Layer.provide(
        options.rewind
          ? LiveCaptures.layer({ folder: await tempDir(), keepFree: 0 }).pipe(
              Layer.provide(PlaybackCoordination.layer),
            )
          : Layer.empty,
      ),
      Layer.provideMerge(
        Subscriptions.layer({
          dataDir: await tempDir(),
          secrets: testSecrets,
          providerOptions: { userAgent },
        }),
      ),
    ),
  );

  const subscriptions = await promised(runtime, Subscriptions);
  const { id: subscriptionId } = await subscriptions.add(demoLogin(provider));
  const service = await promised(runtime, Playback);
  const tracksChanged = await collect(runtime, service.tracksChanged);

  const playback = {
    ...service,
    open: (
      channelId: string,
      decoders: Parameters<typeof service.open>[1],
      options?: Parameters<typeof service.open>[2],
    ) => service.open({ subscriptionId, id: channelId }, decoders, options),
    dispose: () => runtime.dispose(),
  };

  return {
    runtime,
    provider,
    playback,
    service,
    subscriptionId,
    tracksChanged,
    subscriptions,
    coordination: await promised(runtime, PlaybackCoordination),
  };
}

type PlaybackService = Awaited<ReturnType<typeof connectedPlayback>>["service"];

/** The renderer frame every pane intent here comes from. */
const FRAME = "frame";
let paneOrder = 0;

/** A pane request as IPC makes one: the frame's next intent arrives, then its handler begins it. */
async function beginPane(
  service: PlaybackService,
  paneId: PaneId,
  owner: ActiveProfile,
  channel: OwnedId,
) {
  return service.beginArrivedPane(
    await service.arrivePane(paneId, owner, FRAME, ++paneOrder),
    channel,
  );
}

/** Ids of channels that stream without end. */
function liveChannels(provider: FakeProvider): string[] {
  return provider.catalogue.channels
    .filter((channel) => !channel.offline && !channel.fixture)
    .map((channel) => String(channel.streamId));
}

function channelNamed(provider: FakeProvider, name: string): string {
  const channel = provider.catalogue.channels.find((entry) => entry.name === name);

  if (!channel) throw new Error(`No channel ${name}`);

  return String(channel.streamId);
}

/**
 * Reads the first bytes of a stream, then leaves the response open like a player would. Hold a
 * stream open through here: Node cancels a response whose body was never read once it is garbage
 * collected, which would free the provider's connection mid-test.
 */
async function firstBytes(
  url: string,
): Promise<{ status: number; bytes: number; stop: () => void }> {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal });

  if (!response.ok || !response.body)
    return { status: response.status, bytes: 0, stop: () => controller.abort() };
  const { value } = await response.body.getReader().read();

  return { status: response.status, bytes: value?.length ?? 0, stop: () => controller.abort() };
}

/** The codecs ffprobe finds in what the player receives. */
async function playerReceives(
  url: string,
): Promise<{ video: string | null; audio: string | null }> {
  return playerReceivesBytes(Buffer.from(await (await fetch(url)).arrayBuffer()));
}

/** The streams ffprobe finds, in program table order, with their PIDs and languages. */
function streamIds(body: Buffer): { type: string; id: number; language?: string }[] {
  const probe = spawnSync(
    FFPROBE,
    [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,id:stream_tags=language",
      "-of",
      "json",
      "-i",
      "pipe:0",
    ],
    { input: body, encoding: "utf8" },
  );

  return (
    JSON.parse(probe.stdout) as {
      streams: { codec_type: string; id: string; tags?: { language?: string } }[];
    }
  ).streams.map((stream) => ({
    type: stream.codec_type,
    id: Number(stream.id),
    ...defined({ language: stream.tags?.language || undefined }),
  }));
}

function playerReceivesBytes(body: Buffer): { video: string | null; audio: string | null } {
  const probe = spawnSync(
    FFPROBE,
    ["-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", "-i", "pipe:0"],
    { input: body, encoding: "utf8" },
  );

  const streams = (
    JSON.parse(probe.stdout) as { streams: { codec_type: string; codec_name: string }[] }
  ).streams;

  return {
    video: streams.find((stream) => stream.codec_type === "video")?.codec_name ?? null,
    audio: streams.find((stream) => stream.codec_type === "audio")?.codec_name ?? null,
  };
}

describe("playback", () => {
  it("streams a channel through a local URL without the login in it", async () => {
    const { provider, playback } = await connectedPlayback();

    const session = await playback.open(liveChannels(provider)[0] ?? "", LINUX);
    const stream = await firstBytes(session.url);

    expect(session.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/stream\//);
    expect(session.url).not.toContain("demo");
    expect(stream).toMatchObject({ status: 200 });
    expect(stream.bytes).toBeGreaterThan(0);
    stream.stop();
    await playback.dispose();
  });

  it("opens a channel for the subscription it names, and closes nothing for another's", async () => {
    const { provider, playback, service, subscriptionId } = await connectedPlayback();
    const [one = "", two = ""] = liveChannels(provider);
    const playing = await playback.open(one, LINUX);
    const stream = await firstBytes(playing.url);
    const requests = provider.streamRequests();

    // The same provider id, as a subscription that went, or another's lists, could name it.
    await expect(
      service.open({ subscriptionId: "another-subscription", id: two }, LINUX),
    ).rejects.toMatchObject({ error: { kind: "no-subscription" } });

    // What plays is the subscription's own, and plays on: nothing reached the provider.
    expect(playing.channel).toEqual({ subscriptionId, id: one });
    expect(provider.activeStreams()).toBe(1);
    expect(provider.streamRequests()).toBe(requests);
    expect(await playback.failure(playing.sessionId)).toBeNull();
    stream.stop();
    await playback.dispose();
  });

  it("releases the previous stream when switching on a one-connection subscription", async () => {
    const { provider, playback } = await connectedPlayback({ slotReleaseMs: 300 });
    const [one = "", two = ""] = liveChannels(provider);

    const first = await playback.open(one, LINUX);
    const firstStream = await firstBytes(first.url);
    expect(provider.activeStreams()).toBe(1);

    const second = await playback.open(two, LINUX);
    const secondStream = await firstBytes(second.url);

    expect(secondStream.status).toBe(200);
    expect(provider.activeStreams()).toBe(1);
    expect((await fetch(first.url)).status).toBe(410);
    firstStream.stop();
    secondStream.stop();
    await playback.dispose();
  });

  it("releases the provider connection when the app quits", async () => {
    const { provider, playback } = await connectedPlayback();

    const session = await playback.open(liveChannels(provider)[0] ?? "", LINUX);
    const stream = await firstBytes(session.url);
    expect(provider.activeStreams()).toBe(1);

    await playback.dispose();

    await vi.waitFor(() => expect(provider.activeStreams()).toBe(0));
    stream.stop();
  });

  it("explains a channel that is off air", async () => {
    const { provider, playback } = await connectedPlayback();

    const session = await playback.open(channelNamed(provider, "TEST | Offline"), LINUX);
    const stream = await firstBytes(session.url);

    expect(stream.status).toBe(404);
    expect(await playback.failure(session.sessionId)).toEqual({ kind: "unavailable", status: 404 });
    await playback.dispose();
  });

  describe("a channel with several streams", () => {
    it("plays the next stream when the provider has none for the first", async () => {
      const { provider, playback } = await connectedPlayback();
      const offline = channelNamed(provider, "TEST | Offline");
      const [working = ""] = liveChannels(provider);

      const session = await playback.open(offline, LINUX, { variants: [offline, working] });
      const stream = await firstBytes(session.url);

      expect(stream.status).toBe(200);
      expect(await playback.playing(session.sessionId)).toEqual({
        variantId: working,
        failed: [{ variantId: offline, failure: { kind: "unavailable", status: 404 } }],
      });
      // One request each, the second after the first was answered: the subscription allows one.
      expect(provider.streamRequests()).toBe(2);
      stream.stop();
      await playback.dispose();
    });

    it("tries a chosen stream alone, and says why it failed", async () => {
      const { provider, playback } = await connectedPlayback();
      const offline = channelNamed(provider, "TEST | Offline");

      const session = await playback.open(offline, LINUX, { variants: [offline] });
      const stream = await firstBytes(session.url);

      expect(stream.status).toBe(404);
      expect(await playback.failure(session.sessionId)).toEqual({
        kind: "unavailable",
        status: 404,
      });
      expect(await playback.playing(session.sessionId)).toMatchObject({ variantId: null });
      expect(provider.streamRequests()).toBe(1);
      await playback.dispose();
    });

    it("reports a refusal when the connection limit stays in use, and tries no other stream, which would refuse it too", async () => {
      const { provider, playback } = await connectedPlayback();
      const [one = "", two = "", three = ""] = liveChannels(provider);
      // Someone else is watching on the only connection.
      const elsewhere = await firstBytes(`${provider.url}/live/demo/demo/${three}.ts`);
      expect(elsewhere.status).toBe(200);
      const before = provider.streamRequests();

      const session = await playback.open(one, LINUX, { variants: [one, two] });
      const stream = await quickClock().hurry(() => firstBytes(session.url));

      expect(stream.status).toBe(403);
      expect(await playback.failure(session.sessionId)).toEqual({ kind: "refused", status: 403 });
      expect(await playback.playing(session.sessionId)).toEqual({
        variantId: null,
        failed: [{ variantId: one, failure: { kind: "refused", status: 403 } }],
      });
      // The first try and its two retries, all for the first stream.
      expect(provider.streamRequests() - before).toBe(3);
      elsewhere.stop();
      await playback.dispose();
    });

    it("tries a stream that just failed last, so reconnecting doesn't wait for it", async () => {
      const { provider, playback } = await connectedPlayback();
      const offline = channelNamed(provider, "TEST | Offline");
      const [working = ""] = liveChannels(provider);
      const first = await playback.open(offline, LINUX, { variants: [offline, working] });
      (await firstBytes(first.url)).stop();

      const again = await playback.open(offline, LINUX, { variants: [offline, working] });
      const stream = await firstBytes(again.url);

      expect(await playback.playing(again.sessionId)).toEqual({ variantId: working, failed: [] });
      stream.stop();
      await playback.dispose();
    });
  });

  it("passes a stream the player decodes through unchanged", async () => {
    const { provider, playback } = await connectedPlayback();

    const session = await playback.open(channelNamed(provider, "TEST | H.264 + AAC"), LINUX);
    const received = Buffer.from(await (await fetch(session.url)).arrayBuffer());

    expect(received.equals(fixture("h264-aac.mpegts"))).toBe(true);
    await playback.dispose();
  });

  it("lists a channel's sound tracks and subtitle pages once its stream starts", async () => {
    const { provider, playback } = await connectedPlayback();

    const session = await playback.open(
      channelNamed(provider, "TEST | Subtitles and two sound tracks"),
      LINUX,
    );

    expect(await playback.tracks(session.sessionId)).toBeNull();

    await fetch(session.url).then((response) => response.arrayBuffer());

    expect(await playback.tracks(session.sessionId)).toEqual({
      audio: [
        { id: 0x101, language: "en", label: "English", default: true },
        { id: 0x102, language: "nl", label: "Nederlands", default: false },
      ],
      subtitles: [
        expect.objectContaining({
          id: 0x103,
          page: 1,
          format: "picture",
          label: "Nederlands · Picture",
        }),
        expect.objectContaining({
          id: 0x300,
          page: 888,
          format: "teletext",
          label: "Nederlands · Teletext",
        }),
        // Found in the pictures as they passed.
        expect.objectContaining({ id: 0x1ff0, page: 1, format: "captions", label: "Captions" }),
      ],
      playing: 0x101,
    });
    await playback.dispose();
  });

  it("says a channel's tracks changed once captions turn up in its pictures", async () => {
    const { provider, playback, tracksChanged } = await connectedPlayback();
    // A channel without captions says nothing.
    const plain = await playback.open(channelNamed(provider, "TEST | H.264 + AAC"), LINUX);
    await fetch(plain.url).then((response) => response.arrayBuffer());
    expect(tracksChanged).toEqual([]);

    const session = await playback.open(
      channelNamed(provider, "TEST | Subtitles and two sound tracks"),
      LINUX,
    );

    await fetch(session.url).then((response) => response.arrayBuffer());

    await vi.waitFor(() => expect(tracksChanged).toEqual([session.sessionId]));
    expect((await playback.tracks(session.sessionId))?.subtitles.at(-1)).toMatchObject({
      format: "captions",
      page: 1,
    });
    await playback.dispose();
  });

  it("copies captions out of the pictures into a stream the player reads, in display order", async () => {
    const { provider, playback } = await connectedPlayback();

    const session = await playback.open(
      channelNamed(provider, "TEST | Subtitles and two sound tracks"),
      LINUX,
    );

    const received = Buffer.from(await (await fetch(session.url)).arrayBuffer());

    const reader = pesReader();
    const decoder = captionDecoder(1);

    const changes = [...reader.push(received), ...reader.end()].flatMap((packet) =>
      packet.pid === 0x1ff0 && packet.pts !== null
        ? (decoder.push(packet.payload, packet.pts / 90_000) ?? [])
        : [],
    );

    expect(
      changes.map((change) => [
        Math.round(change.at * 100) / 100,
        change.screen.kind === "text" ? change.screen.lines : null,
      ]),
    ).toEqual([
      [2.32, ["HELLO CAPTIONS"]],
      [4.4, []],
    ]);
    await playback.dispose();
  });

  it.each([
    ["chosen sound track", { audio: 0x102 }],
    ["sound track in the remembered language", { audioLanguage: "nl" }],
  ])("plays the %s, keeping the rest of the stream", async (_, choice) => {
    const { provider, playback } = await connectedPlayback();

    const session = await playback.open(
      channelNamed(provider, "TEST | Subtitles and two sound tracks"),
      LINUX,
      choice,
    );

    const received = streamIds(Buffer.from(await (await fetch(session.url)).arrayBuffer()));

    // The player plays the first sound track the program table lists, which the tracks name.
    expect(received.filter((stream) => stream.type === "audio").map((stream) => stream.id)).toEqual(
      [0x102, 0x101],
    );
    expect(await playback.tracks(session.sessionId)).toMatchObject({ playing: 0x102 });
    expect(received.map((stream) => stream.id)).toContain(0x300);
    await playback.dispose();
  });

  it.each([
    [{ id: 0x101, language: "nl" }, "en", 0x102],
    [{ id: 999, language: "de" }, "nl", 0x102],
    [{ id: 0x101, language: null }, "nl", 0x102],
  ] as const)(
    "restores saved sound %j before independent profile language %s",
    async (savedAudio, audioLanguage, expected) => {
      const { provider, playback } = await connectedPlayback();

      try {
        const session = await playback.open(
          channelNamed(provider, "TEST | Subtitles and two sound tracks"),
          LINUX,
          { savedAudio, audioLanguage },
        );

        await (await fetch(session.url)).arrayBuffer();
        expect(await playback.tracks(session.sessionId)).toMatchObject({ playing: expected });
      } finally {
        await playback.dispose();
      }
    },
  );

  it.each([
    [{ id: 0x101, language: "nl" }, "en"],
    [{ id: 999, language: "de" }, "nl"],
  ] as const)(
    "restores receiver sound %j before profile language %s",
    async (savedAudio, audioLanguage) => {
      const { provider, playback, subscriptionId } = await connectedPlayback({ ffmpeg: true });

      try {
        const session = await playback.openReceiver(
          { subscriptionId, id: channelNamed(provider, "TEST | Subtitles and two sound tracks") },
          { address: "127.0.0.1", decoders: LINUX },
          { savedAudio, audioLanguage },
        );

        const response = await fetch(session.url);
        expect(response.status).toBe(200);
        await response.text();
        expect(await playback.tracks(session.sessionId)).toMatchObject({ playing: 0x102 });
      } finally {
        await playback.dispose();
      }
    },
  );

  it("names the formats of a stream it cannot convert", async () => {
    const { provider, playback } = await connectedPlayback({ ffmpeg: false });

    const session = await playback.open(channelNamed(provider, "TEST | H.264 + MP2"), LINUX);
    const response = await fetch(session.url);

    expect(response.status).toBe(415);
    expect(await playback.failure(session.sessionId)).toEqual({
      kind: "unsupported",
      detail: "This stream carries h264 video and mp2 sound.",
      diagnostic: {
        diagnostic_stage: "convert",
        diagnostic_reason: "tool_missing",
        diagnostic_container: "mpegts",
        diagnostic_delivery: "converted",
        diagnostic_video_codec: "h264",
        diagnostic_audio_codec: "mpeg_audio",
        diagnostic_fallback: "none",
      },
    });
    await playback.dispose();
  });

  // Converting video in software takes seconds, more so while other tests run.
  describe.skipIf(!hasFfmpeg)("with ffmpeg", { timeout: 30_000 }, () => {
    it("re-encodes a damaged picture when asked to repair a stream", async () => {
      const { provider, playback } = await connectedPlayback({ ffmpeg: true });

      const decodeErrors = (stream: Buffer) =>
        spawnSync(
          FFPROBE,
          [
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-count_frames",
            "-show_entries",
            "stream=nb_read_frames",
            "-of",
            "json",
            "pipe:0",
          ],
          {
            input: stream,
            encoding: "utf8",
          },
        ).stderr.trim();

      const channel = channelNamed(provider, "TEST | H.264 damaged");

      const direct = await playback.open(channel, LINUX);
      expect(decodeErrors(Buffer.from(await (await fetch(direct.url)).arrayBuffer()))).not.toBe("");
      const repaired = await playback.open(channel, LINUX, { repair: true });
      const received = Buffer.from(await (await fetch(repaired.url)).arrayBuffer());

      expect(decodeErrors(received)).toBe("");
      expect(playerReceivesBytes(received)).toEqual({ video: "h264", audio: "aac" });
      await playback.dispose();
    });

    it("starts a stream joined mid-sequence on its first decodable picture", async () => {
      const { provider, playback } = await connectedPlayback();

      const session = await playback.open(
        channelNamed(provider, "TEST | H.264 joined mid-stream"),
        LINUX,
      );

      const received = Buffer.from(await (await fetch(session.url)).arrayBuffer());

      const probe = spawnSync(
        FFPROBE,
        [
          "-select_streams",
          "v",
          "-show_entries",
          "frame=key_frame",
          "-of",
          "csv=p=0",
          "-i",
          "pipe:0",
        ],
        { input: received, encoding: "utf8" },
      );

      expect(probe.stdout.trim().split("\n")[0]).toBe("1");
      expect(probe.stderr).not.toMatch(/non-existing|decode_slice_header error|reference/i);
      await playback.dispose();
    });

    it("converts the chosen sound track and keeps the subtitles where the player finds them", async () => {
      const { provider, playback } = await connectedPlayback({ ffmpeg: true });

      // A player without AAC: the sound converts.
      const session = await playback.open(
        channelNamed(provider, "TEST | Subtitles and two sound tracks"),
        ["h264", "mp3"],
        { audio: 0x102 },
      );

      const received = streamIds(Buffer.from(await (await fetch(session.url)).arrayBuffer()));

      expect(received.filter((stream) => stream.type === "audio")).toEqual([
        { type: "audio", id: expect.any(Number), language: "dut" },
      ]);
      expect(
        received.filter((stream) => stream.type === "subtitle").map((stream) => stream.id),
      ).toEqual([0x103, 0x300]);
      await playback.dispose();
    });

    it("deinterlaces an interlaced H.264 channel, keeping its frame rate and its sound as sent", async () => {
      const { provider, playback } = await connectedPlayback({ ffmpeg: true });

      const session = await playback.open(channelNamed(provider, "TEST | H.264 interlaced"), LINUX);
      const received = Buffer.from(await (await fetch(session.url)).arrayBuffer());

      // ffmpeg's interlace detector compares each picture's lines with its neighbours': combed
      // pictures read as top or bottom field first, as all 75 of the fixture's do.
      const scan = (body: Buffer) => {
        const run = spawnSync(
          FFMPEG,
          ["-hide_banner", "-i", "pipe:0", "-an", "-vf", "idet", "-f", "null", "-"],
          { input: body, encoding: "utf8" },
        );

        // It reports once for a graph ffmpeg sets up and drops, then for the stream.
        const [, tff, bff, progressive] =
          [
            ...run.stderr.matchAll(
              /Multi frame detection: TFF: *(\d+) BFF: *(\d+) Progressive: *(\d+)/g,
            ),
          ].at(-1) ?? [];

        return { combed: Number(tff) + Number(bff), progressive: Number(progressive) };
      };

      expect(scan(fixture("h264-interlaced.mpegts")).combed).toBe(75);
      expect(scan(received)).toEqual({ combed: 0, progressive: 75 });

      const probe = spawnSync(
        FFPROBE,
        [
          ...["-v", "error", "-show_entries", "stream=codec_name,avg_frame_rate"],
          ...["-of", "json", "-i", "pipe:0"],
        ],
        { input: received, encoding: "utf8" },
      );

      expect(JSON.parse(probe.stdout).streams).toEqual([
        { codec_name: "h264", avg_frame_rate: "25/1" },
        { codec_name: "aac", avg_frame_rate: "0/0" },
      ]);

      const audioPackets = (input: Buffer) => {
        const run = spawnSync(
          FFPROBE,
          [
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_packets",
            "-show_data_hash",
            "sha256",
            "-show_entries",
            "packet=data_hash",
            "-of",
            "csv=p=0",
            "pipe:0",
          ],
          { input, encoding: "utf8" },
        );

        expect(run.status, run.stderr).toBe(0);

        return run.stdout
          .trim()
          .split("\n")
          .filter((line) => line.startsWith("SHA256:"))
          .map((line) => line.split(",")[0]);
      };

      const sourcePackets = audioPackets(fixture("h264-interlaced.mpegts"));
      expect(sourcePackets.length).toBeGreaterThan(0);
      expect(audioPackets(received)).toEqual(sourcePackets);
      await playback.dispose();
    });

    it.each([
      ["TEST | H.264 + MP2", LINUX, { video: "h264", audio: "aac" }],
      ["TEST | H.264 + AC-3", LINUX, { video: "h264", audio: "aac" }],
      ["TEST | H.264 + AC-3 DVB", LINUX, { video: "h264", audio: "aac" }],
      ["TEST | H.264 + E-AC-3", LINUX, { video: "h264", audio: "aac" }],
      ["TEST | H.264 + MP3", LINUX, { video: "h264", audio: "mp3" }],
      ["TEST | MPEG-2 + MP2", LINUX, { video: "h264", audio: "aac" }],
      ["TEST | HEVC + AAC", LINUX, { video: "h264", audio: "aac" }],
      ["TEST | HEVC + AAC", MAC, { video: "hevc", audio: "aac" }],
      ["TEST | HEVC 10-bit + AAC", MAC, { video: "hevc", audio: "aac" }],
      ["TEST | HEVC 10-bit + AAC", ["h264", "hevc", "aac"], { video: "h264", audio: "aac" }],
    ] as const)("delivers %s to a player with %j as %j", async (name, decoders, expected) => {
      const { provider, playback } = await connectedPlayback({ ffmpeg: true });

      const session = await playback.open(channelNamed(provider, name), decoders);

      expect(await playerReceives(session.url)).toEqual(expected);
      await playback.dispose();
    });
  });
});

describe("one stream across several subscriptions", () => {
  /**
   * Playback on two subscriptions with one connection each, whose providers list other channels
   * under the same ids. `a` and `b` name a channel of each by that id.
   */
  async function two() {
    const [first, second] = [
      await fakeProvider({ maxConnections: 1, slotReleaseMs: 0 }),
      await fakeProvider({ maxConnections: 1, slotReleaseMs: 0, channels: 200 }),
    ];

    const runtime = runtimeFor(
      Playback.layer({ userAgent, ffmpeg: null }).pipe(
        Layer.provide(PlaybackCoordination.layer),
        Layer.provideMerge(
          Subscriptions.layer({
            dataDir: await tempDir(),
            secrets: testSecrets,
            providerOptions: { userAgent },
          }),
        ),
      ),
    );

    const subscriptions = await promised(runtime, Subscriptions);
    const [id = ""] = liveChannels(second);
    const a = { subscriptionId: (await subscriptions.add(demoLogin(first))).id, id };
    const b = { subscriptionId: (await subscriptions.add(demoLogin(second))).id, id };

    return { first, second, subscriptions, playback: await promised(runtime, Playback), a, b };
  }

  it("closes what plays from one before the other's opens, so no provider sees a second connection", async () => {
    const { first, second, playback, a, b } = await two();

    const one = await playback.open(a, LINUX);
    const playing = await firstBytes(one.url);
    expect([first.activeStreams(), second.activeStreams()]).toEqual([1, 0]);

    // The same id is another channel there, at another provider.
    const other = await playback.open(b, LINUX);
    await vi.waitFor(() => expect(first.activeStreams()).toBe(0));
    const next = await firstBytes(other.url);

    expect(other.channel).toEqual(b);
    expect([first.activeStreams(), second.activeStreams()]).toEqual([0, 1]);
    expect((await fetch(one.url)).status).toBe(410);
    expect([first.streamRequests(), second.streamRequests()]).toEqual([1, 1]);
    playing.stop();
    next.stop();
  });

  it("opens nothing for what the viewer has moved on from, and leaves what plays", async () => {
    const { first, second, playback, a, b } = await two();
    const session = await playback.open(a, LINUX, { turn: await playback.begin() });
    const playing = await firstBytes(session.url);
    const asked = await playback.begin();
    // Something else was asked for before this one got its turn.
    const later = await playback.begin();

    await expect(playback.open(b, LINUX, { turn: asked })).rejects.toMatchObject({
      error: { kind: "unexpected", detail: "Something else played in the meantime." },
    });

    expect(await playback.passed(asked)).toBe(true);
    expect([first.activeStreams(), second.streamRequests()]).toEqual([1, 0]);
    const next = await playback.open(b, LINUX, { turn: later });
    expect(next.channel).toEqual(b);
    playing.stop();
  });

  it("opens no channel once the viewer asked for something else while its streams were looked up", async () => {
    const host = await startFakePlaylist();
    const holdable = holdableFetch();
    const dataDir = await tempDir();

    const start = async () => {
      const runtime = runtimeFor(
        Playback.layer({ userAgent, ffmpeg: null }).pipe(
          Layer.provide(PlaybackCoordination.layer),
          Layer.provideMerge(
            Subscriptions.layer({
              dataDir,
              secrets: testSecrets,
              providerOptions: { userAgent, fetch: holdable.fetch },
            }),
          ),
        ),
      );

      return {
        subscriptions: await promised(runtime, Subscriptions),
        playback: await promised(runtime, Playback),
      };
    };

    const { id: subscriptionId } = await (
      await start()
    ).subscriptions.add({ server: host.link, username: "", password: "" });

    // Started again, a playlist is read anew for the address of the channel asked for.
    const { playback } = await start();
    const channel = { subscriptionId, id: PLAYLIST_CHANNELS.plain.id };
    const turn = await playback.begin();

    const held = holdable.holdNext();
    const opening = playback.open(channel, LINUX, { turn });
    await held.arrived;
    const later = await playback.begin();
    held.release();

    await expect(opening).rejects.toMatchObject({
      error: { kind: "unexpected", detail: "Something else played in the meantime." },
    });
    expect((await playback.open(channel, LINUX, { turn: later })).channel).toEqual(channel);
    await host.close();
  });

  it("closes the stream of a subscription that goes, and no other's", async () => {
    const { first, playback, a, b } = await two();
    const session = await playback.open(a, LINUX);
    const playing = await firstBytes(session.url);

    await playback.closeOf(b.subscriptionId);
    expect(first.activeStreams()).toBe(1);
    expect(await playback.playing(session.sessionId)).not.toBeNull();

    await playback.closeOf(a.subscriptionId);
    await vi.waitFor(() => expect(first.activeStreams()).toBe(0));
    expect((await fetch(session.url)).status).toBe(410);
    playing.stop();
  });

  it("opens no file from an address made under a login that changed since, and closes nothing for it", async () => {
    const { first, second, subscriptions, playback, a, b } = await two();
    const [source] = await subscriptions.sources();
    const movie = first.titles.movies[0];

    if (!source || !movie) throw new Error("The first subscription has a source and a movie");

    const title = {
      kind: "movie",
      subscriptionId: a.subscriptionId,
      id: String(movie.id),
    } as const;

    const address = (await source.provider.titleFile("movie", title.id, movie.container)).url;
    const session = await playback.open(b, LINUX);
    const playing = await firstBytes(session.url);

    // The password entered again while the title's address was being worked out.
    await subscriptions.update(a.subscriptionId, { secret: "demo" });

    await expect(
      playback.openTitle(title, address, LINUX, { revision: source.revision }),
    ).rejects.toMatchObject({ error: { kind: "no-subscription" } });
    expect(first.fileRequests()).toBe(0);
    expect(second.activeStreams()).toBe(1);
    playing.stop();
  });

  it("plays nothing of a subscription whose secret the keychain lost, and says which", async () => {
    const dataDir = await tempDir();
    const provider = await fakeProvider();

    const start = async (open: (sealed: string) => string) => {
      const runtime = runtimeFor(
        Playback.layer({ userAgent, ffmpeg: null }).pipe(
          Layer.provide(PlaybackCoordination.layer),
          Layer.provideMerge(
            Subscriptions.layer({
              dataDir,
              secrets: { seal: testSecrets.seal, open },
              providerOptions: { userAgent },
            }),
          ),
        ),
      );

      return {
        subscriptions: await promised(runtime, Subscriptions),
        playback: await promised(runtime, Playback),
      };
    };

    const { id: subscriptionId } = await (
      await start(testSecrets.open)
    ).subscriptions.add(demoLogin(provider));

    const locked = await start(() => {
      throw new Error("The keychain opens nothing.");
    });

    await expect(
      locked.playback.open({ subscriptionId, id: liveChannels(provider)[0] ?? "" }, LINUX),
    ).rejects.toMatchObject({ error: { kind: "needs-secret", subscriptionId } });
    expect(provider.streamRequests()).toBe(0);
  });
});

/**
 * Live captures on their own: a provider stream of the fixture sent again and again, two packets
 * short of `piece` bytes every 10 ms, its requests and their closing counted.
 */
async function capturing(
  options: {
    bytes?: number;
    pieceBytes?: number;
    folder?: string;
    silenceMs?: number;
    /** Pieces each request sends before it falls silent; without end unless given. */
    pieces?: number;
    /** How long the provider takes to close a request once it is aborted. */
    closeMs?: number;
  } = {},
) {
  const folder = options.folder ?? join(await tempDir(), "live-history");

  const runtime = runtimeFor(
    LiveCaptures.layer({
      folder,
      bytes: options.bytes ?? 64 * 188 * 100,
      pieceBytes: options.pieceBytes ?? 188 * 100,
      keepFree: 0,
      ...(options.silenceMs && { silenceMs: options.silenceMs }),
    }).pipe(Layer.provideMerge(PlaybackCoordination.layer)),
  );

  const captures = await runtime.runPromise(LiveCaptures);
  const recording = fixture("h264-subtitles.mpegts");
  let requests = 0;
  let open = 0;

  const provider = (signal: AbortSignal) => {
    requests++;
    open++;
    let offset = 0;
    let timer: NodeJS.Timeout | undefined;
    let ended = false;

    const closed = () => {
      clearInterval(timer);

      if (!ended) open--;
      ended = true;
    };

    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let sent = 0;
        timer = setInterval(() => {
          if (options.pieces !== undefined && sent++ >= options.pieces) return;
          const step = 188 * 98;
          const piece = recording.subarray(offset, offset + step);
          offset = offset + step >= recording.length ? 0 : offset + step;
          controller.enqueue(new Uint8Array(piece));
        }, 10);
        signal.addEventListener("abort", () =>
          setTimeout(() => {
            closed();
            controller.error(signal.reason);
          }, options.closeMs ?? 0),
        );
      },
      cancel: closed,
    });

    return Promise.resolve(new Response(body, { headers: { "Content-Type": "video/mp2t" } }));
  };

  const source = {
    subscriptionId: "s",
    revision: 1,
    channelId: "1",
    variantId: "1",
    format: "mpegts" as const,
    url: "http://provider/live/1.ts",
    headers: {},
  };

  return {
    captures,
    folder,
    source,
    key: captureKey(source),
    otherKey: captureKey({ ...source, revision: 2 }),
    provider,
    requests: () => requests,
    open: () => open,
  };
}

/** Bytes the files under `folder` take. */
async function bytesIn(folder: string) {
  const names = await readdir(folder, { recursive: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });

  const sizes = await Promise.all(
    names.map((name) =>
      stat(join(folder, name)).then(
        (found) => (found.isFile() ? found.size : 0),
        (error: NodeJS.ErrnoException) => {
          // Eviction can remove a file between listing it and measuring it.
          if (error.code === "ENOENT") return 0;
          throw error;
        },
      ),
    ),
  );

  return sizes.reduce((sum, size) => sum + size, 0);
}

/** The most bytes under `folder`, sampled until `until` settles; rejects if `until` rejects. */
async function mostIn(folder: string, until: Promise<unknown>) {
  let most = 0;
  let done = false;
  void until.then(
    () => (done = true),
    () => (done = true),
  );

  while (!done) {
    most = Math.max(most, await bytesIn(folder));
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  await until;

  return most;
}

/** Reads `bytes` or more of a reader's answer. */
async function take(reader: ReadableStreamDefaultReader<Uint8Array>, bytes: number) {
  const taken: Uint8Array[] = [];
  let size = 0;

  while (size < bytes) {
    const { done, value } = await reader.read();

    if (done) throw new Error("The stream ended.");
    taken.push(value);
    size += value.length;
  }

  return Buffer.concat(taken);
}

describe("live captures", () => {
  it("releases consumed history while a continuing reader receives only a partial new piece", async () => {
    const folder = await tempDir();
    let needed = 0;

    const history = historyStore({ folder, bytes: 4096, pieceBytes: 188 * 4, keepFree: 0 }).create(
      () => needed,
    );

    try {
      history.append(new Uint8Array(188 * 4));
      await vi.waitFor(async () => expect(await bytesIn(folder)).toBe(188 * 4));
      needed = 188 * 4;
      history.append(new Uint8Array(188));
      await vi.waitFor(async () => expect(await bytesIn(folder)).toBe(0));
      expect(await history.read(0)).toBe("evicted");
      expect(await history.read(needed)).toHaveLength(188);
    } finally {
      await history.close();
    }
  });
  it("resolves a seek within one piece to the arrival of the actual historical packets", async () => {
    const history = historyStore({
      folder: await tempDir(),
      bytes: 4096,
      pieceBytes: 188 * 100,
      keepFree: 0,
    }).create();

    const now = vi.spyOn(Date, "now");

    try {
      for (let second = 0; second < 30; second++) {
        now.mockReturnValue(1000 + second * 1000);
        history.append(new Uint8Array(188).fill(second));
      }

      const offset = history.offsetAt(26_500);
      expect(((await history.read(offset)) as Uint8Array)[0]).toBe(25);
      expect(offset).toBe(25 * 188);
    } finally {
      now.mockRestore();
      await history.close();
    }
  });

  it("closes the sole paused view's provider and history before service disposal", async () => {
    const { captures, key, provider, open, folder } = await capturing();
    const watch = new AbortController();

    try {
      const reader = (
        await captures.viewRequest(key, "watch", provider, watch.signal)
      ).body!.getReader();

      await take(reader, 188 * 200);
      watch.abort();
      expect(open()).toBe(1);
      await captures.idle("watch");
      expect(open()).toBe(0);
      expect(await bytesIn(folder)).toBe(0);
    } finally {
      watch.abort();
      await captures.idle("watch");
    }
  });

  it.each([128_000, 2_000_000])(
    "replays decoded historical color and PID identity at %i bit/s",
    async (rate) => {
      const { captures, key } = await capturing({ pieceBytes: 188 * 22_000 });

      const clip = (color: string, pid: number) => {
        const result = spawnSync(FFMPEG, [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          `color=${color}:size=64x64:rate=10`,
          "-t",
          "1",
          "-c:v",
          "mpeg2video",
          "-mpegts_start_pid",
          String(pid),
          "-muxrate",
          String(rate),
          "-f",
          "mpegts",
          "pipe:1",
        ]);

        expect(result.status, result.stderr.toString()).toBe(0);

        return result.stdout;
      };

      const red = clip("red", 256);
      const blue = clip("blue", 512);
      let feed!: ReadableStreamDefaultController<Uint8Array>;
      const watch = new AbortController();
      const replay = new AbortController();
      const now = vi.spyOn(Date, "now");

      try {
        now.mockReturnValue(1_000);

        const response = await captures.viewRequest(
          key,
          "identity",
          async (signal) =>
            new Response(
              new ReadableStream({
                start(controller) {
                  feed = controller;
                  signal.addEventListener("abort", () => controller.close(), { once: true });
                },
              }),
            ),
          watch.signal,
        );

        feed.enqueue(red);
        const previous = response.body!.getReader();
        await previous.read();
        now.mockReturnValue(11_000);
        feed.enqueue(blue);
        await vi.waitFor(() => expect(captures.timeline("identity")!.end).toBe(11_000));
        expect(captures.seek("identity", 5_000)).toBe(true);
        expect(captures.timeline("identity")!.cursor).toBe(1_000);
        await previous.read();
        watch.abort();
        feed.enqueue(blue);

        const reader = (
          await captures.viewRequest(
            key,
            "identity",
            async () => {
              throw Error("duplicate provider");
            },
            replay.signal,
          )
        ).body!.getReader();

        const { value } = await reader.read();

        const decoded = spawnSync(
          FFMPEG,
          [
            "-v",
            "error",
            "-i",
            "pipe:0",
            "-frames:v",
            "1",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "pipe:1",
          ],
          { input: value },
        );

        expect(decoded.status, decoded.stderr.toString()).toBe(0);
        expect(decoded.stdout[0]).toBeGreaterThan(200);
        expect(decoded.stdout[2]).toBeLessThan(40);

        const tracks = spawnSync(
          FFPROBE,
          ["-v", "error", "-show_entries", "stream=id", "-of", "json", "pipe:0"],
          { input: value },
        );

        expect(JSON.parse(tracks.stdout.toString()).streams[0].id).toBe("0x100");
        replay.abort();

        const latest = (
          await captures.viewRequest(
            key,
            "identity",
            async () => {
              throw Error("duplicate provider");
            },
            new AbortController().signal,
          )
        ).body!.getReader();

        const next = await latest.read();
        expect(next.value?.[0]).toBe(0x47);

        const current = spawnSync(
          FFPROBE,
          ["-v", "error", "-show_entries", "stream=id", "-of", "json", "pipe:0"],
          { input: next.value },
        );

        expect(JSON.parse(current.stdout.toString()).streams[0].id).toBe("0x200");
        await latest.cancel();
      } finally {
        now.mockRestore();
        watch.abort();
        replay.abort();
        await captures.idle("identity");
      }
    },
  );

  it("retains converted clear TS HLS across a cancelled decoder and replays decoded media", async () => {
    const host = await startFakeHls({ live: { segmentMs: 6000 } });

    const runtime = runtimeFor(
      Playback.layer({ userAgent, ffmpeg: FFMPEG, ffprobe: FFPROBE }).pipe(
        Layer.provideMerge(PlaybackCoordination.layer),
        Layer.provideMerge(
          LiveCaptures.layer({ folder: await tempDir(), keepFree: 0 }).pipe(
            Layer.provide(PlaybackCoordination.layer),
          ),
        ),
        Layer.provideMerge(
          Subscriptions.layer({
            dataDir: await tempDir(),
            secrets: testSecrets,
            providerOptions: { userAgent },
          }),
        ),
      ),
    );

    try {
      const sub = await (
        await promised(runtime, Subscriptions)
      ).add({ server: host.link, username: "", password: "" });

      const playback = await promised(runtime, Playback);

      const session = await playback.open({ subscriptionId: sub.id, id: "epochs.test" }, LINUX, {
        repair: true,
      });

      const first = await firstBytes(session.url);
      first.stop();
      const before = await playback.timeline(session.sessionId);
      await vi.waitFor(
        async () => {
          expect((await playback.timeline(session.sessionId))!.end).toBeGreaterThan(before!.end);
        },
        { timeout: 15_000 },
      );
      await playback.seekLive(session.sessionId, before!.start);
      const response = await fetch(session.url);
      const reader = response.body!.getReader();
      const bytes = await take(reader, 256 * 1024);
      await reader.cancel();

      const decode = spawnSync(
        FFMPEG,
        ["-v", "error", "-i", "pipe:0", "-frames:v", "1", "-f", "null", "-"],
        { input: bytes },
      );

      expect(decode.status, decode.stderr.toString()).toBe(0);
      await playback.close(session.sessionId);
      expect(await playback.timeline(session.sessionId)).toBeNull();
    } finally {
      await runtime.dispose();
      await host.close();
    }
  }, 40_000);
  it("serves retained bytes through public Playback HTTP after its view reader closes", async () => {
    const { provider, playback } = await connectedPlayback({ rewind: true });
    const session = await playback.open(liveChannels(provider)[0]!, LINUX);
    const first = await firstBytes(session.url);
    const before = await playback.timeline(session.sessionId);
    first.stop();
    await vi.waitFor(async () => {
      expect((await playback.timeline(session.sessionId))!.end).toBeGreaterThan(before!.end);
    });
    const seek = await playback.seekLive(session.sessionId, before!.start);
    expect(seek!.cursor).toBe(before!.start);
    const replay = await firstBytes(session.url);
    expect(replay.bytes).toBeGreaterThan(0);
    replay.stop();
    const live = await playback.seekLive(session.sessionId, null);
    expect(live!.cursor).toBe(live!.end);
    await playback.close(session.sessionId);
    expect(await playback.timeline(session.sessionId)).toBeNull();
  });

  it("retains a view through pause and seeks independently of an attached recording", async () => {
    const { captures, key, provider, requests, open, folder } = await capturing({
      pieces: 16,
      pieceBytes: 188 * 1600,
    });

    const watch = new AbortController();
    const record = new AbortController();

    try {
      const first = (
        await captures.viewRequest(key, "watch", provider, watch.signal)
      ).body!.getReader();

      await take(first, 188 * 200);
      const before = captures.timeline("watch")!;

      const recording = (
        await captures.request(key, "record", provider, record.signal)
      ).body!.getReader();

      watch.abort();
      await take(recording, 188 * 400);
      expect(captures.timeline("watch")!.end).toBeGreaterThan(before.end);
      captures.seek("watch", before.start);
      const replay = new AbortController();

      const retained = (
        await captures.viewRequest(key, "watch", provider, replay.signal)
      ).body!.getReader();

      expect((await take(retained, 188))[0]).toBe(0x47);
      expect(captures.timeline("watch")!.cursor).toBe(before.start);
      replay.abort();
      await captures.idle("watch");
      expect(captures.timeline("watch")).toBeNull();
      await take(recording, 188 * 200);
      expect(open()).toBe(1);
      expect(requests()).toBe(1);
    } finally {
      watch.abort();
      record.abort();
      await captures.idle("watch");
      await captures.idle("record");
    }

    expect(open()).toBe(0);
    expect(await bytesIn(folder)).toBe(0);
  });

  it("re-resolves an evicted pending seek on attachment and reports its expired cursor", async () => {
    const { captures, key, provider } = await capturing();
    const watch = new AbortController();

    const first = (
      await captures.viewRequest(key, "watch", provider, watch.signal)
    ).body!.getReader();

    await take(first, 188 * 200);
    watch.abort();
    const oldest = captures.timeline("watch")!.start;
    expect(captures.seek("watch", oldest)).toBe(true);
    const now = vi.spyOn(Date, "now").mockReturnValue(oldest + 31 * 60_000);

    try {
      await vi.waitFor(() => expect(captures.timeline("watch")!.start).toBeGreaterThan(oldest));
      const resumed = new AbortController();

      try {
        const reader = (
          await captures.viewRequest(key, "watch", provider, resumed.signal)
        ).body!.getReader();

        expect((await take(reader, 188))[0]).toBe(0x47);
        const timeline = captures.timeline("watch")!;
        expect(timeline.expired).toBe(true);
        expect(timeline.cursor).toBe(timeline.start);
      } finally {
        resumed.abort();
      }
    } finally {
      now.mockRestore();
      await captures.idle("watch");
    }
  });

  it("expires retained arrival time even below the disk cap, after thirty minutes", async () => {
    const store = historyStore({
      folder: await tempDir(),
      bytes: 4096,
      pieceBytes: 188,
      keepFree: 0,
    });

    const history = store.create();
    const now = vi.spyOn(Date, "now");

    try {
      now.mockReturnValue(1_000);
      history.append(new Uint8Array(188));
      now.mockReturnValue(1_000 + 29 * 60_000);
      history.append(new Uint8Array(1));
      expect(history.bounds()!.start).toBe(1_000);
      now.mockReturnValue(1_001 + 30 * 60_000);
      history.append(new Uint8Array(1));
      expect(await history.read(0)).toBe("evicted");
      expect(history.bounds()!.start).toBe(1_000 + 29 * 60_000);
      expect(history.offsetAt(1_000)).toBe(188);
    } finally {
      now.mockRestore();
      await history.close();
    }
  });

  it("expires each piece in its turn, also when the computer's clock stepped back", async () => {
    const folder = await tempDir();

    const history = historyStore({
      folder,
      bytes: 4096,
      pieceBytes: 188,
      keepFree: 0,
    }).create();

    const minute = 60_000;
    const now = vi.spyOn(Date, "now");

    const arrive = async (time: number, oldest: number) => {
      now.mockReturnValue(time);
      history.append(new Uint8Array(188));
      expect(history.offsetAt(-Infinity)).toBe(oldest);
      await vi.waitFor(async () => expect(await bytesIn(folder)).toBe(history.end() - oldest));
    };

    try {
      await arrive(300 * minute, 0);
      await arrive(270 * minute, 0);
      await arrive(285 * minute, 0);
      // The second piece is too old now, and goes with the one before it.
      await arrive(300 * minute + 1, 188 * 2);
      await arrive(315 * minute, 188 * 2);
      await arrive(315 * minute + 1, 188 * 3);
    } finally {
      now.mockRestore();
      await history.close();
    }
  });

  it("answers readers at the live edge, rewound and far behind from the piece being filled", async () => {
    const history = historyStore({
      folder: await tempDir(),
      bytes: 4_000_000,
      pieceBytes: 2_000_000,
      keepFree: 0,
    }).create();

    const sent = Uint8Array.from({ length: 700_000 }, (_, at) => at * 31 + (at >> 8));
    const sizes = [188, 1448, 1, 1448, 600_000, 1316, 7, 1448];

    // Some read each chunk as it arrives, others only once all are in the piece.
    const readers = [1, sizes.length].flatMap((after) =>
      [0, 1000, 1448, 300_000].map((from) => ({ after, from, cursor: from })),
    );

    let arrived = 0;

    try {
      // Packets as a slow line brings them, and one chunk larger than a read answers.
      for (const [index, size] of sizes.entries()) {
        history.append(sent.subarray(arrived, arrived + size));
        arrived += size;

        for (const reader of readers.filter(({ after }) => index + 1 >= after)) {
          for (;;) {
            const read = await history.read(reader.cursor);

            if (!(read instanceof Uint8Array)) {
              expect(read).toBe("ahead");
              break;
            }

            expect(read.length).toBeGreaterThan(0);
            expect(read.length).toBeLessThanOrEqual(256 * 1024);
            const expected = sent.subarray(reader.cursor, reader.cursor + read.length);
            expect(Buffer.compare(read, expected)).toBe(0);
            reader.cursor += read.length;
          }

          expect(reader.cursor).toBe(Math.max(reader.from, arrived));
        }
      }
    } finally {
      await history.close();
    }
  });

  it("reads one provider request for every reader of the exact source, and ends it with the last", async () => {
    const { captures, key, otherKey, provider, requests, open } = await capturing();
    const watch = new AbortController();
    const record = new AbortController();
    const first = (await captures.request(key, "watch", provider, watch.signal)).body!.getReader();
    await take(first, 188 * 200);

    const second = (
      await captures.request(key, "record", provider, record.signal)
    ).body!.getReader();

    // The one joining mid-stream starts on a packet.
    expect((await take(second, 188))[0]).toBe(0x47);
    expect(requests()).toBe(1);

    // The same address under another login revision is another source.
    const other = new AbortController();
    const elsewhere = await captures.request(otherKey, "other", provider, other.signal);
    await take(elsewhere.body!.getReader(), 188);
    expect(requests()).toBe(2);
    other.abort();
    await captures.idle("other");
    expect(open()).toBe(1);

    // Either reader leaving leaves the other reading.
    watch.abort();
    await captures.idle("watch");
    await take(second, 188 * 400);
    expect(open()).toBe(1);
    record.abort();
    await captures.idle("record");
    expect(open()).toBe(0);
    expect(captures.reading(key)).toBe(false);
  });

  // Admission counts a reader's connection as the capture's once it reads: Record mustn't say it
  // shares before then, and then find every connection in use.
  it("tells a source is read only once its provider answered", async () => {
    const { captures, key, provider } = await capturing();
    const answered = Promise.withResolvers<void>();
    const watch = new AbortController();

    const opening = captures.request(
      key,
      "watch",
      async (signal) => {
        await answered.promise;

        return provider(signal);
      },
      watch.signal,
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(captures.reading(key)).toBe(false);
    answered.resolve();
    await take((await opening).body!.getReader(), 188);
    expect(captures.reading(key)).toBe(true);
    watch.abort();
    await captures.idle("watch");
  });

  it("shares only the exact source: subscription, channel, stream, address and headers, whatever their case or order", async () => {
    const { captures, source, provider, requests } = await capturing();
    const headers = { "User-Agent": "Box", Referer: "http://panel/" };

    const keys = [
      captureKey({ ...source, headers }),
      captureKey({ ...source, headers: { referer: "http://panel/", "user-agent": "Box" } }),
      captureKey({ ...source, headers: { ...headers, "User-Agent": "Other" } }),
      captureKey({ ...source, headers, subscriptionId: "other" }),
      captureKey({ ...source, headers, url: "http://provider/live/2.ts" }),
      // Two channels of a playlist, or two streams of one, at one address.
      captureKey({ ...source, headers, channelId: "2" }),
      captureKey({ ...source, headers, variantId: "2" }),
    ];

    const reading = new AbortController();

    for (const [index, key] of keys.entries())
      await take(
        (
          await captures.request(key, `reader ${index}`, provider, reading.signal)
        ).body!.getReader(),
        188,
      );
    // The second asks for the first's source, its headers written otherwise.
    expect(requests()).toBe(6);
    reading.abort();
    await Promise.all(keys.map((_key, index) => captures.idle(`reader ${index}`)));
  });

  it("counts the connection free only once the provider's request closed", async () => {
    const { captures, key, provider, open } = await capturing({ closeMs: 200 });
    const watch = new AbortController();
    await take(
      (await captures.request(key, "watch", provider, watch.signal)).body!.getReader(),
      188,
    );
    watch.abort();
    expect(open()).toBe(1);
    await captures.idle("watch");
    expect(open()).toBe(0);
  });

  it("empties what a run before left in its folder", async () => {
    const folder = join(await tempDir(), "live-history");
    // A name no capture of this run makes, so its absence tells the old run's files went.
    await mkdir(join(folder, "crashed"), { recursive: true });
    await writeFile(join(folder, "crashed", "0.ts"), new Uint8Array(188 * 100));
    const { captures, key, provider } = await capturing({ folder });
    const watch = new AbortController();
    await take(
      (await captures.request(key, "watch", provider, watch.signal)).body!.getReader(),
      188,
    );
    // The capture writes pieces of its own meanwhile, as its reader stopped reading.
    await vi.waitFor(async () => expect(await readdir(folder)).not.toContain("crashed"));
    watch.abort();
    await captures.idle("watch");
  });

  it("keeps its files within the budget, and fails only the reader that fell behind", async () => {
    const budget = 16 * 188 * 100;
    const { captures, folder, key, provider, open } = await capturing({ bytes: budget });

    const paused = (
      await captures.request(key, "paused", provider, new AbortController().signal)
    ).body!.getReader();

    await take(paused, 188);
    const live = new AbortController();
    const reader = (await captures.request(key, "live", provider, live.signal)).body!.getReader();

    // Four budgets' worth of the stream, while one reader reads nothing.
    const reading = (async () => {
      for (let read = 0; read < 4 * budget; read += 188 * 1000) await take(reader, 188 * 1000);
    })();

    // Sampling the files must not pause the reader that is meant to keep up.
    const [, most] = await Promise.all([reading, mostIn(folder, reading)]);

    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThanOrEqual(budget);
    await expect(
      (async () => {
        for (;;) if ((await paused.read()).done) return;
      })(),
    ).rejects.toBeInstanceOf(FellBehind);
    await take(reader, 188 * 100);
    live.abort();
    await captures.idle("live");
    expect(open()).toBe(0);
    expect(await bytesIn(folder)).toBe(0);
  });

  it("keeps two captures' files within one budget together", async () => {
    // One piece: two captures filling theirs at once can't both write.
    const budget = 188 * 100;
    const { captures, folder, key, otherKey, provider } = await capturing({ bytes: budget });
    const first = new AbortController();
    const second = new AbortController();

    // A reader of each that reads nothing: what it hasn't read goes to disk.
    for (const each of [key, otherKey])
      await take(
        (await captures.request(each, "paused", provider, first.signal)).body!.getReader(),
        188,
      );

    const readers = [
      (await captures.request(key, "first", provider, first.signal)).body!.getReader(),
      (await captures.request(otherKey, "second", provider, second.signal)).body!.getReader(),
    ];

    const most = await mostIn(
      folder,
      Promise.all(readers.map((reader) => take(reader, 188 * 200 * 40))),
    );

    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThanOrEqual(budget);
    first.abort();
    second.abort();
    await Promise.all([captures.idle("first"), captures.idle("second")]);
  });

  it("waits for a request abandoned while it opens to end before the connection counts free", async () => {
    const { captures, key } = await capturing();
    let ended = false;

    const opening = (signal: AbortSignal) =>
      new Promise<Response>((_resolve, reject) =>
        signal.addEventListener("abort", () =>
          setTimeout(() => {
            ended = true;
            reject(signal.reason);
          }, 200),
        ),
      );

    const watch = new AbortController();
    const asked = captures.request(key, "watch", opening, watch.signal).catch(() => null);
    watch.abort();
    await captures.idle("watch");
    expect(ended).toBe(true);
    await asked;
  });

  it("writes nothing to disk while every reader keeps up", async () => {
    const { captures, folder, key, provider } = await capturing({ pieceBytes: 188 * 1000 });
    const watch = new AbortController();
    const record = new AbortController();

    const readers = [
      (await captures.request(key, "watch", provider, watch.signal)).body!.getReader(),
      (await captures.request(key, "record", provider, record.signal)).body!.getReader(),
    ];

    // Ten pieces' worth, read as it comes.
    const most = await mostIn(
      folder,
      Promise.all(readers.map((reader) => take(reader, 10 * 188 * 1000))),
    );

    expect(most).toBe(0);
    watch.abort();
    record.abort();
    await Promise.all([captures.idle("watch"), captures.idle("record")]);
  });

  it("ends every reader of a stream the provider leaves silent, and asks anew for the next", async () => {
    const { captures, key, provider, requests, open } = await capturing({
      silenceMs: 300,
      pieces: 5,
    });

    const watch = new AbortController();
    const record = new AbortController();

    const readers = [
      (await captures.request(key, "watch", provider, watch.signal)).body!.getReader(),
      (await captures.request(key, "record", provider, record.signal)).body!.getReader(),
    ];

    await Promise.all(
      readers.map(async (reader) => {
        await expect(
          (async () => {
            for (;;) if ((await reader.read()).done) return;
          })(),
        ).rejects.toThrow("The provider stopped sending.");
      }),
    );

    await Promise.all([captures.idle("watch"), captures.idle("record")]);
    expect(open()).toBe(0);
    const again = new AbortController();
    await take(
      (await captures.request(key, "again", provider, again.signal)).body!.getReader(),
      188,
    );
    expect(requests()).toBe(2);
    again.abort();
    await captures.idle("again");
  });

  it("serves the live edge from memory when its folder can't be written", async () => {
    const parent = join(await tempDir(), "a-file");
    await writeFile(parent, "");
    const { captures, key, provider, open } = await capturing({ folder: join(parent, "history") });
    const live = new AbortController();
    const reader = (await captures.request(key, "live", provider, live.signal)).body!.getReader();
    await take(reader, 188 * 100 * 20);
    live.abort();
    await captures.idle("live");
    expect(open()).toBe(0);
  });

  it("asks once for an HLS media playlist and each segment its readers read, keeping the last four", async () => {
    const { captures, source } = await capturing();
    const key = captureKey({ ...source, format: "hls", url: "http://provider/live/1.m3u8" });
    const asked: string[] = [];
    let closed = 0;
    let empty = true;
    const segments = [...Array.from({ length: 10 }, (_, at) => `${at}.ts`), "arriving.ts"];

    const listing = (query: string) =>
      [
        "#EXTM3U",
        "#EXT-X-TARGETDURATION:2",
        "#EXT-X-MEDIA-SEQUENCE:0",
        ...segments.flatMap((name) => ["#EXTINF:2,", `${name}${query}`]),
        "",
      ].join("\n");

    const playlist = listing("");

    /** What the provider answers, from where fetch says it came. */
    const from = (body: ConstructorParameters<typeof Response>[0], url: string, status = 200) => {
      const answer = new Response(body, { status });
      Object.defineProperty(answer, "url", { value: url });

      return Promise.resolve(answer);
    };

    const provider = (address: string) => () => {
      asked.push(address);

      if (new URL(address).pathname.endsWith(".m3u8")) {
        // The first answer is empty; "moved" sends on to a token, which its segments carry too.
        if (empty) return ((empty = false), from(null, address, 204));

        if (address.endsWith("moved.m3u8"))
          return from(listing("?token=1"), "http://provider/live/1.m3u8?token=1");

        return from(address.includes("token") ? listing("?token=1") : playlist, address);
      }

      const packet = new Uint8Array(188).fill(0x47);

      if (!address.endsWith("arriving.ts")) return from(packet, address);

      // One that keeps arriving, and takes a moment to close once it is let go.
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(packet),
        cancel: () =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              closed++;
              resolve();
            }, 200),
          ),
      });

      return from(body, address);
    };

    const read = async (owner: string, name: string) => {
      const address = new URL(name, "http://provider/live/").href;

      const answer = await captures.resource(
        key,
        owner,
        address,
        provider(address),
        new AbortController().signal,
      );

      return (await answer.arrayBuffer()).byteLength;
    };

    const clock = quickClock();
    const later = () => clock.skip(1100);

    // An empty answer says nothing of the stream.
    expect(await read("watch", "1.m3u8")).toBe(0);
    expect(captures.reading(key)).toBe(false);
    expect(await read("watch", "1.m3u8")).toBe(playlist.length);
    expect(await read("record", "1.m3u8")).toBe(playlist.length);
    expect(asked).toHaveLength(2);
    expect(captures.reading(key)).toBe(true);
    // Who asked for it reads it anew, as alone; the other reads that.
    await read("watch", "1.m3u8");
    await read("record", "1.m3u8");
    expect(asked).toHaveLength(3);

    for (const name of segments.slice(0, 10)) expect(await read("watch", name)).toBe(188);

    for (const name of ["9.ts", "8.ts", "7.ts", "6.ts"]) await read("record", name);
    expect(asked).toHaveLength(13);
    // Older segments were let go: a reader that far behind asks the provider itself.
    await read("record", "5.ts");
    expect(asked).toHaveLength(14);

    // Half the target duration after one asked, its answer is no longer the other's either.
    await read("record", "1.m3u8");
    expect(asked).toHaveLength(15);
    later();
    await read("watch", "1.m3u8");
    expect(asked).toHaveLength(16);

    // Read where it sends on to a token, it is the same playlist there and at its first address,
    // read again at either, and its segments under the token are the same segments.
    await read("watch", "moved.m3u8");
    await read("record", "1.m3u8?token=1");
    expect(await read("record", "9.ts?token=1")).toBe(188);
    expect(asked).toHaveLength(17);
    later();
    await read("record", "1.m3u8?token=1");
    await read("watch", "moved.m3u8");
    expect(asked).toHaveLength(18);

    // A segment its only reader stops reading while it arrives isn't asked for any more, and the
    // last owner leaving waits for its request to close.
    const stop = new AbortController();
    const address = "http://provider/live/arriving.ts";
    const arriving = await captures.resource(key, "watch", address, provider(address), stop.signal);
    await arriving.body!.getReader().read();
    stop.abort();
    await captures.idle("watch");
    expect(captures.reading(key)).toBe(true);
    // One asking as it closes waits for that, and asks anew.
    const closing = captures.idle("record");
    expect(await read("again", "1.m3u8")).toBe(playlist.length);
    expect(closed).toBe(1);
    expect(asked).toHaveLength(20);
    await closing;
    // Another reads that; once alone, it reads the playlist anew.
    await read("other", "1.m3u8");
    expect(asked).toHaveLength(20);
    await captures.idle("again");
    await read("other", "1.m3u8");
    expect(asked).toHaveLength(21);
    await captures.idle("other");
    expect(captures.reading(key)).toBe(false);
  });

  it("never answers a segment from before the provider's numbering went back", async () => {
    const { captures, source } = await capturing();
    const key = captureKey({ ...source, format: "hls", url: "http://provider/live.m3u8" });
    // A packager that names segments by number, started again: its bytes say which start.
    let started = 1;
    let from = 100;
    let asked = 0;

    const provider = (address: string) => () => {
      asked++;

      if (address.endsWith(".m3u8"))
        return Promise.resolve(
          new Response(
            [
              "#EXTM3U",
              "#EXT-X-TARGETDURATION:2",
              `#EXT-X-MEDIA-SEQUENCE:${from}`,
              ...[0, 1, 2, 3].flatMap((at) => ["#EXTINF:2,", `stream${from + at}.ts`]),
              "",
            ].join("\n"),
          ),
        );

      return Promise.resolve(new Response(new Uint8Array([started])));
    };

    const read = async (name: string) => {
      const address = `http://provider/${name}`;

      const answer = await captures.resource(
        key,
        "watch",
        address,
        provider(address),
        new AbortController().signal,
      );

      return [...new Uint8Array(await answer.arrayBuffer())];
    };

    await read("live.m3u8");

    for (const at of [100, 101, 102, 103]) expect(await read(`stream${at}.ts`)).toEqual([1]);

    // Started again from 0, and later at 100 once more.
    started = 2;
    from = 0;
    await read("live.m3u8");

    for (const at of [0, 1, 2, 3]) await read(`stream${at}.ts`);
    from = 100;
    await read("live.m3u8");
    const before = asked;
    expect(await read("stream100.ts")).toEqual([2]);
    expect(asked).toBe(before + 1);
    await captures.idle("watch");
  });

  it("counts an HLS stream as read no more once its reader reads another of the channel's", async () => {
    const { captures, source } = await capturing();

    const [first, second] = ["1", "2"].map((variantId) =>
      captureKey({ ...source, variantId, format: "hls", url: `http://provider/${variantId}.m3u8` }),
    );

    const playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n0.ts\n";

    const read = async (key: string, address: string) =>
      (
        await captures.resource(
          key,
          "record",
          address,
          () => Promise.resolve(new Response(playlist)),
          new AbortController().signal,
        )
      ).text();

    await read(first!, "http://provider/1.m3u8");
    expect(captures.reading(first!)).toBe(true);
    // Its first segment couldn't be read, say: the recording goes on to the next stream.
    await read(second!, "http://provider/2.m3u8");
    expect(captures.reading(first!)).toBe(false);
    expect(captures.reading(second!)).toBe(true);
    await captures.idle("record");
    expect(captures.reading(second!)).toBe(false);
  });

  it("holds every reader of an HLS stream offered in several qualities to the one Watch read, until one is left", async () => {
    const clock = quickClock();
    const { captures, source } = await capturing();
    const key = captureKey({ ...source, format: "hls", url: "http://provider/live/master.m3u8" });
    const asked: string[] = [];

    const master = [
      "#EXTM3U",
      '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
      "hd.m3u8?token=1",
      '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,CODECS="avc1.640028,mp4a.40.2"',
      "sd.m3u8?token=1",
      '#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160,CODECS="avc1.640033,mp4a.40.2"',
      "uhd.m3u8?token=1",
      "",
    ].join("\n");

    const media = (name: string) =>
      `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:2,\n${name}-7.ts\n`;

    const read = async (owner: string, name: string, joining = false) => {
      const answer = await captures.resource(
        key,
        owner,
        new URL(name, "http://provider/live/").href,
        (address) => {
          asked.push(new URL(address).pathname.slice(6));
          const file = /(\w+)\.m3u8/.exec(address)?.[1];

          return Promise.resolve(new Response(file === "master" ? master : media(file ?? "")));
        },
        new AbortController().signal,
        joining,
      );

      return answer.text();
    };

    const variant = (name: string) => `http://provider/live/${name}.m3u8?token=1`;

    // Watch alone picks and changes its quality as it would without sharing.
    await read("watch", "master.m3u8");
    expect(await read("watch", "hd.m3u8?token=1")).toBe(media("hd"));
    expect(await read("watch", "sd.m3u8?token=1&_HLS_msn=7")).toBe(media("sd"));
    expect(captures.reading(key)).toBe(true);
    expect(captures.joins(key)).toBe(variant("sd"));
    expect(captures.fixed("watch")).toBeNull();

    // A recording joins: it is given the same variants, and both hold the one Watch reads.
    expect(await read("record", "master.m3u8")).toBe(master);
    expect(captures.fixed("watch")).toBe(variant("sd"));
    expect(captures.fixed("record")).toBe(variant("sd"));
    expect(await read("record", "sd.m3u8?token=1")).toBe(media("sd"));
    // Watch asking for another quality meanwhile reads the held one's, from the provider once.
    clock.skip(1100);
    expect(await read("watch", "hd.m3u8?token=1")).toBe(media("sd"));
    expect(await read("record", "sd.m3u8?token=1")).toBe(media("sd"));
    expect(asked).toEqual(["master.m3u8", "hd.m3u8", "sd.m3u8", "sd.m3u8", "sd.m3u8"]);
    // Another recording joining keeps it held when the first leaves.
    await read("again", "master.m3u8");
    await captures.idle("record");
    expect(captures.fixed("watch")).toBe(variant("sd"));

    // With Watch alone again, it reads what it asks for.
    await captures.idle("again");
    expect(captures.fixed("watch")).toBeNull();
    expect(await read("watch", "hd.m3u8?token=1")).toBe(media("hd"));

    // In 2160 lines, more than a recording takes, it is no stream to join: a recording admitted
    // on a connection of its own reads the provider itself, holding Watch to nothing.
    await read("watch", "uhd.m3u8?token=1");
    expect(captures.reading(key)).toBe(false);
    expect(captures.joins(key)).toBeNull();
    asked.length = 0;
    await read("other", "master.m3u8");
    expect(await read("other", "sd.m3u8?token=1")).toBe(media("sd"));
    expect(await read("other", "sd.m3u8?token=1")).toBe(media("sd"));
    expect(asked).toEqual(["master.m3u8", "sd.m3u8", "sd.m3u8"]);
    expect(captures.fixed("watch")).toBeNull();
    // Its own connection stays separate after Watch leaves and the recording refreshes.
    await captures.idle("watch");
    expect(await read("other", "sd.m3u8?token=1")).toBe(media("sd"));
    expect(captures.reading(key)).toBe(false);
    await captures.idle("other");
    await read("watch", "master.m3u8");
    await read("watch", "uhd.m3u8?token=1");
    // One admitted to share it as Watch went to 2160 holds Watch to the quality it reads instead.
    await read("record", "master.m3u8", true);
    expect(captures.fixed("watch")).toBeNull();
    expect(await read("record", "sd.m3u8?token=1", true)).toBe(media("sd"));
    expect(captures.fixed("watch")).toBe(variant("sd"));
    await captures.idle("record");
    await captures.idle("watch");
  });

  it("tells HLS variants and their segments apart by their query, also once its variants are asked for again", async () => {
    const { captures, source } = await capturing();
    const key = captureKey({ ...source, format: "hls", url: "http://provider/master.m3u8" });
    let token = 1;
    const asked: string[] = [];

    const master = () =>
      [
        "#EXTM3U",
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="English",URI="subs.m3u8"',
        "#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080",
        "leaf.m3u8",
        ...["hd", "sd"].flatMap((quality) => [
          "#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720",
          `leaf.m3u8?quality=${quality}&token=${token}`,
        ]),
        '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720,SUBTITLES="s"',
        `leaf.m3u8?quality=subtitled&token=${token}`,
        "",
      ].join("\n");

    const read = async (owner: string, name: string) => {
      const answer = await captures.resource(
        key,
        owner,
        new URL(name, "http://provider/").href,
        (address) => {
          const url = new URL(address);
          const quality = url.searchParams.get("quality") ?? "plain";
          asked.push(`${url.pathname.slice(1)} ${quality}`);

          return Promise.resolve(
            new Response(
              url.pathname === "/master.m3u8"
                ? master()
                : url.pathname === "/leaf.m3u8"
                  ? `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:5\n#EXTINF:2,\nsegment.ts?quality=${quality}\n`
                  : quality,
            ),
          );
        },
        new AbortController().signal,
      );

      return answer.text();
    };

    const sd = "http://provider/leaf.m3u8?quality=sd&token=1";

    // Watch alone: a segment of each variant is that variant's.
    await read("watch", "master.m3u8");
    await read("watch", "leaf.m3u8?quality=hd&token=1");
    expect(await read("watch", "segment.ts?quality=hd")).toBe("hd");
    expect(await read("watch", "leaf.m3u8?quality=sd&token=1&_HLS_msn=5")).toContain("sd");
    expect(await read("watch", "segment.ts?quality=sd")).toBe("sd");
    // The variant without a query is a variant of its own.
    expect(captures.joins(key)).toBe(sd);

    // A recording holds both to it, also once Watch's variants are asked for again under new
    // tokens.
    await read("record", "master.m3u8");
    expect(captures.fixed("watch")).toBe(sd);
    expect(await read("record", "leaf.m3u8?quality=hd&token=1")).toContain("quality=sd");
    token = 2;
    expect(await read("watch", "master.m3u8")).toContain("token=2");
    expect(await read("watch", "leaf.m3u8?quality=hd&token=2")).toContain("quality=sd");
    expect(captures.fixed("record")).toBe(sd);
    expect(asked.filter((each) => each.endsWith(" hd"))).toEqual(["leaf.m3u8 hd", "segment.ts hd"]);
    await captures.idle("record");

    // Its subtitles in a rendition of their own, a recording would leave out: no stream to join.
    await read("watch", "leaf.m3u8?quality=subtitled&token=1");
    expect(captures.reading(key)).toBe(false);
    await captures.idle("watch");

    // A recording reading such a quality: Watch, admitted on a connection of its own, reads the
    // provider itself, and the recording keeps its quality.
    await read("record", "master.m3u8");
    await read("record", "leaf.m3u8?quality=subtitled&token=2");
    await read("watch", "master.m3u8");
    expect(await read("watch", "leaf.m3u8?quality=sd&token=2")).toContain("quality=sd");
    expect(captures.fixed("record")).toBeNull();
    expect(await read("record", "leaf.m3u8?quality=subtitled&token=2")).toContain("subtitled");
    await captures.idle("watch");
    await captures.idle("record");
  });

  it("keeps an HLS variant itself at the address its playlist sends on to, and its numbering its own", async () => {
    const clock = quickClock();
    const { captures, source } = await capturing();
    const key = captureKey({ ...source, format: "hls", url: "http://provider/master.m3u8" });
    const asked: string[] = [];
    const from = { hd: 10, sd: 10 };
    let started = 1;
    let token = 0;
    let moved = "t";

    const read = async (owner: string, name: string) => {
      const answer = await captures.resource(
        key,
        owner,
        new URL(name, "http://provider/").href,
        (address) => {
          const url = new URL(address);
          asked.push(url.pathname.slice(1));

          const answer = (body: string, at = address) => {
            const response = new Response(body);
            Object.defineProperty(response, "url", { value: at });

            return Promise.resolve(response);
          };

          if (url.pathname === "/master.m3u8")
            return answer(
              `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1920x1080\nhd.m3u8${token ? `?token=${token}` : ""}\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\nsd.m3u8${token ? `?token=${token}` : ""}\n`,
            );

          const variant = /^\/(?:(?:t|next)\/)?(hd|sd)\.m3u8$/.exec(url.pathname)?.[1] as
            "hd" | "sd";

          if (variant) {
            const list = `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${from[variant]}\n#EXTINF:2,\n${variant}-${from[variant]}.ts\n`;

            // hd's playlist sends on to one under a token.
            return answer(
              list,
              variant === "hd" ? `http://provider/${moved}/hd.m3u8?token=1` : address,
            );
          }

          return answer(`${url.pathname.slice(1)} ${started}`);
        },
        new AbortController().signal,
      );

      return answer.text();
    };

    await read("watch", "master.m3u8");
    await read("watch", "hd.m3u8");

    // More than 256 variant addresses must not stop a new redirect being held to the share.
    for (token = 1; token <= 130; token++) await read("watch", "master.m3u8");
    moved = "next";
    await read("watch", "hd.m3u8");

    // Reading at the redirect itself keeps it recent while other tokens turn over.
    for (token = 131; token <= 261; token++) {
      await read("watch", "master.m3u8");
      await read("watch", "next/hd.m3u8?token=1");
    }

    await read("watch", "sd.m3u8");
    await read("record", "master.m3u8");
    expect(await read("watch", "next/hd.m3u8?token=1")).toContain("sd-10.ts");
    await captures.idle("record");
    moved = "t";
    await read("watch", "hd.m3u8");
    await read("record", "master.m3u8");
    expect(captures.fixed("record")).toBe("http://provider/hd.m3u8");
    expect(await read("watch", "t/hd-10.ts")).toBe("t/hd-10.ts 1");
    // The recording reads hd again where it was sent, anew: hd still, held, its segment asked
    // once.
    clock.skip(1100);
    await read("record", "t/hd.m3u8?token=1");
    expect(captures.fixed("record")).toBe("http://provider/hd.m3u8");
    expect(await read("record", "t/hd-10.ts")).toBe("t/hd-10.ts 1");
    expect(asked.filter((each) => each.endsWith(".ts"))).toEqual(["t/hd-10.ts"]);
    await captures.idle("record");

    // sd's packager starts again from 0 while Watch reads it: hd's kept segment stays hd's.
    await read("watch", "sd.m3u8");
    expect(await read("watch", "sd-10.ts")).toBe("sd-10.ts 1");
    started = 2;
    from.sd = 0;
    clock.skip(1100);
    await read("watch", "sd.m3u8");
    from.sd = 10;
    clock.skip(1100);
    await read("watch", "sd.m3u8");
    expect(await read("watch", "sd-10.ts")).toBe("sd-10.ts 2");
    expect(await read("watch", "t/hd-10.ts")).toBe("t/hd-10.ts 1");
    await captures.idle("watch");
  });
});

describe.skipIf(!hasFfmpeg)("live history", () => {
  it("decodes pictures read from where it was a moment ago", async () => {
    const store = historyStore({
      folder: join(await tempDir(), "history"),
      bytes: 1024 ** 3,
      pieceBytes: 188 * 100,
      keepFree: 0,
    });

    const history = store.create();
    const recording = fixture("h264-subtitles.mpegts");
    const started = Date.now();

    for (let offset = 0; offset < recording.length; offset += 188 * 50) {
      history.append(recording.subarray(offset, offset + 188 * 50));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    // About half way back, from the piece that began then.
    const from = history.offsetAt(started + (Date.now() - started) / 2);
    expect(from).toBeGreaterThan(0);
    expect(from % 188).toBe(0);
    const read: Uint8Array[] = [];

    for (let offset = from; offset < history.end();) {
      const bytes = await history.read(offset);

      if (!(bytes instanceof Uint8Array)) throw new Error(`Read ${bytes}`);
      read.push(bytes);
      offset += bytes.length;
    }

    const path = join(await tempDir(), "rewound.ts");
    await writeFile(path, Buffer.concat(read));

    const result = spawnSync(
      FFPROBE,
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

    expect(Number.parseInt(result.stdout, 10)).toBeGreaterThan(0);
    await history.close();
  });
});

// A recording's file as playback reads it while it grows, from a source the test drives.
describe("growing copy readers", () => {
  async function growing(bytes: Buffer = Buffer.from("first")) {
    const root = await tempDir();
    const path = join(root, "capture.ts");
    await writeFile(path, bytes);
    const found = await stat(path, { bigint: true });

    let extent: RecordingExtent = {
      revision: 0,
      device: found.dev.toString(),
      inode: found.ino.toString(),
      bytes: bytes.length,
      status: { kind: "recording" },
      final: false,
      duration: null,
      seekable: [],
      gaps: [],
    };

    const listeners = new Set<() => void>();
    const waiting = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    let waits = 0;

    const source: RecordingFile = {
      read: async () => extent,
      wait: async (revision, signal) => {
        waits++;
        signal.throwIfAborted();

        if (extent.revision > revision) return extent;
        waiting.resolve();
        await new Promise<void>((resolve, reject) => {
          const done = () => {
            listeners.delete(done);
            signal.removeEventListener("abort", abort);
            resolve();
          };

          const abort = () => {
            listeners.delete(done);
            cancelled.resolve();
            reject(signal.reason);
          };

          listeners.add(done);
          signal.addEventListener("abort", abort, { once: true });
        });

        return extent;
      },
    };

    return {
      path,
      root,
      source,
      waiting: waiting.promise,
      get waits() {
        return waits;
      },
      cancelled: cancelled.promise,
      update: (patch: Partial<RecordingExtent>) => {
        extent = { ...extent, ...patch, revision: extent.revision + 1 };

        for (const done of listeners) done();
      },
      clean: () => rm(root, { recursive: true, force: true }),
    };
  }

  it("retries a snapshot after its first request is aborted during the read", async () => {
    const file = await growing();
    const entered = Promise.withResolvers<void>();
    let first = true;

    const request = fileRequest(file.path, "ts", {
      ...file.source,
      read: async (signal) => {
        if (first) {
          first = false;
          entered.resolve();
          await new Promise<void>((_, reject) => {
            signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
          });
        }

        return file.source.read(signal);
      },
    });

    const abort = new AbortController();

    try {
      const pending = request("", { signal: abort.signal });
      const rejected = expect(pending).rejects.toThrow("probe disconnected");
      await entered.promise;
      abort.abort(new Error("probe disconnected"));
      await rejected;
      expect(await (await request("")).text()).toBe("first");
    } finally {
      await file.clean();
    }
  });

  it("keeps concurrent recording reads in revision order when an earlier read is delayed", async () => {
    const file = await growing();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let first = true;

    const source = recordingFile(file.path, {
      ...file.source,
      read: async () => {
        const extent = await file.source.read();

        if (first) {
          first = false;
          entered.resolve();
          await release.promise;
        }

        return extent;
      },
    });

    try {
      const earlier = source.read();

      // Observe both outcomes immediately so a refused read cannot escape test cleanup.
      const result = Promise.all([
        earlier,
        (async () => {
          await entered.promise;
          await appendFile(file.path, "second");
          file.update({ bytes: 11 });
          const later = source.read();
          await new Promise<void>((resolve) => setImmediate(resolve));
          release.resolve();

          return later;
        })(),
      ]);

      await expect(result).resolves.toMatchObject([
        { revision: 0, bytes: 5 },
        { revision: 1, bytes: 11 },
      ]);
    } finally {
      release.resolve();
      await file.clean();
    }
  });

  it("cancels a queued recording read without waiting for another reader", async () => {
    const file = await growing();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const source = recordingFile(file.path, {
      ...file.source,
      read: async () => {
        entered.resolve();
        await release.promise;

        return file.source.read();
      },
    });

    const first = source.read();
    await entered.promise;
    const controller = new AbortController();
    let refused = false;

    const queued = source.read(controller.signal).catch(() => {
      refused = true;
    });

    try {
      controller.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(refused).toBe(true);
    } finally {
      release.resolve();
      await Promise.allSettled([first, queued]);
      await file.clean();
    }
  });

  it("streams a captured extent without rescanning its source for each disk chunk", async () => {
    const bytes = Buffer.alloc(512 * 1024, 7);
    const file = await growing(bytes);
    let reads = 0;

    const request = fileRequest(
      file.path,
      "ts",
      {
        ...file.source,
        read: async (signal) => {
          reads++;

          return file.source.read(signal);
        },
      },
      "follow",
    );

    try {
      const response = await request("", { headers: { range: `bytes=0-${bytes.length - 1}` } });
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
      // Reading already committed bytes must not compete with media indexing per 64 KiB.
      expect(reads).toBe(1);
    } finally {
      await file.clean();
    }
  });

  it("bounds probes, follows append at temporary EOF and drains at final EOF", async () => {
    const file = await growing();

    try {
      const probe = fileRequest(file.path, "ts", file.source, "snapshot");
      expect(await (await probe("")).text()).toBe("first");
      const follow = await fileRequest(file.path, "ts", file.source, "follow")("");
      expect(follow.headers.has("content-length")).toBe(false);
      const body = follow.body!.getReader();
      expect(Buffer.from((await body.read()).value!).toString()).toBe("first");
      const pending = body.read();
      await file.waiting;
      await appendFile(file.path, "second");
      file.update({ bytes: 11 });
      expect(Buffer.from((await pending).value!).toString()).toBe("second");
      file.update({ final: true, status: { kind: "complete" } });
      expect((await body.read()).done).toBe(true);
      expect(await (await probe("")).text()).toBe("first");
      expect(
        (
          await fileRequest(
            file.path,
            "ts",
            file.source,
            "follow",
          )("", { headers: { range: "bytes=11-" } })
        ).status,
      ).toBe(416);
    } finally {
      await file.clean();
    }
  });

  it.each(["missing", "replaced", "truncated"])(
    "refuses a %s file after opening",
    async (change) => {
      const file = await growing();

      try {
        const request = fileRequest(file.path, "ts", file.source, "follow");
        expect(await (await request("", { headers: { range: "bytes=0-0" } })).text()).toBe("f");

        if (change === "truncated") await truncate(file.path, 1);
        else {
          await rename(file.path, `${file.path}.old`);

          if (change === "replaced") await writeFile(file.path, "other");
        }

        await expect(request("")).rejects.toThrow();
      } finally {
        await file.clean();
      }
    },
  );

  it("cancels EOF waits on abort and reader cancellation without finalizing capture", async () => {
    for (const abort of [false, true]) {
      const file = await growing(Buffer.alloc(0));
      const controller = new AbortController();

      try {
        const answer = await fileRequest(
          file.path,
          "ts",
          file.source,
          "follow",
        )("", { signal: controller.signal });

        const reader = answer.body!.getReader();
        const pending = reader.read();
        await file.waiting;

        if (abort) {
          controller.abort();
          await expect(pending).rejects.toThrow();
        } else {
          await reader.cancel();
          expect((await pending).done).toBe(true);
        }

        expect((await file.source.read()).final).toBe(false);
      } finally {
        await file.clean();
      }
    }
  });

  function copyRuntime(dataDir: string) {
    return runtimeFor(
      Playback.layer({ userAgent, ffmpeg: FFMPEG, ffprobe: FFPROBE }).pipe(
        Layer.provideMerge(PlaybackCoordination.layer),
        Layer.provideMerge(
          Subscriptions.layer({
            dataDir,
            secrets: testSecrets,
            providerOptions: { userAgent },
          }),
        ),
      ),
    );
  }

  it.skipIf(!hasFfmpeg).each([
    { indexed: false, start: 0, packets: 165 },
    { indexed: true, start: 0, packets: 400 },
    { indexed: true, start: 1.1, packets: 600 },
  ])(
    "plays a growing recording at $start before more bytes arrive (indexed: $indexed)",
    async ({ indexed, start, packets }) => {
      // Each start has about two seconds of video and fewer than eight AAC PES packets per track.
      const bytes = indexed ? fixture("h264-subtitles.mpegts") : fixture("h264-aac.mpegts");
      const file = await growing(bytes.subarray(0, packets * 188));
      const runtime = copyRuntime(file.root);
      const local = await promised(runtime, Playback);

      try {
        const copy = await local.openCopy(
          {
            id: "in-progress",
            kind: "recording",
            path: file.path,
            container: "ts",
            title: { kind: "movie", id: "in-progress" },
            progress: null,
            recording: indexed
              ? indexRecording(file.path, recordingFile(file.path, file.source))
              : file.source,
          },
          LINUX,
        );

        if (indexed) {
          expect((await local.copyState(copy.sessionId))?.recording?.seekable).toHaveLength(1);
        }

        const response = await fetch(start ? copy.url + "?start=" + start : copy.url, {
          signal: AbortSignal.timeout(4000),
        });

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("video/mp4");

        // The second keyframe is at 2.4 s, relative to a file origin of 1.378667 s.
        if (start > 0)
          expect(Number(response.headers.get("x-start"))).toBeCloseTo(2.4 - 1.378667, 3);

        // Keep the source open until actual media follows the MP4 initialization segment.
        let body = Buffer.alloc(0);
        let started = false;

        for await (const chunk of response.body!) {
          body = Buffer.concat([body, chunk]);

          const media = body.indexOf("mdat");

          if (!started && media >= 0 && body.length > media + 4) {
            expect((await file.source.read()).final).toBe(false);
            started = true;
            file.update({ final: true, status: { kind: "complete" } });
          }
        }

        expect(started).toBe(true);
        expect(playerReceivesBytes(body)).toEqual({
          video: "h264",
          audio: "aac",
        });
      } finally {
        await runtime.dispose();
        await file.clean();
      }
    },
  );

  it.skipIf(!hasFfmpeg).each([
    {
      label: "mid-GOP cut at 15%",
      fraction: 0.15,
      expectedSkewS: 2.4 - 1.741333,
      expectedXStartS: 2.4 - 1.741333,
      seek: 1.7,
    },
    {
      label: "mid-GOP cut at 40%",
      fraction: 0.4,
      expectedSkewS: 3.4 - 2.829333,
      // A subtitle packet at 2.4 s sets format.start_time (probe.origin), so x-start is 3.4 - 2.4.
      expectedXStartS: 1,
      seek: null,
    },
  ])(
    "aligns video and audio tfdt timelines on a $label recording",
    async ({ fraction, expectedSkewS, expectedXStartS, seek }) => {
      const full = fixture("h264-subtitles.mpegts");
      const packets = Math.floor(full.length / 188);
      const cut = full.subarray(Math.floor(packets * fraction) * 188);
      const file = await growing(cut);
      file.update({ final: true, status: { kind: "complete" } });
      const runtime = copyRuntime(file.root);
      const local = await promised(runtime, Playback);

      try {
        const copy = await local.openCopy(
          {
            id: `aligned-${Math.round(fraction * 100)}`,
            kind: "recording",
            path: file.path,
            container: "ts",
            title: { kind: "movie", id: "aligned-recording" },
            progress: null,
            recording: indexRecording(file.path, recordingFile(file.path, file.source)),
          },
          LINUX,
        );

        const atZero = await fetch(copy.url, { signal: AbortSignal.timeout(4000) });
        expect(atZero.status).toBe(200);
        const body0 = Buffer.from(await atZero.arrayBuffer());
        const moofs0 = mp4FragmentDecodeTimes(body0);
        expect(moofs0.length).toBeGreaterThanOrEqual(2);
        // Chromium MSE ignores leading empty edits in moov/elst (what ffmpeg emitted without
        // frag_discont), so moof[0] tfdt must preserve the real track-start skew (first video IDR
        // minus first audio packet) rather than resetting both tracks to 0, and subsequent
        // fragments must share one timeline.
        expect(moofs0[0]!.vide! - moofs0[0]!.soun!).toBeCloseTo(expectedSkewS, 1);
        expect(Math.abs(moofs0[1]!.soun! - moofs0[1]!.vide!)).toBeLessThan(0.1);
        expect(readMp4Start(body0).firstFragment).toBeCloseTo(moofs0[0]!.vide!, 3);
        expect(Number(atZero.headers.get("x-start"))).toBeCloseTo(expectedXStartS, 2);

        if (seek !== null) {
          const sought = await fetch(`${copy.url}?start=${seek}`, {
            signal: AbortSignal.timeout(4000),
          });

          expect(sought.status).toBe(200);
          const bodySeek = Buffer.from(await sought.arrayBuffer());
          const moofsSeek = mp4FragmentDecodeTimes(bodySeek);
          expect(moofsSeek.length).toBeGreaterThanOrEqual(2);
          expect(Math.abs(moofsSeek[1]!.soun! - moofsSeek[1]!.vide!)).toBeLessThan(0.1);
          expect(readMp4Start(bodySeek).firstFragment).toBeCloseTo(moofsSeek[0]!.vide!, 3);
        }
      } finally {
        await runtime.dispose();
        await file.clean();
      }
    },
  );

  it.skipIf(!hasFfmpeg)(
    "keeps negative-DTS titles non-negative and anchors B-frame seeks on presentation time",
    async () => {
      const root = await tempDir();
      const mp4Path = join(root, "primed.mp4");
      await writeFile(mp4Path, fixture("title-h264-aac.mp4"));
      const runtime = copyRuntime(root);
      const local = await promised(runtime, Playback);

      try {
        const primed = await local.openCopy(
          {
            id: "primed-mp4",
            kind: "download",
            path: mp4Path,
            container: "mp4",
            title: { kind: "movie", id: "primed-mp4" },
            progress: null,
          },
          LINUX,
        );

        // Starting at 0 with negative AAC priming DTS must stay bounded and non-negative in tfdt
        // (no uint64 underflow under frag_discont).
        const atZero = await fetch(primed.url, { signal: AbortSignal.timeout(4000) });
        expect(atZero.status).toBe(200);
        const moofs0 = mp4FragmentDecodeTimes(Buffer.from(await atZero.arrayBuffer()));
        expect(moofs0.length).toBeGreaterThanOrEqual(2);
        expect(moofs0[0]!.vide!).toBeGreaterThanOrEqual(0);
        expect(moofs0[0]!.vide!).toBeLessThan(1);
        expect(moofs0[0]!.soun!).toBeGreaterThanOrEqual(0);
        expect(moofs0[0]!.soun!).toBeLessThan(1);
        expect(Math.abs(moofs0[1]!.soun! - moofs0[1]!.vide!)).toBeLessThan(0.1);

        // Seeking a copied B-frame title (keyframe DTS 5.920 s, PTS 6.000 s) emits a single
        // positive media-time edit that Chromium applies, so x-start must report the keyframe's
        // presentation time (6.000 s) to keep subtitles and saved positions on the title clock.
        const sought = await fetch(`${primed.url}?start=7`, { signal: AbortSignal.timeout(4000) });
        expect(sought.status).toBe(200);
        const bodySeek = Buffer.from(await sought.arrayBuffer());
        const moofsSeek = mp4FragmentDecodeTimes(bodySeek);
        expect(moofsSeek.length).toBeGreaterThanOrEqual(2);
        expect(Number(sought.headers.get("x-start"))).toBeCloseTo(6, 3);
        expect(readMp4Start(bodySeek).firstFragment).toBeCloseTo(moofsSeek[0]!.vide!, 3);
        expect(Math.abs(moofsSeek[1]!.soun! - moofsSeek[1]!.vide!)).toBeLessThan(0.1);
      } finally {
        await runtime.dispose();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!hasFfmpeg)(
    "binds state to the exact session owner and recording identity, retaining unknown media facts",
    async () => {
      const file = await growing(fixture("h264-aac.mpegts"));

      const runtime = copyRuntime(file.root);
      const local = await promised(runtime, Playback);
      const changed = await collect(runtime, local.copyChanged);

      try {
        const copy = await local.openCopy(
          {
            id: "kept-recording",
            kind: "recording",
            owner: { id: "captured-owner", revision: 7 },
            path: file.path,
            container: "ts",
            title: { kind: "movie", id: "kept-recording" },
            progress: null,
            recording: file.source,
          },
          LINUX,
        );

        const state = await local.copyState(copy.sessionId);
        expect(state).toMatchObject({
          kind: "recording",
          copy: "kept-recording",
          owner: { id: "captured-owner", revision: 7 },
          duration: null,
          recording: { revision: 0, final: false, seekable: [], gaps: [] },
        });
        expect(state?.audio.length).toBeGreaterThan(0);
        expect(state?.recording).not.toHaveProperty("bytes");
        await file.waiting;
        file.update({
          status: { kind: "paused", why: "stream" },
          gaps: [{ from: 1000, to: null, why: "stream" }],
        });
        await expect.poll(() => changed.includes(copy.sessionId)).toBe(true);
        expect(await local.copyState(copy.sessionId)).toMatchObject({
          duration: null,
          recording: {
            revision: 1,
            final: false,
            seekable: [],
            gaps: [{ from: 1000, to: null, why: "stream" }],
          },
        });
        const beforeWrites = changed.length;
        const clock = quickClock();

        for (let write = 0; write < 5; write++) {
          file.update({});
          await new Promise((resolve) => setTimeout(resolve, 20));
        }

        expect(changed.length - beforeWrites).toBeLessThanOrEqual(1);
        // Bytes alone are told of once a second at most.
        await clock.hurry(async () => {
          await expect.poll(() => changed.length).toBe(beforeWrites + 1);
        });
        const waitsBeforeClose = file.waits;
        file.update({});
        await expect.poll(() => file.waits).toBeGreaterThan(waitsBeforeClose);
        await local.closeCopy("kept-recording");
        await file.cancelled;
        expect((await file.source.read()).final).toBe(false);
        expect(await local.copyState(copy.sessionId)).toBeNull();

        const waitsBeforeReopen = file.waits;

        const following = await local.openCopy(
          {
            id: "kept-recording",
            kind: "recording",
            path: file.path,
            container: "ts",
            title: { kind: "movie", id: "kept-recording" },
            progress: null,
            recording: file.source,
          },
          LINUX,
        );

        await expect.poll(() => file.waits).toBeGreaterThan(waitsBeforeReopen);
        const beforeFinal = changed.length;
        file.update({ final: true, status: { kind: "complete" } });
        await expect.poll(() => changed.length, { timeout: 500 }).toBe(beforeFinal + 1);
        expect(changed.at(-1)).toBe(following.sessionId);
        await local.closeCopy("kept-recording");

        expect((await file.source.read()).final).toBe(true);
        expect(await local.copyState(copy.sessionId)).toBeNull();
        file.update({
          duration: 5,
          gaps: [{ from: 1000, to: 2000, why: "stream" }],
          seekable: [{ from: 0, to: 5 }],
          final: true,
          status: { kind: "complete" },
        });

        const finished = await local.openCopy(
          {
            id: "kept-recording",
            kind: "recording",
            path: file.path,
            container: "ts",
            title: { kind: "movie", id: "kept-recording" },
            progress: null,
            recording: file.source,
          },
          LINUX,
        );

        expect(await local.copyState(finished.sessionId)).toMatchObject({
          duration: 5,
          recording: { final: true, seekable: [{ from: 0, to: 5 }] },
        });
        await local.close(finished.sessionId);
        expect(await local.copyState(finished.sessionId)).toBeNull();
        expect(await local.copyState("unknown-session")).toBeNull();
      } finally {
        await runtime.dispose();
        await file.clean();
      }
    },
  );

  it("indexes identical recording facts across unaligned appends, multi-chunk scans and unchanged re-reads", async () => {
    const base = fixture("h264-subtitles.mpegts");
    // Pad with valid MPEG-TS null packets (PID 0x1fff) after the first half so the stream exceeds
    // the 256 KiB read chunk size while keeping PTS and continuity counters intact.
    const split = Math.floor(base.length / 188 / 2) * 188;
    const nullPacket = Buffer.alloc(188, 0xff);
    nullPacket.set([0x47, 0x1f, 0xff, 0x10]);
    const padding = Buffer.concat(Array.from({ length: 1500 }, () => nullPacket));
    const whole = Buffer.concat([base.subarray(0, split), padding, base.subarray(split)]);
    const wholeFile = await growing(whole);
    const splitFile = await growing(whole.subarray(0, 100));

    try {
      const expected = await indexRecording(
        wholeFile.path,
        recordingFile(wholeFile.path, wholeFile.source),
      ).read();

      expect(whole.length).toBeGreaterThan(256 * 1024);
      expect(expected.access?.length).toBeGreaterThan(1);

      const incremental = indexRecording(
        splitFile.path,
        recordingFile(splitFile.path, splitFile.source),
      );

      let written = 100;
      const steps = [73, 189, 1000, 13_337, 262_144 + 77];

      for (let i = 0; written < whole.length; i++) {
        const size = steps[i % steps.length]!;
        const next = Math.min(whole.length, written + size);
        await appendFile(splitFile.path, whole.subarray(written, next));
        written = next;
        splitFile.update({ bytes: written });
        await incremental.read();
      }

      const actual = await incremental.read();
      expect(actual.duration).toBe(expected.duration);
      expect(actual.presentation).toEqual(expected.presentation);
      expect(actual.access).toEqual(expected.access);
      expect(actual.tables).toEqual(expected.tables);
      expect(actual.layout?.signature).toBe(expected.layout?.signature);

      // Call `indexRecording` directly (without `recordingFile`'s own verify wrapper) so an
      // unchanged re-read exercises `indexRecording`'s own on-disk truncation check.
      const direct = indexRecording(splitFile.path, splitFile.source);
      await direct.read();
      await truncate(splitFile.path, written - 1);
      await expect(direct.read()).rejects.toThrow("missing, replaced or truncated");
    } finally {
      await wholeFile.clean();
      await splitFile.clean();
    }
  });

  it("ignores truncated PMT headers instead of producing bogus layouts or caching short sections", () => {
    const bytes = fixture("h264-subtitles.mpegts");
    let patOffset = -1;
    let pmtOffset = -1;

    for (let offset = 0; offset + 188 <= bytes.length; offset += 188) {
      const pid = ((bytes[offset + 1]! & 31) << 8) | bytes[offset + 2]!;
      const start = (bytes[offset + 1]! & 64) !== 0;

      if (patOffset === -1 && pid === 0 && start) patOffset = offset;

      if (pmtOffset === -1 && pid === 0x1000 && start) pmtOffset = offset;
    }

    expect(patOffset).toBeGreaterThanOrEqual(0);
    expect(pmtOffset).toBeGreaterThanOrEqual(0);

    const inspector = createTableInspector();
    expect(inspector.pushPacket(bytes, patOffset)).toBeNull();

    // Pointer field leaves only 6 bytes (< 12-byte PMT fixed header).
    const shortHeader = Buffer.alloc(188, 0xff);
    shortHeader.set([0x47, 0x50, 0x00, 0x10, 177]);
    shortHeader.set([0x02, 0xb0, 0x0d, 0x00, 0x01, 0xc1], 4 + 1 + 177);
    expect(inspector.pushPacket(shortHeader)).toBeNull();

    // Section length < 9 (3 + length < 12) does not even cover PCR_PID / program_info_length.
    const shortLength = Buffer.alloc(188, 0xff);
    shortLength.set([
      0x47, 0x50, 0x00, 0x10, 0x00, 0x02, 0xb0, 0x04, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x00,
      0xf0, 0x00,
    ]);
    expect(inspector.pushPacket(shortLength)).toBeNull();

    // A valid PMT afterwards still parses cleanly.
    const valid = inspector.pushPacket(bytes, pmtOffset);
    expect(valid?.layout.video?.pid).toBe(0x100);
  });

  it("recognises a changed audio language when the recording scan reuses its buffer", () => {
    const data = Buffer.from(fixture("h264-subtitles.mpegts"));
    const inspector = createTableInspector();

    const read = () => {
      inspector.reset();

      for (let offset = 0; offset + 188 <= data.length; offset += 188) {
        const parsed = inspector.pushPacket(data, offset);

        if (parsed) return parsed.layout.audio[0]?.language;
      }

      throw new Error("Missing programme table");
    };

    expect(read()).toBe("eng");
    const language = data.indexOf("eng");
    expect(language).toBeGreaterThan(0);
    data.write("fra", language, "ascii");
    expect(read()).toBe("fra");
  });

  it("still records a changed PMT when a video PES starts between PAT and PMT", async () => {
    const bytes = Buffer.from(fixture("h264-subtitles.mpegts"));
    const pmts: number[] = [];

    for (let offset = 0; offset + 188 <= bytes.length; offset += 188) {
      const pid = ((bytes[offset + 1]! & 31) << 8) | bytes[offset + 2]!;
      const start = (bytes[offset + 1]! & 64) !== 0;

      if (pid === 0x1000 && start) pmts.push(offset);
    }

    expect(pmts.length).toBeGreaterThan(1);
    const secondPmt = pmts[1]!;
    let nextVideo = -1;

    for (let offset = secondPmt + 188; offset + 188 <= bytes.length; offset += 188) {
      const pid = ((bytes[offset + 1]! & 31) << 8) | bytes[offset + 2]!;
      const start = (bytes[offset + 1]! & 64) !== 0;

      if (pid === 0x100 && start) {
        nextVideo = offset;
        break;
      }
    }

    expect(nextVideo).toBeGreaterThan(secondPmt);

    // Change the first audio track's ISO-639 language descriptor ("eng" -> "fra") in the second
    // PMT so its signature changes on the same clock, then move it past the next video PES start
    // so `tables` resets before this PMT arrives.
    const pmtPacket = Buffer.from(bytes.subarray(secondPmt, secondPmt + 188));
    const engAt = pmtPacket.indexOf("eng");
    expect(engAt).toBeGreaterThan(0);
    pmtPacket.write("fra", engAt, "ascii");
    bytes.copy(bytes, secondPmt, secondPmt + 188, nextVideo + 188);
    pmtPacket.copy(bytes, nextVideo);

    const file = await growing(bytes);

    try {
      const extent = await indexRecording(file.path, recordingFile(file.path, file.source)).read();

      expect(extent.tables?.length).toBeGreaterThanOrEqual(2);
      expect(extent.tables?.[1]?.from).toBe(nextVideo);
      expect(extent.tables?.[1]?.layout.layout.audio[0]?.language).toBe("fra");
    } finally {
      await file.clean();
    }
  });
});

describe("pane playback", () => {
  const owner = { id: "default", revision: 1 };

  it("validates saved layouts as two to four source identities", () => {
    const channel = { subscriptionId: "source", id: "channel" };

    const layout = (count: number) => ({
      volume: 1,
      muted: false,
      multiviewLayouts: [
        { name: "Sports", channels: Array.from({ length: count }, () => channel) },
      ],
    });

    expect(Preferences().allows(layout(2))).toBe(true);
    expect(Preferences().allows(layout(4))).toBe(true);
    expect(Preferences().allows(layout(1))).toBe(false);
    expect(Preferences().allows(layout(5))).toBe(false);
    expect(
      Preferences().allows({
        volume: 1,
        muted: false,
        multiviewLayouts: [{ name: "Sports", channels: [{ id: "channel" }, channel] }],
      }),
    ).toBe(false);
  });

  it("isolates a failed pane and snapshots its owner and channel", async () => {
    const { service, provider, subscriptionId } = await connectedPlayback({ maxConnections: 2 });
    const mutableOwner = { ...owner };
    const channel = { subscriptionId, id: liveChannels(provider)[0]! };
    const request = await beginPane(service, "1", mutableOwner, channel);
    mutableOwner.revision++;
    expect(request.owner).toEqual(owner);
    const a = await service.openPane(request, channel, LINUX);
    channel.id = "another-channel";
    expect(a.channel.id).not.toBe(channel.id);
    const first = await firstBytes(a.url);
    const failedChannel = { subscriptionId, id: channelNamed(provider, "TEST | Offline") };
    const failedRequest = await beginPane(service, "2", owner, failedChannel);
    const b = await service.openPane(failedRequest, failedChannel, LINUX);
    expect((await firstBytes(b.url)).status).toBe(404);
    expect(await service.failure(b.sessionId)).toMatchObject({ kind: "unavailable" });
    expect(await service.failure(a.sessionId)).toBeNull();
    await service.closePane(failedRequest, failedChannel, b.sessionId);
    expect(await service.measurement(a.sessionId)).not.toBeNull();
    expect(provider.activeStreams()).toBe(1);
    first.stop();
  });

  it.each([0, 1, Number.NaN])(
    "refuses an account with %s explicit connections before opening",
    async (maxConnections) => {
      const { service, provider, subscriptionId, subscriptions } = await connectedPlayback({
        maxConnections,
      });

      if (Number.isNaN(maxConnections))
        expect((await subscriptions.list())[0]?.account.maxConnections).toBeNull();
      const channel = { subscriptionId, id: liveChannels(provider)[0]! };
      expect(await service.paneCapacity(channel)).toEqual({ eligible: false });
      const request = await beginPane(service, "1", owner, channel);
      await expect(service.openPane(request, channel, LINUX)).rejects.toMatchObject({
        _tag: "PaneRefused",
        reason: "ineligible",
      });
      expect(provider.streamRequests()).toBe(0);
    },
  );

  it("keeps four independent panes and exact close identity, then returns to single view", async () => {
    const { service, provider, subscriptionId } = await connectedPlayback({ maxConnections: 5 });
    const channel = { subscriptionId, id: liveChannels(provider)[0]! };
    const sessions = [];
    const readers = [];

    for (const pane of ["1", "2", "3", "4"] as const) {
      const request = await beginPane(service, pane, owner, channel);
      const session = await service.openPane(request, channel, LINUX);
      sessions.push({ request, session });
      readers.push(await firstBytes(session.url));
    }

    expect(provider.activeStreams()).toBe(4);
    const first = sessions[0]!;
    await service.closePane(
      first.request,
      { ...channel, subscriptionId: "another-source" },
      first.session.sessionId,
    );
    await service.closePane(
      first.request,
      { ...channel, id: "another-channel" },
      first.session.sessionId,
    );
    expect(await service.measurement(first.session.sessionId)).not.toBeNull();

    const replacement = await service.openPane(
      await beginPane(service, "1", owner, channel),
      channel,
      LINUX,
    );

    await service.closePane(first.request, channel, first.session.sessionId);
    expect(await service.measurement(replacement.sessionId)).not.toBeNull();

    for (const each of sessions.slice(1))
      expect(await service.measurement(each.session.sessionId)).not.toBeNull();
    const single = await service.open(channel, LINUX);
    expect(await service.measurement(replacement.sessionId)).toBeNull();

    for (const each of sessions)
      expect(await service.measurement(each.session.sessionId)).toBeNull();
    expect((await firstBytes(single.url)).bytes).toBeGreaterThan(0);
    readers.forEach((reader) => reader.stop());
  });

  it("counts recording and download leases without preempting either or closing another pane", async () => {
    const { service, provider, subscriptionId, coordination } = await connectedPlayback({
      maxConnections: 2,
    });

    const channel = { subscriptionId, id: liveChannels(provider)[0]! };
    const lease = await coordination.lend(subscriptionId);
    expect(lease).not.toBeNull();
    const a = await service.openPane(await beginPane(service, "1", owner, channel), channel, LINUX);
    await expect(
      service.openPane(await beginPane(service, "2", owner, channel), channel, LINUX),
    ).rejects.toMatchObject({ _tag: "PaneRefused", reason: "capacity" });
    expect(lease!.signal.aborted).toBe(false);
    expect(await service.measurement(a.sessionId)).not.toBeNull();
    lease!.release();
    const held = await coordination.hold(subscriptionId, Effect.succeed(2), false);
    expect(held.kind).toBe("held");
    await expect(
      service.openPane(await beginPane(service, "2", owner, channel), channel, LINUX),
    ).rejects.toMatchObject({ _tag: "PaneRefused", reason: "capacity" });
    expect(await coordination.uses(subscriptionId)).toEqual(["watch", "recording"]);

    if (held.kind === "held") held.held.release();
    const b = await service.openPane(await beginPane(service, "2", owner, channel), channel, LINUX);
    expect((await firstBytes(b.url)).bytes).toBeGreaterThan(0);
    expect(await service.measurement(a.sessionId)).not.toBeNull();
  });

  it("deduplicates actual captures shared with a recording and retains the other pane after close", async () => {
    const { service, provider, subscriptionId, coordination, subscriptions } =
      await connectedPlayback({ maxConnections: 2, rewind: true });

    const channel = { subscriptionId, id: liveChannels(provider)[0]! };
    const request = await beginPane(service, "1", owner, channel);
    const a = await service.openPane(request, channel, LINUX);
    const first = await firstBytes(a.url);
    const b = await service.openPane(await beginPane(service, "2", owner, channel), channel, LINUX);
    // It joins past the start that says what the stream holds, and looks for it in vain.
    const second = await quickClock().hurry(() => firstBytes(b.url));
    expect(provider.activeStreams()).toBe(1);
    expect(await coordination.uses(subscriptionId)).toEqual(["watch"]);
    expect(await service.paneCapacity(channel)).toEqual({ eligible: true, limit: 2, used: 1 });
    const source = await subscriptions.sourceOf(subscriptionId);
    const upstream = await source.provider.liveStream(channel.id);

    const key = captureKey({
      subscriptionId,
      revision: source.revision,
      channelId: channel.id,
      variantId: channel.id,
      format: upstream.format,
      url: upstream.url,
      headers: upstream.headers ?? {},
    });

    const recording = await coordination.hold(subscriptionId, Effect.succeed(2), false, key);
    expect(recording.kind).toBe("held");
    expect(await coordination.uses(subscriptionId)).toEqual(["recording"]);
    expect(await service.paneCapacity(channel)).toEqual({ eligible: true, limit: 2, used: 1 });

    if (recording.kind === "held") recording.held.release();
    await service.closePane(request, channel, a.sessionId);
    expect(await service.measurement(a.sessionId)).toBeNull();
    expect(await service.timeline(b.sessionId)).not.toBeNull();
    expect(provider.activeStreams()).toBe(1);
    first.stop();
    second.stop();
  });

  it("uses the admitted stream snapshot for capture sharing and delivery", async () => {
    const { service, provider, subscriptionId, subscriptions, coordination } =
      await connectedPlayback({ maxConnections: 2, rewind: true });

    const channels = liveChannels(provider);
    const channel = { subscriptionId, id: channels[0]! };
    const a = await service.openPane(await beginPane(service, "1", owner, channel), channel, LINUX);
    const first = await firstBytes(a.url);

    const b = await service.openPane(
      await beginPane(service, "2", owner, { subscriptionId, id: channels[1]! }),
      { subscriptionId, id: channels[1]! },
      LINUX,
    );

    const second = await firstBytes(b.url);

    try {
      expect(provider.activeStreams()).toBe(2);
      const source = await subscriptions.sourceOf(subscriptionId);
      const original = source.provider.liveStream.bind(source.provider);
      let resolved = false;
      vi.spyOn(source.provider, "liveStream").mockImplementation(async (...args) => {
        const stream = await original(...args);
        const rotated = resolved;
        resolved = true;

        return rotated
          ? { ...stream, headers: { ...stream.headers, "X-Rotated-Session": "new" } }
          : stream;
      });

      const c = await service.openPane(
        await beginPane(service, "3", owner, channel),
        channel,
        LINUX,
      );

      // It joins past the start that says what the stream holds, and looks for it in vain.
      const third = await quickClock().hurry(() => firstBytes(c.url));

      try {
        expect(third.status).toBe(200);
        expect(provider.activeStreams()).toBe(2);
        expect(await coordination.uses(subscriptionId)).toEqual(["watch", "watch"]);
      } finally {
        third.stop();
      }
    } finally {
      first.stop();
      second.stop();
    }
  });

  it("does not admit a recording share on a backup format after the primary format's failure window expires", async ({
    onTestFinished,
  }) => {
    const packet = fixture("h264-aac.mpegts");
    let primaryHits = 0;
    let primaryReady = false;
    const intervals = new Set<NodeJS.Timeout>();

    const server = createServer((request, response) => {
      const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");

      if (pathname === "/playlist.m3u") {
        response
          .writeHead(200, { "Content-Type": "audio/x-mpegurl" })
          .end(
            [
              "#EXTM3U",
              '#EXTINF:-1 tvg-id="mix" group-title="Test",Mixed HD',
              `${origin}/primary.m3u8`,
              '#EXTINF:-1 tvg-id="mix" group-title="Test",Mixed SD',
              `${origin}/backup.ts`,
              "",
            ].join("\n"),
          );

        return;
      }

      if (pathname === "/primary.m3u8") {
        primaryHits++;

        if (!primaryReady) {
          response.writeHead(404).end();

          return;
        }

        response
          .writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" })
          .end(
            [
              "#EXTM3U",
              "#EXT-X-VERSION:3",
              "#EXT-X-TARGETDURATION:3",
              "#EXT-X-MEDIA-SEQUENCE:0",
              "#EXTINF:3.000,",
              "segment.ts",
              "",
            ].join("\n"),
          );

        return;
      }

      if (pathname === "/backup.ts" || pathname === "/segment.ts") {
        response.writeHead(200, { "Content-Type": "video/mp2t" });
        response.write(packet);

        const timer = setInterval(() => {
          if (!response.destroyed) response.write(packet);
        }, 50);

        intervals.add(timer);
        response.on("close", () => {
          clearInterval(timer);
          intervals.delete(timer);
        });

        return;
      }

      response.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    onTestFinished(async () => {
      for (const timer of intervals) clearInterval(timer);
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });

    const runtime = runtimeFor(
      Playback.layer({ userAgent, ffmpeg: null }).pipe(
        Layer.provideMerge(PlaybackCoordination.layer),
        Layer.provideMerge(
          LiveCaptures.layer({ folder: await tempDir(), keepFree: 0 }).pipe(
            Layer.provide(PlaybackCoordination.layer),
          ),
        ),
        Layer.provideMerge(
          Subscriptions.layer({
            dataDir: await tempDir(),
            secrets: testSecrets,
            providerOptions: { userAgent },
          }),
        ),
      ),
    );

    const subscriptions = await promised(runtime, Subscriptions);
    const playback = await promised(runtime, Playback);
    const coordination = await promised(runtime, PlaybackCoordination);
    const captures = await promised(runtime, LiveCaptures);

    const { id: subscriptionId } = await subscriptions.add({
      server: `${origin}/playlist.m3u`,
      username: "",
      password: "",
    });

    const source = await subscriptions.sourceOf(subscriptionId);
    const { channels } = await source.provider.liveCatalogue();
    const [primary, backup] = channels;
    const channel = { subscriptionId, id: primary!.id };
    const variants = [primary!.id, backup!.id];

    const startNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(startNow);
    onTestFinished(() => nowSpy.mockRestore());

    // First open picks primary HLS (A); A fails with 404 and records failedAt(urlA) = startNow.
    const first = await playback.open(channel, LINUX, { variants });
    expect(first.format).toBe("hls");
    const firstAnswer = await fetch(first.url);
    expect(firstAnswer.status).toBe(404);
    await firstAnswer.body?.cancel();
    await playback.close(first.sessionId);
    expect(primaryHits).toBe(1);

    // Reopen falls back to MPEG-TS backup (B).
    const second = await playback.open(channel, LINUX, { variants });
    expect(second.format).toBe("mpegts");
    const secondRead = await firstBytes(second.url);
    expect(secondRead.status).toBe(200);

    // A recording holds the account's sole connection on B's capture while the player closes.
    const backupStream = await source.provider.liveStream(backup!.id);

    const keyB = captureKey({
      subscriptionId,
      revision: source.revision,
      channelId: channel.id,
      variantId: backup!.id,
      format: backupStream.format,
      url: backupStream.url,
      headers: backupStream.headers ?? {},
    });

    const recording = await coordination.hold(subscriptionId, Effect.succeed(1), false, keyB);
    expect(recording.kind).toBe("held");
    const recordAbort = new AbortController();

    const recordResponse = await captures.request(
      keyB,
      "recording",
      (signal) => source.provider.request(backupStream.url, { signal }, backupStream.url),
      recordAbort.signal,
    );

    await recordResponse.body!.getReader().read();
    secondRead.stop();
    await playback.close(second.sessionId);
    expect(captures.reading(keyB)).toBe(true);

    try {
      // Within two minutes of A failing, reopening still shares B's recording capture and
      // resolves each variant only once even if the playlist would change on a second read.
      nowSpy.mockReturnValue(startNow + 60_000);
      const originalLiveStream = source.provider.liveStream.bind(source.provider);
      const liveStreamCalls = new Map<string, number>();

      const liveStreamSpy = vi
        .spyOn(source.provider, "liveStream")
        .mockImplementation(async (id, signal) => {
          const count = (liveStreamCalls.get(id) ?? 0) + 1;
          liveStreamCalls.set(id, count);
          const stream = await originalLiveStream(id, signal);

          return count > 1 && id === primary!.id
            ? { ...stream, url: `${origin}/primary.m3u8?rotated=${count}` }
            : stream;
        });

      const shared = await playback.open(channel, LINUX, { variants });
      liveStreamSpy.mockRestore();
      expect(liveStreamCalls.get(primary!.id)).toBe(1);
      expect(liveStreamCalls.get(backup!.id)).toBe(1);
      expect(shared.format).toBe("mpegts");
      const sharedRead = await firstBytes(shared.url);
      expect(sharedRead.status).toBe(200);
      sharedRead.stop();
      await playback.close(shared.sessionId);
      expect(primaryHits).toBe(1);

      // More than two minutes pass after A failed, with no other live channel opened since.
      primaryReady = true;
      nowSpy.mockReturnValue(startNow + 2 * 60_000 + 1_000);

      // Reopening on Automatic must not admit as sharing B and then open A as a second connection.
      await expect(playback.open(channel, LINUX, { variants })).rejects.toMatchObject({
        error: { kind: "recording-holds" },
      });
      expect(primaryHits).toBe(1);
    } finally {
      recordAbort.abort();
      await captures.idle("recording");

      if (recording.kind === "held") recording.held.release();
    }
  });

  it("cancels only the exact pending pane request and channel before it opens", async () => {
    const { service, provider, subscriptionId, subscriptions } = await connectedPlayback({
      maxConnections: 2,
    });

    const channel = { subscriptionId, id: liveChannels(provider)[0]! };

    const other = await service.openPane(
      await beginPane(service, "2", owner, channel),
      channel,
      LINUX,
    );

    const request = await beginPane(service, "1", owner, channel);
    const source = await subscriptions.sourceOf(subscriptionId);
    const original = source.provider.liveStream.bind(source.provider);
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(source.provider, "liveStream").mockImplementationOnce(async (...args) => {
      arrived.resolve();
      await release.promise;

      return original(...args);
    });
    const opening = service.openPane(request, channel, LINUX);
    await arrived.promise;
    const closing = service.closePane(request, channel);
    release.resolve();
    await expect(opening).rejects.toMatchObject({ _tag: "PaneRefused", reason: "stale" });
    await closing;
    expect(await service.measurement(other.sessionId)).not.toBeNull();
    const reader = await firstBytes(other.url);

    try {
      expect(reader.status).toBe(200);
      expect(provider.activeStreams()).toBe(1);
    } finally {
      reader.stop();
    }
  });

  it.each(["source", "channel", "request", "pane", "owner", "session"] as const)(
    "ignores a pending close with a different %s",
    async (mismatch) => {
      const { service, provider, subscriptionId, subscriptions } = await connectedPlayback({
        maxConnections: 2,
      });

      const channel = { subscriptionId, id: liveChannels(provider)[0]! };
      const request = await beginPane(service, "1", owner, channel);
      const source = await subscriptions.sourceOf(subscriptionId);
      const original = source.provider.liveStream.bind(source.provider);
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      vi.spyOn(source.provider, "liveStream").mockImplementationOnce(async (...args) => {
        arrived.resolve();
        await release.promise;

        return original(...args);
      });
      const opening = service.openPane(request, channel, LINUX);
      await arrived.promise;

      const closing = service.closePane(
        mismatch === "request"
          ? { ...request }
          : mismatch === "pane"
            ? { ...request, paneId: "2" }
            : mismatch === "owner"
              ? { ...request, owner: { ...owner, revision: 2 } }
              : request,
        mismatch === "source"
          ? { ...channel, subscriptionId: "another-source" }
          : mismatch === "channel"
            ? { ...channel, id: "another-channel" }
            : channel,
        mismatch === "session" ? "another-session" : undefined,
      );

      release.resolve();
      const opened = await opening;
      await closing;
      const reader = await firstBytes(opened.url);

      try {
        expect(reader.status).toBe(200);
        expect(await service.measurement(opened.sessionId)).not.toBeNull();
        expect(provider.activeStreams()).toBe(1);
      } finally {
        reader.stop();
      }
    },
  );

  it("cancels an exact pane before open starts", async () => {
    const { service, provider, subscriptionId } = await connectedPlayback({ maxConnections: 2 });
    const channel = { subscriptionId, id: liveChannels(provider)[0]! };
    const cancelled = await beginPane(service, "1", owner, channel);
    await service.closePane(cancelled, channel);
    await expect(service.openPane(cancelled, channel, LINUX)).rejects.toMatchObject({
      _tag: "PaneRefused",
      reason: "stale",
    });
  });

  it("closes an exact pane after open resolves without a consumed session reply", async () => {
    const { service, provider, subscriptionId } = await connectedPlayback({ maxConnections: 2 });
    const channel = { subscriptionId, id: liveChannels(provider)[0]! };
    const request = await beginPane(service, "1", owner, channel);
    const opened = await service.openPane(request, channel, LINUX);
    await service.closePane(request, channel);
    expect(await service.measurement(opened.sessionId)).toBeNull();
    const replacementRequest = await beginPane(service, "1", owner, channel);
    const replacement = await service.openPane(replacementRequest, channel, LINUX);
    await service.closePane(request, channel);
    expect(await service.measurement(replacement.sessionId)).not.toBeNull();
  });

  it.each(["cancel", "supersede", "epoch", "replace"] as const)(
    "preserves the previous pane during a delayed account read on %s",
    async (action) => {
      const { runtime, service, provider, subscriptionId } = await connectedPlayback({
        maxConnections: 2,
      });

      const channel = { subscriptionId, id: liveChannels(provider)[0]! };

      const previous = await service.openPane(
        await beginPane(service, "1", owner, channel),
        channel,
        LINUX,
      );

      const reader = await firstBytes(previous.url);
      const accounts = await runtime.runPromise(Subscriptions);
      const original = accounts.list;
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      // Hold the account read at its service seam, then observe only playback and HTTP results.
      Object.defineProperty(accounts, "list", {
        configurable: true,
        value: Effect.gen(function* () {
          arrived.resolve();
          yield* Effect.promise(() => release.promise);

          return yield* original;
        }),
      });
      const request = await beginPane(service, "1", owner, channel);
      const opening = service.openPane(request, channel, LINUX);

      const outcome = (async () => {
        try {
          return await opening;
        } catch (error) {
          return error;
        }
      })();

      let closing = Promise.resolve();

      try {
        await arrived.promise;
        closing = action === "cancel" ? service.closePane(request, channel) : Promise.resolve();

        if (action === "supersede") await beginPane(service, "1", owner, channel);

        if (action === "epoch") await service.begin();
        release.resolve();

        if (action === "replace") {
          await opening;
          expect(await service.measurement(previous.sessionId)).toBeNull();
        } else {
          expect(await outcome).toMatchObject({ _tag: "PaneRefused", reason: "stale" });
          expect(await service.measurement(previous.sessionId)).not.toBeNull();
          const continued = await firstBytes(previous.url);

          try {
            expect(continued.status).toBe(200);
          } finally {
            continued.stop();
          }
        }

        await closing;
      } finally {
        release.resolve();
        await outcome;
        await closing;
        Object.defineProperty(accounts, "list", { configurable: true, value: original });
        reader.stop();
      }
    },
  );

  it("rejects stale pane requests independently, and cancels all pending requests on a global epoch", async () => {
    const { service, provider, subscriptionId, subscriptions } = await connectedPlayback({
      maxConnections: 3,
    });

    const channel = { subscriptionId, id: liveChannels(provider)[0]! };
    const first = await beginPane(service, "1", owner, channel);
    const second = await beginPane(service, "2", owner, channel);
    const b = await service.openPane(second, channel, LINUX);
    const source = await subscriptions.sourceOf(subscriptionId);
    const original = source.provider.liveStream.bind(source.provider);
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(source.provider, "liveStream").mockImplementationOnce(async (...args) => {
      arrived.resolve();
      await release.promise;

      return original(...args);
    });
    const opening = service.openPane(first, channel, LINUX);
    await arrived.promise;
    const latest = await beginPane(service, "1", owner, channel);
    release.resolve();
    await expect(opening).rejects.toMatchObject({ _tag: "PaneRefused", reason: "stale" });
    expect(await service.measurement(b.sessionId)).not.toBeNull();
    const a = await service.openPane(latest, channel, LINUX);
    await service.begin();
    await expect(service.openPane(latest, channel, LINUX)).rejects.toMatchObject({
      _tag: "PaneRefused",
      reason: "stale",
    });
    expect(await service.measurement(a.sessionId)).not.toBeNull();
  });

  it("refuses pooled single accounts, another profile visit and receiver mixing", async () => {
    const { service, provider, subscriptionId, subscriptions } = await connectedPlayback({
      maxConnections: 2,
    });

    const channel = { subscriptionId, id: liveChannels(provider)[0]! };
    const a = await service.openPane(await beginPane(service, "1", owner, channel), channel, LINUX);
    const single = await fakeProvider({ maxConnections: 1 });
    const other = await subscriptions.add(demoLogin(single));
    await expect(
      service.openPane(
        await beginPane(service, "2", owner, {
          subscriptionId: other.id,
          id: liveChannels(single)[0]!,
        }),
        { subscriptionId: other.id, id: liveChannels(single)[0]! },
        LINUX,
      ),
    ).rejects.toMatchObject({ _tag: "PaneRefused", reason: "ineligible" });
    // Slot 2 still holds this visit's request; an unused slot's request is refused at its open.
    await expect(beginPane(service, "2", { ...owner, revision: 2 }, channel)).rejects.toMatchObject(
      { _tag: "PaneRefused", reason: "profile" },
    );
    await expect(
      service.openPane(
        await beginPane(service, "3", { ...owner, revision: 2 }, channel),
        channel,
        LINUX,
      ),
    ).rejects.toMatchObject({ _tag: "PaneRefused", reason: "profile" });
    expect(await service.measurement(a.sessionId)).not.toBeNull();
    const receiver = await service.openReceiver(channel, { address: "127.0.0.1", decoders: LINUX });
    expect(await service.measurement(a.sessionId)).toBeNull();
    await expect(
      service.openPane(await beginPane(service, "1", owner, channel), channel, LINUX),
    ).rejects.toMatchObject({ _tag: "PaneRefused", reason: "mixed" });
    expect(await service.receiverRequests(receiver.sessionId)).not.toBeNull();
  });
});

describe("pane transitions and observations", () => {
  const owner = { id: "default", revision: 1 };
  it("retains the selected live session and buffer across single and multiview", async () => {
    const { service, provider, subscriptionId } = await connectedPlayback({
      maxConnections: 3,
      rewind: true,
    });

    const channel = { subscriptionId, id: liveChannels(provider)[0]! };
    const single = await service.open(channel, LINUX, { owner });
    const bytes = await firstBytes(single.url);
    const timeline = await service.timeline(single.sessionId);

    expect(timeline).not.toBeNull();
    const request = await beginPane(service, "1", owner, channel);
    expect(await service.adoptPane(request, single.sessionId)).toEqual(single);

    const other = await service.openPane(
      await beginPane(service, "2", owner, channel),
      channel,
      LINUX,
    );

    expect(await service.singlePane(request, single.sessionId)).toEqual(single);
    expect(await service.measurement(other.sessionId)).toBeNull();
    expect(await service.measurement(single.sessionId)).not.toBeNull();
    expect((await service.timeline(single.sessionId))?.start).toBe(timeline?.start);
    expect(provider.activeStreams()).toBe(1);
    bytes.stop();
  });

  it("rejects older renderer intent and epochs before replacing a pane request", async () => {
    const { service, provider, subscriptionId, coordination } = await connectedPlayback({
      maxConnections: 3,
    });

    const channel = { subscriptionId, id: liveChannels(provider)[0]! };

    const latest = await service.beginArrivedPane(
      await service.arrivePane("1", owner, FRAME, 2),
      channel,
    );

    const opened = await service.openPane(latest, channel, LINUX);
    const older = await service.arrivePane("1", owner, FRAME, 1);
    await expect(service.beginArrivedPane(older, channel)).rejects.toMatchObject({
      _tag: "PaneRefused",
      reason: "stale",
    });
    expect(await service.measurement(opened.sessionId)).not.toBeNull();
    const delayed = await service.arrivePane("1", owner, FRAME, 3);
    await coordination.begin();
    await expect(service.beginArrivedPane(delayed, channel)).rejects.toMatchObject({
      _tag: "PaneRefused",
      reason: "stale",
    });
  });

  it("returns the visible pane to single view after cancelling a replacement", async () => {
    const { service, provider, subscriptionId } = await connectedPlayback({ maxConnections: 3 });
    const channel = { subscriptionId, id: liveChannels(provider)[0]! };
    const selected = await beginPane(service, "1", owner, channel);
    const session = await service.openPane(selected, channel, LINUX);
    const replacement = await beginPane(service, "1", owner, channel);
    await service.closePane(replacement, channel);
    expect(await service.singlePane(selected, session.sessionId)).toEqual(session);
    expect(await service.measurement(session.sessionId)).not.toBeNull();
  });

  it("reports actual download and recording use without reserving capacity", async () => {
    const { service, provider, subscriptionId, coordination } = await connectedPlayback({
      maxConnections: 2,
    });

    const channel = { subscriptionId, id: liveChannels(provider)[0]! };
    expect(await service.paneCapacity(channel)).toEqual({ eligible: true, limit: 2, used: 0 });
    const lease = await coordination.lend(subscriptionId);
    expect(await service.paneCapacity(channel)).toEqual({ eligible: true, limit: 2, used: 1 });
    lease!.release();
    const held = await coordination.hold(subscriptionId, Effect.succeed(2), false);
    expect(await service.paneCapacity(channel)).toEqual({ eligible: true, limit: 2, used: 1 });

    if (held.kind === "held") held.held.release();
    expect(await service.paneCapacity(channel)).toEqual({ eligible: true, limit: 2, used: 0 });
    expect(provider.streamRequests()).toBe(0);
  });
});

/** A mid-GOP join with an SPS arriving after 900 KB of non-header video payload. */
function lateSequenceHeader(header = true) {
  const source = fixture("h264-interlaced.mpegts");
  const prefix: Buffer[] = [];
  let video: Buffer | undefined;

  for (let at = 0; at < source.length; at += 188) {
    const packet = source.subarray(at, at + 188);
    const pid = ((packet[1]! & 31) << 8) | packet[2]!;

    if (pid === 256) {
      video = packet;
      break;
    }

    prefix.push(packet);
  }

  if (!video) throw new Error("Fixture has no video PES");
  const filler = Buffer.from(video);
  const offset = 4 + (((filler[3]! >> 4) & 3) === 3 ? 1 + filler[4]! : 0);
  // Keep the first PES header, but no sequence header or accidental start codes.
  const first = Buffer.from(filler);
  first.fill(0x55, offset + 9 + first[offset + 8]!);
  filler[1] = filler[1]! & ~64;
  filler.fill(0x55, offset);

  const audio: Buffer[] = [];

  for (let at = 0; at < source.length; at += 188) {
    const packet = source.subarray(at, at + 188);

    if ((((packet[1]! & 31) << 8) | packet[2]!) === 257) audio.push(packet);
  }

  return Buffer.concat([
    ...prefix,
    ...audio,
    first,
    ...Array.from({ length: 5100 }, () => filler),
    ...(header ? [source] : []),
  ]);
}

it("inspects a mid-GOP join in bounded time and finds a late sequence header", () => {
  for (const header of [false, true]) {
    const input = lateSequenceHeader(header);
    const inspector = createInspector();
    const began = performance.now();
    let found;

    for (let at = 0; at < input.length; at += 1316)
      found = inspector.push(input.subarray(at, at + 1316)) ?? found;
    expect(found?.layout.video?.codec).toBe(header ? "h264-interlaced" : "h264");
    expect(performance.now() - began).toBeLessThan(1000);
  }
});

it.each([0, 1, 2])(
  "keeps a truncated sequence header unresolved with %i delimiter zeros before the packet boundary",
  (zeros) => {
    const source = fixture("h264-aac.mpegts");
    const prefix: Buffer[] = [];
    let video: Buffer | undefined;

    for (let at = 0; at < source.length; at += 188) {
      const packet = source.subarray(at, at + 188);

      if ((((packet[1]! & 31) << 8) | packet[2]!) === 256) {
        video = packet;
        break;
      }

      prefix.push(packet);
    }

    if (!video) throw new Error("Fixture has no video PES");
    const first = Buffer.from(video);
    const offset = 4 + (((first[3]! >> 4) & 3) === 3 ? 1 + first[4]! : 0);
    first.fill(0x55, offset + 9 + first[offset + 8]!);
    // This SPS stops immediately before frame_mbs_only_flag.
    first.set(
      [0, 0, 1, 0x67, 0x42, 0, 0x0a, 0xfb, ...Array.from({ length: zeros }, () => 0)],
      180 - zeros,
    );
    const next = Buffer.from(first);
    next[1] = next[1]! & ~64;
    next.fill(0x55, offset);
    next.set([...Array.from({ length: 2 - zeros }, () => 0), 1, 0x68, 0xc0], offset);
    const inspector = createInspector();
    const truncated = inspector.push(Buffer.concat([...prefix, first, next, next]));

    expect(truncated?.layout.video?.codec).toBe("h264");
    expect(truncated?.open).toContainEqual(["h264", "h264-interlaced"]);
    expect(inspector.push(source)).toMatchObject({
      layout: { video: { codec: "h264" } },
      open: [],
    });
  },
);

it("keeps the H.264 layout without claiming its unresolved field treatment", async () => {
  const input = lateSequenceHeader(false);

  const start = await inspectStart(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(input);
        controller.close();
      },
    }).getReader(),
    new Set(["h264", "aac"]),
  );

  expect(start.layout?.video?.codec).toBe("h264");
  expect(start.diagnostic.diagnostic_reason).toBe("inspection_undetermined");
});

it("accepts converted HLS whose first segment has no H.264 sequence header", async () => {
  const input = lateSequenceHeader(false);

  const reader = await openHlsTsInput(
    "https://fixture.test/list.m3u8",
    async (address) =>
      new Response(
        address.endsWith("m3u8")
          ? "#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\nsegment.ts\n#EXT-X-ENDLIST\n"
          : input,
      ),
    new AbortController().signal,
    false,
    null,
  );

  try {
    expect(reader.firstLayout.video?.codec).toBe("h264");
    expect(reader.prefix.length).toBeGreaterThan(0);
  } finally {
    await reader.close();
  }
});

it("still refuses converted HLS with an unresolved HEVC sequence header", async () => {
  const input = Buffer.from(lateSequenceHeader(false));
  // Name the stripped picture as HEVC in the PMT, leaving its sequence header absent.
  const entry = input.indexOf(Buffer.from([0x1b, 0xe1, 0, 0xf0, 0]));
  expect(entry).toBeGreaterThanOrEqual(0);
  input[entry] = 0x24;

  await expect(
    openHlsTsInput(
      "https://fixture.test/list.m3u8",
      async (address) =>
        new Response(
          address.endsWith("m3u8")
            ? "#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\nsegment.ts\n#EXT-X-ENDLIST\n"
            : input,
        ),
      new AbortController().signal,
      false,
      null,
    ),
  ).rejects.toMatchObject({
    failure: {
      kind: "unsupported",
      diagnostic: { diagnostic_reason: "inspection_undetermined" },
    },
  });
});

describe("MPEG-TS video timestamp shift for earlier sound", () => {
  const readPts = (packet: Uint8Array): number => {
    const afc = (packet[3]! >> 4) & 0x03;
    const pStart = afc === 3 ? 5 + packet[4]! : 4;

    return (
      ((packet[pStart + 9]! >> 1) & 0x07) * 2 ** 30 +
      (packet[pStart + 10]! << 22) +
      ((packet[pStart + 11]! >> 1) << 15) +
      (packet[pStart + 12]! << 7) +
      (packet[pStart + 13]! >> 1)
    );
  };

  const pesPacket = (pid: number, streamId: number, pts: number): Uint8Array => {
    const packet = new Uint8Array(188).fill(0xff);
    packet[0] = 0x47;
    packet[1] = 0x40 | ((pid >> 8) & 0x1f);
    packet[2] = pid & 0xff;
    packet[3] = 0x10;
    const high = Math.floor(pts / 2 ** 30) & 0x07;
    const low = pts % 2 ** 30;
    packet.set(
      [
        0,
        0,
        1,
        streamId,
        0,
        0,
        0x80,
        0x80,
        5,
        0x21 | (high << 1),
        (low >>> 22) & 0xff,
        ((low >>> 14) & 0xfe) | 1,
        (low >>> 7) & 0xff,
        ((low << 1) & 0xfe) | 1,
      ],
      4,
    );

    return packet;
  };

  it("passes raw AAC through for radio detection when earlier sound is saved", () => {
    // The player tries MPEG-TS first. It needs the original bytes to recognize a different format.
    const silence = Buffer.from("fff14c8001bffc211004608c1c", "hex");
    const radio = Buffer.alloc(188 * silence.length, silence);
    const shifted = createTimestampShift(1000).push(radio);
    expect(Buffer.from(shifted).equals(radio)).toBe(true);
  });

  it("shifts video and subtitle/caption private data across wraparound while leaving audio untouched", () => {
    const nearWrap = 2 ** 33 - 45_000; // 0.5 s before 33-bit PTS wrap
    const video = pesPacket(0x100, 0xe0, nearWrap);
    const audio = pesPacket(0x101, 0xc0, nearWrap);
    const captions = pesPacket(0x1ff0, 0xbd, nearWrap);
    const subtitle = pesPacket(0x200, 0xbd, nearWrap);
    const input = new Uint8Array(188 * 4);
    input.set(video, 0);
    input.set(audio, 188);
    input.set(captions, 376);
    input.set(subtitle, 564);

    // Split mid-packet to verify carry handling, and verify input is never mutated.
    const snapshot = new Uint8Array(input);
    const shift = createTimestampShift(1000, { video: [0x100], privateData: [0x200] });
    const a = shift.push(input.subarray(0, 250));
    const b = shift.push(input.subarray(250));
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);

    expect(input).toEqual(snapshot);
    expect(readPts(out.subarray(0, 188))).toBe(45_000); // wrapped +90_000 across 2^33
    expect(readPts(out.subarray(188, 376))).toBe(nearWrap); // audio untouched
    expect(readPts(out.subarray(376, 564))).toBe(45_000); // CAPTION_PID shifted
    expect(readPts(out.subarray(564, 752))).toBe(45_000); // subtitle PID shifted
  });

  it("allowlists only subtitle/teletext/CC08 descriptors on stream_type 0x06 and respects pinned programPid", () => {
    const tablePacket = (pid: number, section: number[]): Uint8Array => {
      const packet = new Uint8Array(188).fill(0xff);
      packet[0] = 0x47;
      packet[1] = 0x40 | ((pid >> 8) & 0x1f);
      packet[2] = pid & 0xff;
      packet[3] = 0x10;
      packet[4] = 0; // pointer field
      packet.set(section, 5);

      return packet;
    };

    const pmtSection = (entries: { type: number; pid: number; desc: number[] }[]): number[] => {
      const body: number[] = [];

      for (const entry of entries) {
        body.push(
          entry.type,
          0xe0 | ((entry.pid >> 8) & 0x1f),
          entry.pid & 0xff,
          0xf0 | ((entry.desc.length >> 8) & 0x0f),
          entry.desc.length & 0xff,
          ...entry.desc,
        );
      }

      const sectionLen = 9 + body.length + 4;

      return [
        0x02,
        0xb0 | ((sectionLen >> 8) & 0x0f),
        sectionLen & 0xff,
        0x00,
        0x01,
        0xc1,
        0x00,
        0x00,
        0xe1,
        0x00,
        0xf0,
        0x00,
        ...body,
        0,
        0,
        0,
        0,
      ];
    };

    // Multi-program PAT listing program 1 -> PMT 0x1000, program 2 -> PMT 0x1002.
    const patLen = 5 + 8 + 4;

    const pat = tablePacket(0, [
      0x00,
      0xb0 | ((patLen >> 8) & 0x0f),
      patLen & 0xff,
      0x00,
      0x01,
      0xc1,
      0x00,
      0x00,
      0x00,
      0x01,
      0xf0,
      0x00, // prog 1 -> 0x1000
      0x00,
      0x02,
      0xf0,
      0x02, // prog 2 -> 0x1002
      0,
      0,
      0,
      0,
    ]);

    // Unselected program 1 PMT (0x1000) carries a different video PID 0x111.
    const otherPmt = tablePacket(0x1000, pmtSection([{ type: 0x1b, pid: 0x111, desc: [] }]));

    // Selected program 2 PMT (0x1002): video 0x200, DVB sub 0x201 (0x59), teletext 0x202 (0x56),
    // CC08 0x203, unknown 0x06 private audio DTSH 0x204, AC-4 ext 0x7f 0x205, SCTE-35 0x206.
    const selectedPmt = tablePacket(
      0x1002,
      pmtSection([
        { type: 0x1b, pid: 0x200, desc: [] },
        { type: 0x06, pid: 0x201, desc: [0x59, 0x02, 0x00, 0x00] },
        { type: 0x06, pid: 0x202, desc: [0x56, 0x02, 0x00, 0x00] },
        { type: 0x06, pid: 0x203, desc: [0x05, 0x04, 0x43, 0x43, 0x30, 0x38] }, // CC08
        { type: 0x06, pid: 0x204, desc: [0x05, 0x04, 0x44, 0x54, 0x53, 0x48] }, // DTSH audio
        { type: 0x06, pid: 0x205, desc: [0x7f, 0x02, 0x15, 0x00] }, // AC-4 audio
        { type: 0x06, pid: 0x206, desc: [] }, // unknown private data
      ]),
    );

    const basePts = 180_000;

    const packets = [
      pat,
      otherPmt,
      selectedPmt,
      pesPacket(0x111, 0xe0, basePts),
      pesPacket(0x200, 0xe0, basePts),
      pesPacket(0x201, 0xbd, basePts),
      pesPacket(0x202, 0xbd, basePts),
      pesPacket(0x203, 0xbd, basePts),
      pesPacket(0x204, 0xbd, basePts),
      pesPacket(0x205, 0xbd, basePts),
      pesPacket(0x206, 0xbd, basePts),
    ];

    const input = Buffer.concat(packets);
    const out = createTimestampShift(1000, { programPid: 0x1002 }).push(input);
    const ptsAt = (index: number) => readPts(out.subarray(index * 188, (index + 1) * 188));

    expect(ptsAt(3)).toBe(basePts); // unselected program video untouched
    expect(ptsAt(4)).toBe(basePts + 90_000); // selected video shifted
    expect(ptsAt(5)).toBe(basePts + 90_000); // DVB subtitle shifted
    expect(ptsAt(6)).toBe(basePts + 90_000); // teletext shifted
    expect(ptsAt(7)).toBe(basePts + 90_000); // CC08 shifted
    expect(ptsAt(8)).toBe(basePts); // DTSH private audio untouched
    expect(ptsAt(9)).toBe(basePts); // AC-4 private audio untouched
    expect(ptsAt(10)).toBe(basePts); // unknown private data untouched
  });

  it.runIf(hasFfmpeg)(
    "shifts direct and converted live MPEG-TS video PTS by +1 s when ?advance=1000 is requested",
    async () => {
      const { playback, provider } = await connectedPlayback({ ffmpeg: true });

      const firstPts = (tsBytes: Buffer) => {
        const probe = spawnSync(
          FFPROBE,
          [
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,start_pts,start_time",
            "-of",
            "json",
            "-f",
            "mpegts",
            "pipe:0",
          ],
          { input: tsBytes },
        );

        const parsed = JSON.parse(probe.stdout.toString()) as {
          streams: { codec_type: string; start_time?: string }[];
        };

        const video = parsed.streams.find((s) => s.codec_type === "video");
        const audio = parsed.streams.find((s) => s.codec_type === "audio");

        return {
          video: Number(video?.start_time),
          audio: Number(audio?.start_time),
        };
      };

      try {
        // Direct MPEG-TS (H.264 + AAC) and Converted MPEG-TS (H.264 + MP2 -> AAC).
        for (const name of ["TEST | H.264 + AAC", "TEST | H.264 + MP2"]) {
          const session = await playback.open(channelNamed(provider, name), LINUX);
          const base = await fetch(session.url);
          expect(base.status).toBe(200);
          const basePts = firstPts(Buffer.from(await base.arrayBuffer()));

          const shifted = await fetch(`${session.url}?advance=1000`);
          expect(shifted.status).toBe(200);
          const shiftedPts = firstPts(Buffer.from(await shifted.arrayBuffer()));

          const baseDelta = basePts.video - basePts.audio;
          const shiftedDelta = shiftedPts.video - shiftedPts.audio;
          expect(shiftedDelta - baseDelta).toBeGreaterThan(0.9);
          expect(shiftedDelta - baseDelta).toBeLessThan(1.1);
        }
      } finally {
        await playback.dispose();
      }
    },
    20_000,
  );
});

/** Reads each `moof` fragment's video and audio `tfdt` decode times in seconds (ignoring `elst`). */
function mp4FragmentDecodeTimes(bytes: Uint8Array): { vide?: number; soun?: number }[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const fourCC = (at: number) =>
    String.fromCharCode(
      view.getUint8(at),
      view.getUint8(at + 1),
      view.getUint8(at + 2),
      view.getUint8(at + 3),
    );

  function* boxes(start: number, end: number) {
    let at = start;

    while (at + 8 <= end) {
      let size = view.getUint32(at);
      let header = 8;

      if (size === 1) {
        if (at + 16 > end) return;
        size = Number(view.getBigUint64(at + 8));
        header = 16;
      }

      if (size < header || at + size > end) return;
      yield { type: fourCC(at + 4), start: at + header, end: at + size };
      at += size;
    }
  }

  const child = (parent: { start: number; end: number }, name: string) => {
    for (const box of boxes(parent.start, parent.end)) if (box.type === name) return box;

    return undefined;
  };

  const tracks = new Map<number, { handler: string; timescale: number }>();
  const fragments: { vide?: number; soun?: number }[] = [];

  for (const box of boxes(0, bytes.byteLength)) {
    if (box.type === "moov") {
      for (const trak of boxes(box.start, box.end)) {
        if (trak.type !== "trak") continue;
        const tkhd = child(trak, "tkhd");
        const mdia = child(trak, "mdia");
        const mdhd = mdia && child(mdia, "mdhd");
        const hdlr = mdia && child(mdia, "hdlr");

        if (!tkhd || !mdhd || !hdlr) continue;
        const id = view.getUint32(tkhd.start + (view.getUint8(tkhd.start) === 1 ? 20 : 12));
        const timescale = view.getUint32(mdhd.start + (view.getUint8(mdhd.start) === 1 ? 20 : 12));
        const handler = fourCC(hdlr.start + 8);

        if (handler === "vide" || handler === "soun") tracks.set(id, { handler, timescale });
      }
    } else if (box.type === "moof") {
      const entry: { vide?: number; soun?: number } = {};

      for (const traf of boxes(box.start, box.end)) {
        if (traf.type !== "traf") continue;
        const tfhd = child(traf, "tfhd");
        const tfdt = child(traf, "tfdt");

        if (!tfhd || !tfdt) continue;
        const track = tracks.get(view.getUint32(tfhd.start + 4));

        if (!track) continue;
        const version = view.getUint8(tfdt.start);

        const ticks =
          version === 1
            ? Number(view.getBigUint64(tfdt.start + 4))
            : view.getUint32(tfdt.start + 4);

        if (track.handler === "vide") entry.vide = ticks / track.timescale;
        else if (track.handler === "soun") entry.soun = ticks / track.timescale;
      }

      fragments.push(entry);
    }
  }

  return fragments;
}
