// What the recorder says of its file as it writes it, and playing a recording from that.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { chmod, readFile, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import type { Writable } from "node:stream";
import type { Recording } from "@mrstreamer/contracts/recordings";
import { subtitleDecoder, type SubtitleCodec } from "@mrstreamer/core/subtitles/decoder";
import { readFeedLine } from "@mrstreamer/core/subtitles/feed";
import type { SubtitleChange } from "@mrstreamer/core/subtitles/screen";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  indexRecording,
  type RecordingExtent,
  type RecordingFile,
  type RecordingIndex,
} from "../src/main/playback/file-source.ts";
import { fixture } from "./fake-provider.ts";
import { tempDir } from "./support.ts";
import {
  hasTools,
  TRACKS,
  app,
  connected,
  until,
  fileOf,
  leftBehind,
  GUIDED,
  TRACKS_FIXTURE,
} from "./recordings-app.ts";

// Each export as it is, so a test can have one recording's index fail.
vi.mock("../src/main/playback/file-source.ts", { spy: true });

vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
}));

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
}));

/** ffprobe's CSV lines for `entries` of `input`, read on standard input. */
function mediaProbe(input: Buffer, entries: readonly string[]): string[] {
  const result = spawnSync(
    "ffprobe",
    ["-v", "error", ...entries, "-of", "csv=p=0", "-i", "pipe:0"],
    { input, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );

  expect(result.status).toBe(0);

  // Frame entries end with an empty field.
  return result.stdout
    .split("\n")
    .map((line) => line.trim().replace(/,$/, ""))
    .filter(Boolean);
}

/** The byte of the PAT before the picture at `pts` (1/90000 s) on PID 0x100, with no other picture between. */
function tableBefore(input: Uint8Array, pts: number): number {
  let pat = -1;

  for (let offset = 0; offset + 188 <= input.length; offset += 188) {
    const pid = ((input[offset + 1]! & 31) << 8) | input[offset + 2]!;
    const start = (input[offset + 1]! & 64) !== 0;

    if (pid === 0 && start) pat = offset;

    if (pid !== 0x100 || !start) continue;
    const pes = offset + ((input[offset + 3]! >> 4) & 2 ? 5 + input[offset + 4]! : 4);

    const time =
      (input[pes + 9]! & 14) * 2 ** 29 +
      input[pes + 10]! * 2 ** 22 +
      (input[pes + 11]! & 254) * 2 ** 14 +
      input[pes + 12]! * 128 +
      (input[pes + 13]! >> 1);

    if (time === pts) return pat;
    pat = -1;
  }

  throw new Error(`No table before PTS ${pts}`);
}

/**
 * A recording that carries on in `remuxed` from the picture at `pts`: `recorded` up to the table
 * before that picture, then `remuxed` from its own table there. One multiplex carries on its
 * continuity counters across a new table.
 */
function splicedAt(recorded: Buffer, remuxed: Buffer, pts: number) {
  const before = recorded.subarray(0, tableBefore(recorded, pts));
  const after = Buffer.from(remuxed.subarray(tableBefore(remuxed, pts)));
  const counters = new Map<number, number>();

  for (const [input, carry] of [
    [before, false],
    [after, true],
  ] as const) {
    for (let offset = 0; offset + 188 <= input.length; offset += 188) {
      const pid = ((input[offset + 1]! & 31) << 8) | input[offset + 2]!;

      if (!((input[offset + 3]! >> 4) & 1)) continue;
      const last = counters.get(pid);
      const next = carry && last !== undefined ? (last + 1) & 15 : input[offset + 3]! & 15;

      if (carry) input[offset + 3] = (input[offset + 3]! & 0xf0) | next;
      counters.set(pid, next);
    }
  }

  return { before, after };
}

/**
 * A copy session's feed of subtitle track `track` from 0, as the player reads it: its status, and
 * each packet it sends with what the player's decoder for its codec makes of it.
 */
async function subtitleFeed(url: string, track: number) {
  const leaving = new AbortController();

  const response = await fetch(`${url}?only=subtitles&start=0&subtitle=${track}`, {
    signal: leaving.signal,
  });

  const codec = response.headers.get("x-codec");
  const decoder = codec ? subtitleDecoder(codec as SubtitleCodec, null) : null;

  const sent: {
    readonly at: number;
    readonly data: Buffer;
    readonly change: SubtitleChange | null;
  }[] = [];

  const reading = (async () => {
    const text = new TextDecoder();
    let pending = "";

    for await (const chunk of response.body ?? []) {
      pending += text.decode(chunk, { stream: true });
      const parts = pending.split("\n");
      pending = parts.pop() ?? "";

      for (const part of parts) {
        const line = readFeedLine(part);

        if (!line || !("data" in line)) continue;
        const data = Buffer.from(line.data, "base64");
        sent.push({ at: line.at, data, change: decoder?.push(data, line.at) ?? null });
      }
    }
  })().catch(() => {});

  return {
    status: response.status,
    sent,
    close: async () => {
      leaving.abort();
      await reading;
    },
  };
}

/**
 * A recording of the tracks channel that has captured `before` so far, and its copy session,
 * opened while it records. `more` has the provider carry on with more bytes and waits until the
 * recording holds them; `end` closes the session and stops the recording.
 */
async function growingCopy(before: Buffer, ffprobe?: string) {
  const output = Promise.withResolvers<Writable>();

  const started = await connected(
    {
      streams: (_source, out) => {
        out.write(before);
        output.resolve(out);
      },
    },
    ffprobe,
  );

  const { recordings, playback } = started;
  const recording = await recordings.start(started.channel(TRACKS), Date.now() + 60_000, {});

  if (recording.kind !== "started") throw new Error("Recording did not start");
  const id = recording.recording.id;
  const source = (await recordings.copy(id))!.recording!;
  let total = before.length;

  const captured = () =>
    until(
      () => source.read(AbortSignal.timeout(5000)),
      (current) => current.bytes === total,
      5000,
    );

  await captured();
  const file = await fileOf(started.dataDir, recording.recording);

  const copy = await playback.openCopy(
    {
      id,
      kind: "recording",
      path: file.path,
      container: "ts",
      title: { kind: "movie", id },
      progress: null,
      recording: source,
    },
    ["h264", "aac"],
  );

  return {
    ...started,
    id,
    source,
    path: file.path,
    copy,
    more: async (bytes: Buffer) => {
      total += bytes.length;
      (await output.promise).write(bytes);
      await captured();

      return (await readFile(file.path)).subarray(0, total);
    },
    end: async () => {
      await playback.closeCopy(id);
      await recordings.stop(id);
    },
  };
}

/** The MD5 of each packet's data ffmpeg writes from `input` with `options`, in order. */
function packets(input: Buffer, options: readonly string[]): string[] {
  const result = spawnSync(
    "ffmpeg",
    ["-v", "error", "-i", "pipe:0", ...options, "-f", "framemd5", "-"],
    { input, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );

  expect(result.status).toBe(0);

  return (
    result.stdout
      .split("\n")
      .filter((line) => /^\d/.test(line))
      // stream, dts, pts, duration, size, then the data's hash; side data may follow.
      .map((line) => line.split(",")[5]!.trim())
  );
}

describe.runIf(hasTools)("recorder-owned file checkpoint", () => {
  it("refuses recording media time when every captured PAT carries a transport error", async () => {
    const bytes = Buffer.from(fixture(TRACKS_FIXTURE));
    let damaged = 0;

    // Damage table transport headers only; retain the recorded picture, sound and clocks.
    for (let offset = 0; offset + 188 <= bytes.length; offset += 188) {
      if (bytes[offset] !== 0x47) throw new Error("Fixture is not packet aligned");
      const pid = ((bytes[offset + 1]! & 31) << 8) | bytes[offset + 2]!;

      if (pid !== 0) continue;
      bytes[offset + 1] = bytes[offset + 1]! | 0x80;
      damaged++;
    }

    if (!damaged) throw new Error("Fixture has no PAT packets to damage");

    const { recordings, channel, provider } = await connected({
      streams: (_source, out) => {
        out.write(bytes);
      },
    });

    const started = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (started.kind !== "started") throw new Error("Recording did not start");
    const id = started.recording.id;

    try {
      await expect(recordings.copy(id)).rejects.toBeTruthy();
      expect(provider.streamRequests()).toBe(1);
    } finally {
      await recordings.stop(id);
    }
  });

  it("follows committed appends, pause and final settlement without another provider read", async () => {
    const output = Promise.withResolvers<Writable>();
    const bytes = fixture(TRACKS_FIXTURE);
    const split = Math.floor(bytes.length / 188 / 2) * 188;

    const { recordings, provider, channel, playback, dataDir } = await connected({
      streams: (_source, out) => {
        out.write(bytes.subarray(0, split));
        output.resolve(out);
      },
    });

    const started = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});
    expect(started.kind).toBe("started");

    if (started.kind !== "started") return;
    const id = started.recording.id;
    // It can start with only part of what the provider sent first.
    await until(recordings.list, ([row]) => row?.bytes === split);
    // Its program is read, so its copy plays while it records.
    expect(await recordings.copy(id)).toMatchObject({ id, kind: "recording" });
    const source = (await recordings.copy(id))!.recording!;
    const first = await source.read();
    expect(first).toMatchObject({
      bytes: split,
      final: false,
      status: { kind: "recording" },
      seekable: [],
      gaps: [],
    });
    expect(first.layout?.layout.audio).toHaveLength(2);
    expect(first.duration).toBeGreaterThan(0);
    const file = await fileOf(dataDir, started.recording);

    const activeSession = await playback.openCopy(
      {
        id,
        kind: "recording",
        path: file.path,
        container: "ts",
        title: { kind: "movie", id },
        progress: null,
        recording: source,
      },
      ["h264", "aac"],
    );

    expect(activeSession.audio).toHaveLength(2);
    const appended = source.wait(first.revision, AbortSignal.timeout(5000));
    (await output.promise).write(bytes.subarray(split));
    // One HTTP write can produce several committed file checkpoints.
    let next = await appended;

    while (next.bytes < bytes.length)
      next = await source.wait(next.revision, AbortSignal.timeout(5000));

    expect(next.bytes).toBe(bytes.length);
    expect(next.duration).toBeGreaterThan(first.duration!);
    expect((await playback.copyState(activeSession.sessionId))?.recording?.duration).toBe(
      next.duration,
    );
    await playback.closeCopy(id);
    expect((await source.read()).final).toBe(false);
    expect(provider.streamRequests()).toBe(1);
    const paused = source.wait(next.revision, AbortSignal.timeout(5000));
    await recordings.suspend();
    expect(await paused).toMatchObject({ final: false, status: { kind: "paused" } });
    const atPause = await source.read();
    const abort = new AbortController();
    const cancelled = source.wait(atPause.revision, abort.signal);
    abort.abort();
    await expect(cancelled).rejects.toBeTruthy();
    await recordings.stop(id);
    const final = await source.read();
    expect(final).toMatchObject({ final: true, status: { kind: "stopped" }, bytes: bytes.length });
    const row = (await recordings.list()).find((row) => row.id === id);
    expect(row).toBeDefined();
    expect(final.gaps).toEqual(row?.gaps ?? []);

    const session = await playback.openCopy(
      {
        id,
        kind: "recording",
        path: file.path,
        container: "ts",
        title: { kind: "movie", id },
        progress: null,
        recording: source,
      },
      ["h264", "aac"],
    );

    const state = await playback.copyState(session.sessionId);
    expect(state?.audio).toHaveLength(2);
    expect(final.duration).toBeNull();
    expect(state?.recording).toMatchObject({ final: true, duration: null, seekable: [] });
    expect(state?.recording).not.toHaveProperty("layout");
    await playback.closeCopy(id);
    expect((await source.read()).final).toBe(true);
    expect(provider.streamRequests()).toBe(1);
  });

  it("refuses stale session track indexes after an actual captured layout change", async () => {
    const { id, copy, source, more, playback, recordings, provider } = await growingCopy(
      fixture(TRACKS_FIXTURE),
    );

    expect(copy.audio).toHaveLength(2);
    await more(fixture("h264-aac.mpegts"));
    const next = await source.read();
    expect(next.layout?.layout.audio).toHaveLength(1);
    expect(next.duration).toBeNull();
    await expect(playback.copyState(copy.sessionId)).rejects.toMatchObject({
      error: { kind: "unexpected", detail: "Recording track layout changed." },
    });
    await playback.closeCopy(id);
    expect((await source.read()).final).toBe(false);
    expect(provider.streamRequests()).toBe(1);
    await recordings.stop(id);
  });

  it("refuses a nonzero recording seek without verified session media coverage", async () => {
    const bytes = Buffer.from(fixture(TRACKS_FIXTURE));
    let tables = 0;
    let damaged = 0;

    // The first table opens the copy on its tracks. Every later PAT carries a transport error,
    // so the recorded program cannot be verified as one continuous stream after it.
    for (let offset = 0; offset + 188 <= bytes.length; offset += 188) {
      if (bytes[offset] !== 0x47) throw new Error("Fixture is not packet aligned");
      const pid = ((bytes[offset + 1]! & 31) << 8) | bytes[offset + 2]!;

      if (pid !== 0 || tables++ === 0) continue;
      bytes[offset + 1] = bytes[offset + 1]! | 0x80;
      damaged++;
    }

    if (!damaged) throw new Error("Fixture has only one PAT packet");

    // Opened only once every recorded byte has been read, so no shorter clean prefix answers.
    const { id, copy, source, playback, recordings, provider } = await growingCopy(bytes);
    const response = await fetch(copy.url + "?start=1", { signal: AbortSignal.timeout(1500) });

    try {
      expect(response.status).toBe(416);
    } finally {
      await response.body?.cancel();
    }

    expect((await source.read()).final).toBe(false);
    await playback.closeCopy(id);
    expect(provider.streamRequests()).toBe(1);
    await recordings.stop(id);
  });

  it("plays an active recording from the keyframe before a nonzero position, on the file's own clock", async () => {
    const bytes = fixture(TRACKS_FIXTURE);
    const { id, copy, source, path, recordings, provider, end } = await growingCopy(bytes);
    const extent = await source.read();
    expect(extent).toMatchObject({ bytes: bytes.length, final: false });
    // What the recorder wrote, read back from its file while it still records.
    const recorded = (await readFile(path)).subarray(0, extent.bytes);
    expect(recorded.length).toBe(extent.bytes);

    // A digest of the first picture ffmpeg decodes from `input`, or of the first at or after
    // `pts` (1/90000 s) on the input's own clock: decoding, not packet flags, names a picture.
    const picture = (input: Buffer, pts?: number) => {
      const result = spawnSync(
        "ffmpeg",
        [
          ...["-v", "error", "-copyts", "-i", "pipe:0", "-map", "0:v:0"],
          ...(pts === undefined ? [] : ["-vf", `select=gte(pts\\,${pts})`]),
          ...["-frames:v", "1", "-f", "framemd5", "-"],
        ],
        { input, encoding: "utf8" },
      );

      expect(result.status).toBe(0);

      return /^0,.*,\s*([0-9a-f]{32})$/m.exec(result.stdout)?.[1];
    };

    // Measured on this fixture with trace_headers: PTS 216000 (2.4 s) carries SPS, PPS and an
    // IDR slice. The file's first picture, at 1.4 s, is the IDR before it, which a run that
    // ignored the position would start with.
    const keyframe = picture(recorded, 216_000);
    expect(keyframe).toMatch(/^[0-9a-f]{32}$/);
    expect(keyframe).not.toBe(picture(recorded));
    const origin = Number(mediaProbe(recorded, ["-show_entries", "format=start_time"])[0]);

    // 1.1 s on the recording's clock is 2.48 s on the file's, between its keyframes at 2.4 and
    // 3.4 s: the picture starts at the one before it, as a title's does.
    const response = await fetch(copy.url + "?start=1.1", { signal: AbortSignal.timeout(4000) });

    try {
      expect(response.status).toBe(200);
      expect((await source.read()).final).toBe(false);
      expect(Number(response.headers.get("x-start")) + origin).toBeCloseTo(2.4, 3);
      // The run follows the file while it records, and ends with it.
      await recordings.stop(id);
      expect(picture(Buffer.from(await response.arrayBuffer()))).toBe(keyframe);
    } finally {
      await response.body?.cancel().catch(() => {});
      await end();
    }

    expect(provider.streamRequests()).toBe(1);
  });

  it("reports an active recording's seek range from its first decodable picture to its last", async () => {
    const bytes = fixture(TRACKS_FIXTURE);
    const { copy, path, playback, end } = await growingCopy(bytes);
    const recorded = (await readFile(path)).subarray(0, bytes.length);
    const probe = (entries: readonly string[]) => mediaProbe(recorded, entries);
    const origin = Number(probe(["-show_entries", "format=start_time"])[0]);

    // ffprobe decodes the first picture a fresh decoder shows; packets name the last.
    const first = Number(probe(["-select_streams", "v:0", "-show_entries", "frame=pts_time"])[0]);

    const last = Math.max(
      ...probe(["-select_streams", "v:0", "-show_entries", "packet=pts_time"]).map(Number),
    );

    try {
      const seekable = (await playback.copyState(copy.sessionId))?.recording?.seekable;
      expect(seekable).toHaveLength(1);
      expect(seekable?.[0]?.from).toBeCloseTo(first - origin, 6);
      expect(seekable?.[0]?.to).toBeCloseTo(last - origin, 6);

      // Every sound track has that range, and none of it holds with a subtitle chosen.
      expect((await playback.copyState(copy.sessionId))?.recording).toMatchObject({
        audioSeekable: [],
        subtitleSeek: false,
      });

      const subtitled = await fetch(
        `${copy.url}?start=1.1&subtitle=${copy.subtitles[0]?.id ?? -1}`,
        { signal: AbortSignal.timeout(4000) },
      );

      try {
        expect(copy.subtitles.length).toBeGreaterThan(0);
        expect(subtitled.status).toBe(416);
      } finally {
        await subtitled.body?.cancel().catch(() => {});
      }
    } finally {
      await end();
    }
  });

  it("plays the chosen sound track of an active recording from a nonzero position, by its own packets", async () => {
    const bytes = fixture(TRACKS_FIXTURE);
    const { id, copy, path, recordings, end } = await growingCopy(bytes);
    const recorded = (await readFile(path)).subarray(0, bytes.length);
    expect(copy.audio).toHaveLength(2);
    const [other, chosen] = copy.audio.map((track) => track.id);

    // Which transport stream each listed track is, as ffprobe names it in the recorded bytes.
    const pids = new Map(
      mediaProbe(recorded, ["-show_entries", "stream=index,id"]).map((line) => {
        const [index, pid] = line.split(",");

        return [Number(index), pid] as const;
      }),
    );

    // The compressed sound packets of one transport stream, as a run copies them into MP4.
    const run = (pid: string | undefined) =>
      packets(recorded, ["-map", `0:i:${pid}`, "-c", "copy", "-bsf:a", "aac_adtstoasc"]).join();

    const response = await fetch(`${copy.url}?start=1.1&audio=${chosen}`, {
      signal: AbortSignal.timeout(4000),
    });

    try {
      expect(response.status).toBe(200);
      await recordings.stop(id);

      const returned = packets(Buffer.from(await response.arrayBuffer()), [
        "-map",
        "0:a:0",
        "-c",
        "copy",
      ]);

      // Tracks can share packets, as both open with the same silent frames: the whole returned
      // run tells them apart.
      expect(returned.length).toBeGreaterThan(0);
      expect(run(pids.get(chosen!))).toContain(returned.join());
      expect(run(pids.get(other!))).not.toContain(returned.join());
    } finally {
      await response.body?.cancel().catch(() => {});
      await end();
    }
  });

  it("refreshes an active recording's tracks when its program table changes on the same clock, by each track's own PID", async () => {
    const recorded = fixture(TRACKS_FIXTURE);

    // The same programme as a provider could carry it on after a new table: Dutch sound moves
    // ahead of English, English moves to another PID, and the subtitles go. ffmpeg keeps the
    // recorded clock and repeats its tables before each picture.
    const remux = spawnSync(
      "ffmpeg",
      [
        ...["-v", "error", "-copyts", "-i", "pipe:0", "-map", "0:0", "-map", "0:2", "-map", "0:1"],
        ...["-c", "copy", "-streamid", "0:0x100", "-streamid", "1:0x102", "-streamid", "2:0x105"],
        ...["-mpegts_copyts", "1", "-mpegts_flags", "+pat_pmt_at_frames", "-f", "mpegts", "-"],
      ],
      { input: recorded, maxBuffer: 16 * 1024 * 1024 },
    );

    expect(remux.status).toBe(0);

    // Measured with trace_headers: PTS 306000 (3.4 s) is an IDR with SPS and PPS in both.
    const { before, after } = splicedAt(recorded, remux.stdout, 306_000);
    const bytes = Buffer.concat([before, after]);
    const { id, copy, more, end, playback, recordings, provider } = await growingCopy(before);
    expect(copy.audio.map((track) => track.language)).toEqual(["en", "nl"]);
    const [english, dutch] = copy.audio.map((track) => track.id);
    expect(copy.subtitles.map((track) => track.format)).toEqual([
      "picture",
      "teletext",
      "captions",
    ]);
    const subtitle = copy.subtitles.find((track) => track.format === "picture")?.id;

    try {
      const written = await more(after);
      expect(written.equals(bytes)).toBe(true);

      const probe = (entries: string) =>
        mediaProbe(written, ["-select_streams", "v:0", "-show_entries", entries]).map(Number);

      const first = probe("frame=pts_time")[0]!;
      // Each packet's time, then the file's own start.
      const times = probe("packet=pts_time:format=start_time");
      const origin = times.pop()!;
      const last = Math.max(...times);

      const state = await playback.copyState(copy.sessionId);
      // Dutch is the same track on its PID; the English on a new PID is a new one.
      expect(state?.audio.map((track) => track.language)).toEqual(["nl", "en"]);
      const [kept, added] = state?.audio.map((track) => track.id) ?? [];
      expect(kept).toBe(dutch);
      expect(added).not.toBe(english);
      // The DVB and teletext tracks went with the old table; captions go with the picture.
      expect(state?.subtitles).toEqual(
        copy.subtitles.filter((track) => track.format === "captions"),
      );
      expect(state?.recording).toMatchObject({ final: false, subtitleSeek: false });
      // Dutch plays from the first picture on; the new English from the new table's.
      expect(state?.recording?.seekable).toHaveLength(1);
      expect(state?.recording?.seekable[0]?.from).toBeCloseTo(3.4 - origin, 6);
      expect(state?.recording?.seekable[0]?.to).toBeCloseTo(last - origin, 6);
      expect(state?.recording?.audioSeekable.map((track) => track.id)).toEqual([dutch]);
      const range = state?.recording?.audioSeekable[0]?.seekable;
      expect(range).toHaveLength(1);
      expect(range?.[0]?.from).toBeCloseTo(first - origin, 6);
      expect(range?.[0]?.to).toBeCloseTo(last - origin, 6);

      // Tracks the program no longer has are refused, not played from another PID, and so is
      // a position past what was captured.
      for (const query of [
        `audio=${english}`,
        `start=1.1&audio=${english}`,
        `audio=${dutch}&subtitle=${subtitle}`,
        // Past the last picture read, nothing is captured yet.
        `start=${(last - origin + 0.5).toFixed(3)}&audio=${dutch}`,
      ]) {
        const refused = await fetch(`${copy.url}?${query}`, { signal: AbortSignal.timeout(4000) });
        await refused.body?.cancel().catch(() => {});
        expect([query, refused.status]).toEqual([query, 416]);
      }

      // The compressed sound packets of one transport stream, as a run copies them into MP4.
      const [dutchSound, englishSound] = ["0x102", "0x105"].map((pid) =>
        packets(written, ["-map", `0:i:${pid}`, "-c", "copy", "-bsf:a", "aac_adtstoasc"]).join(),
      );

      const sound = async (response: Response) =>
        packets(Buffer.from(await response.arrayBuffer()), ["-map", "0:a:0", "-c", "copy"]).join();

      // ffmpeg reads 1.5 s of a recording run's input before its first output (title.ts), more
      // than follows the new table: the runs read the ended recording, as an open session can.
      await recordings.stop(id);
      expect((await playback.copyState(copy.sessionId))?.audio).toEqual(state?.audio);

      // 2.2 s is 3.58 s on the file's clock, after the new table: there ffmpeg's second sound
      // track is the English, while Dutch is the session's second.
      const late = await fetch(`${copy.url}?start=2.2&audio=${dutch}`, {
        signal: AbortSignal.timeout(4000),
      });

      try {
        expect(late.status).toBe(200);
        expect(Number(late.headers.get("x-start")) + origin).toBeCloseTo(3.4, 3);
        const returned = await sound(late);
        expect(returned.length).toBeGreaterThan(0);
        expect(dutchSound).toContain(returned);
        expect(englishSound).not.toContain(returned);
      } finally {
        await late.body?.cancel().catch(() => {});
      }

      // From the beginning, the new English starts where the recording first had it.
      const fresh = await fetch(`${copy.url}?audio=${added}`, {
        signal: AbortSignal.timeout(4000),
      });

      try {
        expect(fresh.status).toBe(200);
        expect(Number(fresh.headers.get("x-start")) + origin).toBeCloseTo(3.4, 3);
        const returned = await sound(fresh);
        expect(returned.length).toBeGreaterThan(0);
        expect(englishSound).toContain(returned);
        expect(dutchSound).not.toContain(returned);
      } finally {
        await fresh.body?.cancel().catch(() => {});
      }
    } finally {
      await end();
    }

    expect(provider.streamRequests()).toBe(1);
  });

  it("lists a subtitle a verified new table adds by its whole identity, and plays it from where the recording first had it", async () => {
    const recorded = fixture(TRACKS_FIXTURE);
    const folder = await tempDir();
    const input = join(folder, "recorded.ts");
    await writeFile(input, recorded);

    // After the new table, the DVB subtitles keep their PID but are English now, and their page
    // shows at 4.6 s; teletext goes. Sound is rearranged as in the test above.
    const remux = spawnSync(
      "ffmpeg",
      [
        ...["-v", "error", "-copyts", "-i", input, "-itsoffset", "2.7", "-copyts", "-i", input],
        ...["-map", "0:0", "-map", "0:2", "-map", "0:1", "-map", "1:3", "-c", "copy"],
        ...["-streamid", "0:0x100", "-streamid", "1:0x102", "-streamid", "2:0x105"],
        ...["-streamid", "3:0x103", "-metadata:s:3", "language=eng"],
        ...["-mpegts_copyts", "1", "-mpegts_flags", "+pat_pmt_at_frames", "-f", "mpegts", "-"],
      ],
      { maxBuffer: 16 * 1024 * 1024 },
    );

    expect(remux.status).toBe(0);
    const { before, after } = splicedAt(recorded, remux.stdout, 306_000);
    const { copy, playback, more, end, provider, recordings, id } = await growingCopy(before);
    const [, dutch] = copy.audio.map((track) => track.id);

    expect(copy.subtitles.map((track) => [track.format, track.language])).toEqual([
      ["picture", "nl"],
      ["teletext", "nl"],
      ["captions", null],
    ]);
    const [old, teletext] = copy.subtitles.map((track) => track.id);

    try {
      const written = await more(after);
      const origin = Number(mediaProbe(written, ["-show_entries", "format=start_time"])[0]);
      const state = await playback.copyState(copy.sessionId);

      // The Dutch subtitles' PID now carries English ones: a new track, not the old id.
      expect(state?.subtitles.map((track) => [track.format, track.language])).toEqual([
        ["captions", null],
        ["picture", "en"],
      ]);
      const english = state?.subtitles[1]?.id ?? -1;
      expect(copy.subtitles.map((track) => track.id)).not.toContain(english);
      expect(state?.recording).toMatchObject({ subtitleSeek: false });

      // What the program no longer has is refused, its feed as well as its runs.
      for (const gone of [old, teletext]) {
        const run = await fetch(`${copy.url}?audio=${dutch}&subtitle=${gone}`, {
          signal: AbortSignal.timeout(4000),
        });

        await run.body?.cancel().catch(() => {});
        const feed = await subtitleFeed(copy.url, gone ?? -1);
        await feed.close();
        expect([gone, run.status, feed.status]).toEqual([gone, 416, 410]);
      }

      // ffmpeg reads 1.5 s of a recording run's input before its first output (title.ts).
      await recordings.stop(id);
      const feed = await subtitleFeed(copy.url, english);

      // From the beginning, the English subtitles start where the recording first had them.
      const run = await fetch(`${copy.url}?audio=${dutch}&subtitle=${english}`, {
        signal: AbortSignal.timeout(4000),
      });

      try {
        expect([run.status, feed.status]).toEqual([200, 200]);
        expect(Number(run.headers.get("x-start")) + origin).toBeCloseTo(3.4, 3);
        await run.arrayBuffer();
        await until(
          async () => feed.sent.length,
          (count) => count > 0,
          4000,
        );

        // The page that shows at 4.6 s on PID 0x103, decoded as the player decodes it.
        const [page] = feed.sent;
        expect(page?.at).toBeCloseTo(4.6 - origin, 3);
        const screen = page?.change?.screen;
        expect(screen?.kind === "picture" ? screen.pictures.length : 0).toBeGreaterThan(0);

        // The feed sends the DVB PES payload: data identifier 0x20 0x00, the segments ffmpeg's
        // packet holds, then the end marker 0xff.
        expect(page?.data.subarray(0, 2).toString("hex")).toBe("2000");
        expect(page?.data.at(-1)).toBe(0xff);

        expect(packets(written, ["-map", "0:i:0x103", "-c", "copy"])).toContain(
          createHash("md5")
            .update(page?.data.subarray(2, -1) ?? Buffer.alloc(0))
            .digest("hex"),
        );
      } finally {
        await run.body?.cancel().catch(() => {});
        await feed.close();
      }
    } finally {
      await end();
    }

    expect(provider.streamRequests()).toBe(1);
  });

  it("does not list a subtitle a new table adds when that table took over before its first access point", async () => {
    const recorded = fixture(TRACKS_FIXTURE);
    const folder = await tempDir();
    const input = join(folder, "recorded.ts");
    await writeFile(input, recorded);

    // As above, but the new table takes over one picture before the keyframe at 3.4 s: a run
    // can't start where the English subtitles begin, and would miss what they had before.
    const remux = spawnSync(
      "ffmpeg",
      [
        ...["-v", "error", "-copyts", "-i", input, "-itsoffset", "2.7", "-copyts", "-i", input],
        ...["-map", "0:0", "-map", "0:2", "-map", "0:1", "-map", "1:3", "-c", "copy"],
        ...["-streamid", "0:0x100", "-streamid", "1:0x102", "-streamid", "2:0x105"],
        ...["-streamid", "3:0x103", "-metadata:s:3", "language=eng"],
        ...["-mpegts_copyts", "1", "-mpegts_flags", "+pat_pmt_at_frames", "-f", "mpegts", "-"],
      ],
      { maxBuffer: 16 * 1024 * 1024 },
    );

    expect(remux.status).toBe(0);
    const { before, after } = splicedAt(recorded, remux.stdout, 302_400);
    const { copy, playback, more, end } = await growingCopy(before);

    try {
      await more(after);
      const state = await playback.copyState(copy.sessionId);
      // The new English sound plays from the keyframe; the subtitles have no such start.
      expect(state?.audio.map((track) => track.language)).toEqual(["nl", "en"]);
      expect(state?.subtitles).toEqual(
        copy.subtitles.filter((track) => track.format === "captions"),
      );
    } finally {
      await end();
    }
  });

  it("refuses a new table's tracks while its one probe fails, and describes them when asked again", async () => {
    const recorded = fixture(TRACKS_FIXTURE);
    const folder = await tempDir();

    // ffprobe, except that its first read of a table inside the file fails. It notes each such
    // read.
    const ffprobe = join(folder, "ffprobe");
    await writeFile(
      ffprobe,
      [
        "#!/bin/sh",
        'case " $* " in *" -skip_initial_bytes "*)',
        `  echo >> "${folder}/inside"`,
        `  [ -e "${folder}/failed" ] || { : > "${folder}/failed"; exit 1; } ;;`,
        "esac",
        'exec ffprobe "$@"',
        "",
      ].join("\n"),
    );
    await chmod(ffprobe, 0o755);

    const inside = async () =>
      (await readFile(join(folder, "inside"), "utf8").catch(() => "")).length;

    // English sound moves to a new PID after the table at 3.4 s.
    const remux = spawnSync(
      "ffmpeg",
      [
        ...["-v", "error", "-copyts", "-i", "pipe:0", "-map", "0:0", "-map", "0:2", "-map", "0:1"],
        ...["-c", "copy", "-streamid", "0:0x100", "-streamid", "1:0x102", "-streamid", "2:0x105"],
        ...["-mpegts_copyts", "1", "-mpegts_flags", "+pat_pmt_at_frames", "-f", "mpegts", "-"],
      ],
      { input: recorded, maxBuffer: 16 * 1024 * 1024 },
    );

    expect(remux.status).toBe(0);
    const { before, after } = splicedAt(recorded, remux.stdout, 306_000);
    const { copy, playback, more, end } = await growingCopy(before, ffprobe);

    try {
      await more(after);

      // Its tracks can't be listed yet, so the session says nothing it would have to take back.
      await expect(playback.copyState(copy.sessionId)).rejects.toMatchObject({
        error: { kind: "stream", failure: { diagnostic: { diagnostic_stage: "probe" } } },
      });
      expect(await inside()).toBe(1);

      const state = await playback.copyState(copy.sessionId);
      expect(state?.audio.map((track) => track.language)).toEqual(["nl", "en"]);
      expect(await inside()).toBe(2);

      // Once described, the table is not read again.
      expect(await playback.copyState(copy.sessionId)).toEqual(state);
      expect(await inside()).toBe(2);
    } finally {
      await end();
    }
  });

  it("follows a recording that grows during a run from a nonzero position, and ends with it", async () => {
    const bytes = fixture(TRACKS_FIXTURE);
    // ffmpeg reads 1.5 s of a recording run's input before its first output (title.ts), so the
    // run starts on most of the recording and its last second comes after.
    const split = Math.floor((bytes.length * 0.8) / 188) * 188;

    const { id, copy, source, path, more, end, recordings, provider } = await growingCopy(
      bytes.subarray(0, split),
    );

    const response = await fetch(copy.url + "?start=1.1", { signal: AbortSignal.timeout(4000) });

    try {
      expect(response.status).toBe(200);
      expect((await source.read()).bytes).toBe(split);
      await more(bytes.subarray(split));
      expect((await source.read()).bytes).toBe(bytes.length);
      await recordings.stop(id);
      const returned = Buffer.from(await response.arrayBuffer());

      const times = (input: Buffer) =>
        mediaProbe(input, ["-select_streams", "v:0", "-show_entries", "packet=pts_time"]).map(
          Number,
        );

      // The run's last picture is the recording's last, written after the run began.
      expect(Math.max(...times(returned))).toBeCloseTo(
        Math.max(...times((await readFile(path)).subarray(0, bytes.length))),
        6,
      );
    } finally {
      await response.body?.cancel().catch(() => {});
      await end();
    }

    expect(provider.streamRequests()).toBe(1);
  });

  it("admits an active recording's copy once its program is read, and plays it from a nonzero position", async () => {
    const bytes = fixture(TRACKS_FIXTURE);

    const { recordings, channel, playback, provider } = await connected({
      streams: (_source, out) => {
        out.write(bytes);
      },
    });

    const started = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (started.kind !== "started") throw new Error("Recording did not start");
    const id = started.recording.id;
    const source = (await recordings.copy(id))!.recording!;
    const signal = AbortSignal.timeout(5000);

    await until(
      () => source.read(signal),
      (current) => current.bytes === bytes.length,
      5000,
    );

    const copy = await recordings.copy(id);
    expect(copy).toMatchObject({ id, kind: "recording" });
    const session = await playback.openCopy(copy!, ["h264", "aac"]);

    try {
      expect((await playback.copyState(session.sessionId))?.recording).toMatchObject({
        final: false,
        seekable: [{}],
      });

      const response = await fetch(session.url + "?start=1.1", {
        signal: AbortSignal.timeout(4000),
      });

      try {
        expect(response.status).toBe(200);
      } finally {
        await response.body?.cancel().catch(() => {});
      }
    } finally {
      await playback.closeCopy(id);
      await recordings.stop(id);
    }

    expect(provider.streamRequests()).toBe(1);
  });

  it("keeps an open session's seeks after its recording stops, from the same keyframe", async () => {
    const bytes = fixture(TRACKS_FIXTURE);
    const { id, copy, path, playback, recordings, provider } = await growingCopy(bytes);
    const recorded = (await readFile(path)).subarray(0, bytes.length);
    const origin = Number(mediaProbe(recorded, ["-show_entries", "format=start_time"])[0]);

    // Decoded pictures: the recording's at PTS 216000 (2.4 s), its IDR before 2.478667 s.
    const picture = (input: Buffer, options: readonly string[] = []) =>
      packets(input, ["-copyts", "-map", "0:v:0", ...options, "-frames:v", "1"])[0];

    const keyframe = picture(recorded, ["-vf", "select=gte(pts\\,216000)"]);

    try {
      await recordings.stop(id);
      expect((await playback.copyState(copy.sessionId))?.recording).toMatchObject({
        final: true,
        seekable: [{}],
      });

      const response = await fetch(copy.url + "?start=1.1", { signal: AbortSignal.timeout(4000) });

      try {
        expect(response.status).toBe(200);
        expect(Number(response.headers.get("x-start")) + origin).toBeCloseTo(2.4, 3);
        expect(picture(Buffer.from(await response.arrayBuffer()))).toBe(keyframe);
      } finally {
        await response.body?.cancel().catch(() => {});
      }
    } finally {
      await playback.closeCopy(id);
    }

    expect(provider.streamRequests()).toBe(1);
  });

  it("settles an open recorder session to the last sample end, without changing tracks or capture ownership", async () => {
    const { id, copy, playback, recordings, provider } = await growingCopy(fixture(TRACKS_FIXTURE));

    expect(copy.duration).toBeLessThan(4.021333);
    await recordings.stop(id);

    const states = await Promise.all(
      Array.from({ length: 3 }, () => playback.copyState(copy.sessionId)),
    );

    for (const state of states) {
      // The fixture's last audio sample ends after the last video PTS.
      expect(state?.duration).toBeCloseTo(4.021333, 6);
      expect(state?.recording).toMatchObject({ final: true, duration: state?.duration });
      expect(state?.audio).toEqual(copy.audio);
      expect(state?.subtitles).toEqual(copy.subtitles);
    }

    await playback.closeCopy(id);
    expect(await playback.copyState(copy.sessionId)).toBeNull();
    expect(provider.streamRequests()).toBe(1);
  });

  it("retains the recording incarnation and revision when reopened after an append", async () => {
    const bytes = fixture(TRACKS_FIXTURE);
    const split = Math.floor((bytes.length * 0.8) / 188) * 188;
    const { id, source, path, more, end, recordings } = await growingCopy(bytes.subarray(0, split));

    try {
      await more(bytes.subarray(split));
      const before = await source.read();
      const reopened = (await recordings.copy(id))!.recording!;
      expect(await reopened.read()).toEqual(before);
      const found = await stat(path, { bigint: true });
      expect(before.device).toBe(found.dev.toString());
      expect(before.inode).toBe(found.ino.toString());
    } finally {
      await end();
    }
  });

  it("keeps a broken capture nonfinal until its partial end and refuses discontinuous media duration", async () => {
    const outputs: Writable[] = [];
    const resumes = Array.from({ length: 2 }, () => Promise.withResolvers<Writable>());

    const { recordings, channel, provider } = await connected({
      streams: (_source, out) => {
        outputs.push(out);

        // Hold reconnects until the checkpoint reader has observed the pause.
        if (outputs.length === 1) out.write(fixture(TRACKS_FIXTURE));
        else resumes[outputs.length - 2]!.resolve(out);
      },
    });

    const started = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (started.kind !== "started") throw new Error("Recording did not start");
    const source = (await recordings.copy(started.recording.id))!.recording!;
    let extent = await source.read();
    expect(extent.duration).toBeGreaterThan(0);

    for (let attempt = 0; attempt < 3; attempt++) {
      outputs[attempt]!.end();

      // A busy reader can observe the checkpoint after the reconnect request arrives.
      if (attempt < 2) await resumes[attempt]!.promise;
      extent = await source.wait(extent.revision, AbortSignal.timeout(5000));

      while (extent.status.kind === "recording")
        extent = await source.wait(extent.revision, AbortSignal.timeout(5000));
      expect(extent.status.kind).toBe(attempt === 2 ? "partial" : "paused");
      expect(extent.final).toBe(attempt === 2);

      if (attempt < 2) {
        const resuming = source.wait(extent.revision, AbortSignal.timeout(5000));
        await recordings.check();
        const output = await resumes[attempt]!.promise;
        output.write(fixture(TRACKS_FIXTURE));
        extent = await resuming;

        while (extent.status.kind === "paused")
          extent = await source.wait(extent.revision, AbortSignal.timeout(5000));
        expect(extent.status.kind).toBe("recording");
        expect(extent.duration).toBeNull();
        expect(extent.seekable).toEqual([]);
      }
    }

    expect(extent.status).toEqual({ kind: "partial", cut: "stream" });
    const retained = (await recordings.list()).find((row) => row.id === started.recording.id);
    expect(extent.gaps.length).toBeGreaterThan(0);
    expect(extent.gaps).toEqual(retained?.gaps);
    expect(provider.streamRequests()).toBe(3);
  }, 60_000);

  it.each(["missing", "replaced", "truncated"] as const)(
    "refuses a %s recorder-owned file incarnation",
    async (damage) => {
      const { recordings, channel, dataDir } = await connected();
      const started = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

      if (started.kind !== "started") throw new Error("Recording did not start");
      const source = (await recordings.copy(started.recording.id))!.recording!;
      await recordings.stop(started.recording.id);
      const before = await source.read();
      const file = await fileOf(dataDir, started.recording);

      if (damage === "missing") await rm(file.path);

      if (damage === "replaced") {
        await rename(file.path, file.path + ".old");
        await writeFile(file.path, fixture(TRACKS_FIXTURE));
      }

      if (damage === "truncated") await truncate(file.path, before.bytes - 1);
      await expect(source.read()).rejects.toBeTruthy();
    },
  );
});

// They write and read real files, which a slow disk can hold up.
describe.runIf(hasTools)("a running recording's index", { timeout: 20_000 }, () => {
  const bytes = fixture(TRACKS_FIXTURE);
  const half = Math.floor(bytes.length / 188 / 2) * 188;

  /**
   * How much is read of recordings' files, by handles of their own, and how many stay open. Each
   * write to one takes `most` bytes at most, as a disk may.
   */
  function recordingReads(most = Infinity) {
    const opening = fs.open;

    const reads = {
      bytes: 0,
      open: 0,
      /** What each read waits for first, or fails with. */
      before: async () => {},
    };

    const opens = vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
      const file = await opening(path, flags, mode);

      if (!String(path).endsWith(".ts")) return file;

      if (flags !== "r") {
        const write = file.write.bind(file);

        return Object.assign(file, {
          write: (chunk: Uint8Array, offset: number, length: number, position: number) =>
            write(chunk, offset, Math.min(length, most), position),
        });
      }

      reads.open++;
      const read = file.read.bind(file);
      const close = file.close.bind(file);

      return Object.assign(file, {
        read: async (...args: Parameters<typeof read>) => {
          await reads.before();
          const done = await read(...args);
          reads.bytes += done.bytesRead;

          return done;
        },
        close: async () => {
          await close();
          reads.open--;
        },
      });
    });

    onTestFinished(() => opens.mockRestore());

    return reads;
  }

  /**
   * A recording that captured the first of `parts`, and what is read of its file: each request its
   * provider gets answers with the next part. Its disk takes `most` bytes at a time.
   */
  async function capturing(parts: readonly Buffer[], most?: number) {
    let asked = 0;
    const outputs: Writable[] = [];
    const reads = recordingReads(most);

    const started = await connected({
      streams: (_source, out) => {
        outputs.push(out);
        out.write(parts[asked++] ?? bytes);
      },
    });

    const answer = await started.recordings.start(started.channel(TRACKS), Date.now() + 60_000, {});

    if (answer.kind !== "started") throw new Error("Recording did not start");
    const { id } = answer.recording;
    const row = async () => (await started.recordings.list()).find((each) => each.id === id)!;

    const holds = (total: number) =>
      until(row, (each) => each.status.kind === "recording" && each.bytes === total);

    await holds(parts[0]!.length);

    return {
      ...started,
      id,
      row,
      holds,
      more: (part: Buffer) => outputs.at(-1)!.write(part),
      file: await fileOf(started.dataDir, answer.recording),
      reads,
    };
  }

  /** The file at `path` as it is, of a recording interrupted by `gaps`. */
  async function wholeFile(path: string, gaps: Recording["gaps"] = []): Promise<RecordingFile> {
    const found = await stat(path, { bigint: true });

    return {
      read: async () => ({
        revision: 0,
        bytes: Number(found.size),
        device: found.dev.toString(),
        inode: found.ino.toString(),
        final: false,
        status: { kind: "recording" },
        duration: null,
        seekable: [],
        gaps,
        mediaRevision: gaps.length,
      }),
      wait: () => new Promise(() => {}),
    };
  }

  /** The media facts of an index, beside those its owner told it. */
  const mediaOf = ({ access, duration, layout, presentation, tables }: RecordingExtent) => ({
    access,
    duration,
    layout,
    presentation,
    tables,
  });

  /** What a reader that never saw `path` before makes of all of it. */
  async function readWhole(path: string, gaps?: Recording["gaps"]) {
    const found = mediaOf(await indexRecording(path, await wholeFile(path, gaps)).read());
    expect(found.layout).toBeDefined();

    return found;
  }

  /** Gives `index` the bytes of `data`, `size` at a time, each piece its owner's again after. */
  function give(index: RecordingIndex, data: Uint8Array, size: number) {
    for (let at = 0; at < data.length; at += size) {
      const piece = Uint8Array.from(data.subarray(at, at + size));
      index.push(piece);
      piece.fill(0xff);
    }
  }

  it.each([
    ["one program", [TRACKS_FIXTURE]],
    ["long groups of pictures", ["hls-epoch-0.mpegts"]],
    ["another program after it", [TRACKS_FIXTURE, "h264-ac3-dvb.mpegts"]],
    ["the same program again", ["h264-aac.mpegts", "h264-aac.mpegts"]],
    ["damaged packets", ["h264-damaged.mpegts"]],
    ["no H.264", ["hevc-aac.mpegts"]],
  ] as const)(
    "makes of pieces of any size what reading the whole file does: %s",
    async (_what, names) => {
      const path = join(await tempDir(), "pieces.ts");
      const joined = Buffer.concat(names.map((name) => fixture(name)));
      const reads = recordingReads();

      // From a packet's start, and joined halfway one.
      for (const whole of [joined, joined.subarray(100)]) {
        await writeFile(path, whole);
        const facts = await readWhole(path);
        expect(reads.bytes).toBe(whole.length);
        reads.bytes = 0;

        for (const size of [1, 187, 188, 189, 1316, 65_536, whole.length]) {
          const index = indexRecording(path, await wholeFile(path));
          give(index, whole, size);
          expect(mediaOf(await index.read()), `${size} at a time`).toEqual(facts);
        }

        expect(reads.bytes).toBe(0);
      }
    },
  );

  it("knows the program but no time of a file it takes up partway", async () => {
    const path = join(await tempDir(), "partway.ts");
    await writeFile(path, bytes);
    const index = indexRecording(path, await wholeFile(path), half);
    give(index, bytes.subarray(half), 1316);
    const { layout, ...rest } = mediaOf(await index.read());
    expect(layout).toEqual((await readWhole(path)).layout);
    expect(rest).toEqual({ duration: null });
  });

  it.each([
    ["two program tables that take turns", 2, 5000, 5001],
    ["4,000 different ones", 4000, 4000, 4001],
    ["too many different ones", 5000, 5000, undefined],
  ] as const)(
    "knows where playback can start in a stream of %s",
    async (_what, kinds, times, tables) => {
      const path = join(await tempDir(), "tables.ts");

      const packets = Array.from({ length: half / 188 }, (_, at) =>
        bytes.subarray(at * 188, (at + 1) * 188),
      );

      const pidOf = (packet: Buffer) => ((packet[1]! & 31) << 8) | packet[2]!;
      const pat = packets.find((packet) => pidOf(packet) === 0)!;
      const pmt = packets.find((packet) => pidOf(packet) === 4096)!;

      // The table with its first sound track in another language, "aaa" on.
      const table = (kind: number) => {
        const other = Buffer.from(pmt);
        const letters = [kind / 676, kind / 26, kind].map((each) => 97 + (Math.floor(each) % 26));
        other.set(letters, pmt.indexOf("eng"));

        return other;
      };

      const whole = Buffer.concat([
        bytes.subarray(0, half),
        ...Array.from({ length: times }, (_, at) => Buffer.concat([pat, table(at % kinds)])),
      ]);

      await writeFile(path, whole);
      const index = indexRecording(path, await wholeFile(path));
      give(index, whole, 65_536);
      const facts = await index.read();
      expect(facts.tables?.length).toBe(tables);
      expect(facts.access === undefined).toBe(tables === undefined);
      // It still plays, from its beginning.
      expect(facts.layout).toBeDefined();
    },
  );

  it("knows the points of a whole recording from its pieces", async () => {
    const path = join(await tempDir(), "points.ts");
    await writeFile(path, bytes);
    const index = indexRecording(path, await wholeFile(path));
    give(index, bytes, 1316);
    const { access, presentation, tables } = await index.read();
    expect(access?.length).toBeGreaterThan(1);
    expect(presentation?.to).toBeGreaterThan(presentation!.from);
    expect(tables).toHaveLength(1);
  });

  it.each([Infinity, 1000])(
    "opens without reading its file, with the facts of the whole file, at most %s bytes a write",
    async (most) => {
      const { recordings, id, holds, more, file, reads } = await capturing(
        [bytes.subarray(0, half)],
        most,
      );

      // Reading fails as well, as on a disk that only takes writes for now.
      reads.before = () => Promise.reject(new Error("EIO: i/o error, read"));
      more(bytes.subarray(half));
      await holds(bytes.length);
      const facts = mediaOf(await (await recordings.copy(id))!.recording!.read());
      expect(reads).toMatchObject({ bytes: 0, open: 0 });
      reads.before = async () => {};

      expect(await readFile(file.path)).toEqual(bytes);
      expect(facts).toEqual(await readWhole(file.path));
      expect(facts.access?.length).toBeGreaterThan(1);
      await recordings.stop(id);
    },
  );

  it("knows only what the stream it records sent, not what one tried before it did", async () => {
    const reads = recordingReads();
    const other = fixture("h264-ac3-dvb.mpegts");

    const packets = Array.from({ length: other.length / 188 }, (_, at) =>
      other.subarray(at * 188, (at + 1) * 188),
    );

    // Without the packets of PID 0, which lead to its program.
    const lost = Buffer.concat(packets.filter((each) => (each[1]! & 31) !== 0 || each[2] !== 0));

    const { dataDir, recordings, channel } = await connected({
      // The first sends packets without a program table, and ends.
      streams: (source, out) => (source.name === GUIDED ? out.end(lost) : out.write(bytes)),
    });

    const answer = await recordings.start(channel(TRACKS), Date.now() + 60_000, {
      variants: [channel(GUIDED).id, channel(TRACKS).id],
    });

    if (answer.kind !== "started") throw new Error("Recording did not start");
    const { id } = answer.recording;
    await until(recordings.list, ([first]) => first?.bytes === bytes.length);
    const file = await fileOf(dataDir, answer.recording);
    const facts = mediaOf(await (await recordings.copy(id))!.recording!.read());
    expect(reads.bytes).toBe(0);
    expect(facts).toEqual(await readWhole(file.path));
    expect(facts.access?.length).toBeGreaterThan(1);
    await recordings.stop(id);
  });

  /** Has the next index made call `given` with each piece's number before it takes it. */
  async function watchingPieces(given: (piece: number) => void) {
    const actual = await vi.importActual<typeof import("../src/main/playback/file-source.ts")>(
      "../src/main/playback/file-source.ts",
    );

    let pieces = 0;

    vi.mocked(indexRecording).mockImplementationOnce((...args) => {
      const index = actual.indexRecording(...args);

      return {
        ...index,
        push: (part) => {
          given(pieces++);
          index.push(part);
        },
      };
    });
  }

  it.each([0, 1])(
    "captures on when its index can't take piece %i, and opens by reading the file",
    async (piece) => {
      let given = 0;

      await watchingPieces((each) => {
        given++;

        if (each === piece) throw new Error("It can't take this.");
      });

      const { recordings, id, holds, more, file, reads } = await capturing([
        bytes.subarray(0, half),
      ]);

      more(bytes.subarray(half));
      expect(await holds(bytes.length)).toMatchObject({ status: { kind: "recording" } });
      expect(given).toBe(piece + 1);
      expect(reads.bytes).toBe(0);
      const opened = (await recordings.copy(id))!.recording!;
      expect(reads).toMatchObject({ bytes: bytes.length, open: 0 });
      expect(await readFile(file.path)).toEqual(bytes);
      expect(mediaOf(await opened.read())).toEqual(await readWhole(file.path));
      await recordings.stop(id);
      expect((await recordings.list())[0]).toMatchObject({ bytes: bytes.length });
    },
  );

  it("opens after a gap and a relaunch without reading what was captured before", async () => {
    const { dataDir, subscriptionId, recordings, id, row, holds, file, reads, quit } =
      await capturing([bytes, bytes, bytes]);

    const before = (await recordings.copy(id))!.recording!;
    await recordings.suspend();
    await recordings.check();
    await holds(2 * bytes.length);
    const opened = mediaOf(await (await recordings.copy(id))!.recording!.read());
    expect(reads).toMatchObject({ bytes: 0, open: 0 });
    const whole = await readWhole(file.path, (await row()).gaps);
    expect(opened).toEqual(whole);
    // One opened before the gap reads on in the file itself.
    expect(mediaOf(await before.read())).toEqual(whole);

    await recordings.leave("away");
    await quit();
    const again = await app(dataDir);
    onTestFinished(again.quit);
    reads.bytes = 0;
    await again.library.refresh(subscriptionId);
    await again.recordings.check();
    await until(again.recordings.list, ([first]) => first?.bytes === 3 * bytes.length);
    const reopened = mediaOf(await (await again.recordings.copy(id))!.recording!.read());
    expect(reads).toMatchObject({ bytes: 0, open: 0 });

    expect(reopened).toEqual(await readWhole(file.path, (await again.recordings.list())[0]!.gaps));
    await again.recordings.stop(id);
  });

  it("opens a paused recording after a relaunch by reading its file", async () => {
    const { dataDir, recordings, id, file, reads, quit } = await capturing([bytes]);
    await recordings.leave("away");
    await quit();
    const again = await app(dataDir);
    onTestFinished(again.quit);
    expect(reads.bytes).toBe(0);
    const opened = (await again.recordings.copy(id))!.recording!;
    const [paused] = await again.recordings.list();
    expect(paused?.status.kind).toBe("paused");
    expect(reads).toMatchObject({ bytes: bytes.length, open: 0 });
    expect(mediaOf(await opened.read())).toEqual(await readWhole(file.path, paused!.gaps));
  });

  it.each(["while it pauses", "once it goes on", "both times"] as const)(
    "describes a file made anew in a gap as it is, at the old one's place and size, opened %s",
    async (when) => {
      // The same length of another channel: one sound track where the first has two.
      const other = fixture("h264-aac.mpegts").subarray(0, 200 * 188);

      const { recordings, id, row, file } = await capturing([
        bytes.subarray(0, other.length),
        other,
      ]);

      const before = await readWhole(file.path);
      await recordings.suspend();

      // Written where it is, so it keeps its device and inode.
      if (when === "while it pauses") await writeFile(file.path, other);
      else {
        if (when === "both times") await recordings.copy(id);
        await truncate(file.path, 0);
        await recordings.check();

        await until(row, (each) => each.status.kind === "recording" && each.bytes === other.length);
      }

      const opened = (await recordings.copy(id))!.recording!;
      const whole = await readWhole(file.path, (await row()).gaps);
      expect(whole.layout).not.toEqual(before.layout);
      expect(mediaOf(await opened.read())).toEqual(whole);
      await recordings.stop(id);
    },
  );

  it("reads a file anew that was cut short under its index, once opening found it so", async () => {
    const { recordings, id, holds, more, file } = await capturing([bytes.subarray(0, half)]);
    await truncate(file.path, 188);
    await expect(recordings.copy(id)).rejects.toBeTruthy();
    // Capture writes on where it was, leaving nothing but zeros before.
    more(bytes.subarray(half));
    await holds(bytes.length);
    const opened = (await recordings.copy(id))!.recording!;
    expect(mediaOf(await opened.read())).toEqual(await readWhole(file.path));
    await recordings.stop(id);
  });

  it("fails a first open whose file can't be read after one try", async () => {
    const { recordings, id, reads } = await capturing([bytes]);
    await recordings.suspend();
    let failures = 0;

    reads.before = async () => {
      failures++;
      throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    };

    await expect(recordings.copy(id)).rejects.toBeTruthy();
    expect(failures).toBe(1);
    expect(reads.open).toBe(0);
  });

  // Windows doesn't let a file go that is being written.
  it.skipIf(process.platform === "win32").each([
    ["before its first open", false],
    ["once it was opened", true],
  ] as const)(
    "describes another file of its size that took its place %s as it is",
    async (_when, before) => {
      // One sound track where the recording has two.
      const other = fixture("h264-aac.mpegts").subarray(0, 200 * 188);
      const { recordings, id, file, reads } = await capturing([bytes.subarray(0, other.length)]);

      if (before) await recordings.copy(id);
      await writeFile(file.path + ".new", other);
      await rename(file.path + ".new", file.path);
      const facts = mediaOf(await (await recordings.copy(id))!.recording!.read());
      expect(reads).toMatchObject({ bytes: other.length, open: 0 });
      expect(facts).toEqual(await readWhole(file.path));
      expect(facts.layout?.layout.audio).toHaveLength(1);
      await recordings.stop(id);
    },
  );

  /** Has an index's next look at the file at `path` wait, as on a slow drive, or fail with `error`. */
  function nextLook(path: string, error?: Error) {
    const looking = fs.stat;
    const { promise: asked, resolve: arrived } = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    let waiting = true;

    const looks = vi.spyOn(fs, "stat").mockImplementation(async (at, options) => {
      const found = await looking(at, options);

      // Only an index asks for its exact inode.
      if (at !== path || !options?.bigint || !waiting) return found;
      waiting = false;
      arrived();

      if (error) throw error;
      await released;

      return found;
    });

    onTestFinished(() => {
      release();
      looks.mockRestore();
    });

    return { asked, release };
  }

  it.each(["never comes", "fails"] as const)(
    "captures and opens all the same when what the system says of its new file %s",
    async (how) => {
      const never = new Promise<never>(() => {});
      const error = Object.assign(new Error("EIO: i/o error, fstat"), { code: "EIO" });
      const opening = fs.open;
      let read = 0;

      // Asked of the open file either way.
      const opens = vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
        const file = await opening(path, flags, mode);

        if (flags === "r" && String(path).endsWith(".ts")) read++;

        if (flags !== "wx" || !String(path).endsWith(".ts")) return file;

        return Object.assign(file, {
          stat: () => (how === "fails" ? Promise.reject(error) : never),
        });
      });

      const looks = vi.spyOn(nodeFs, "fstat").mockImplementation((_file, _options, done) => {
        if (how === "fails") setImmediate(() => done(error, statSync(".", { bigint: true })));
      });

      onTestFinished(() => {
        opens.mockRestore();
        looks.mockRestore();
      });

      let asked = 0;

      const { dataDir, recordings, channel } = await connected({
        streams: (_source, out) => {
          asked++;
          out.write(bytes);
        },
      });

      const starting = recordings.start(channel(TRACKS), Date.now() + 60_000, {});
      // The stream isn't kept waiting.
      expect(
        await until(
          async () => asked,
          (count) => count > 0,
          3000,
        ),
      ).toBe(1);
      const answer = await starting;

      if (answer.kind !== "started") throw new Error("Recording did not start");
      const { id } = answer.recording;
      await until(recordings.list, ([first]) => first?.bytes === bytes.length);
      const file = await fileOf(dataDir, answer.recording);
      expect(await readFile(file.path)).toEqual(bytes);
      const opened = (await recordings.copy(id))!.recording!;
      // Not told which file its index is of, it reads that.
      expect(read).toBe(1);
      expect(mediaOf(await opened.read())).toEqual(await readWhole(file.path));
      await recordings.stop(id);
      expect(await recordings.list()).toMatchObject([
        { status: { kind: "stopped" }, bytes: bytes.length },
      ]);
    },
  );

  it("gives out no more than the bytes it says it has, while more are written", async () => {
    const { recordings, id, holds, more, file } = await capturing([bytes.subarray(0, half)]);
    const source = (await recordings.copy(id))!.recording!;
    const before = await source.read();
    const { asked, release } = nextLook(file.path);
    const reading = source.read();
    await asked;
    more(bytes.subarray(half));
    await holds(bytes.length);
    release();
    const during = await reading;
    expect(during).toEqual(before);
    expect(during.bytes).toBe(half);
    const part = join(await tempDir(), "part.ts");
    await writeFile(part, bytes.subarray(0, half));
    expect(mediaOf(during)).toEqual(await readWhole(part));
    const after = await source.read();
    expect(after.revision).toBeGreaterThan(during.revision);
    expect(mediaOf(after)).toEqual(await readWhole(file.path));
    expect(after.access!.length).toBeGreaterThan(during.access!.length);
    await recordings.stop(id);
  });

  it("gives nothing more to an index it let go of, and who plays from that reads on", async () => {
    let given = 0;

    await watchingPieces(() => {
      given++;
    });

    const { recordings, id, holds, more, file, reads } = await capturing([bytes.subarray(0, half)]);
    const playing = (await recordings.copy(id))!.recording!;
    const taken = given;
    expect(taken).toBeGreaterThan(0);
    nextLook(file.path, new Error("EIO: i/o error, stat"));
    // It fails once: opened again, the file is read anew.
    const opened = (await recordings.copy(id))!.recording!;
    expect(opened).not.toBe(playing);
    expect(reads.bytes).toBe(half);
    more(bytes.subarray(half));
    await holds(bytes.length);
    expect(given).toBe(taken);
    const whole = await readWhole(file.path);
    expect(mediaOf(await playing.read())).toEqual(whole);
    expect(mediaOf(await opened.read())).toEqual(whole);
    await recordings.stop(id);
  });

  it("claims no times for a recording that went on after a gap the clock then lost", async () => {
    const { recordings, id, row, holds, file } = await capturing([bytes, bytes]);
    await recordings.suspend();
    // The clock goes back during the gap, which ends before it began and isn't kept in the end.
    const now = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() - 60_000);
    onTestFinished(() => clock.mockRestore());
    await recordings.check();
    await holds(2 * bytes.length);
    expect((await row()).gaps).toHaveLength(1);
    const { asked, release } = nextLook(file.path);
    const opening = recordings.copy(id);
    await asked;
    // Its first open waits as it stops, so it never sees the gap.
    await recordings.stop(id);
    release();
    const extent = await (await opening)!.recording!.read();
    expect(extent).toMatchObject({ final: true, bytes: 2 * bytes.length, gaps: [] });
    expect(mediaOf(extent)).toEqual(await readWhole(file.path));
    expect(extent.access).toBeUndefined();
  });

  it.each(["stops", "is deleted"] as const)(
    "reads nothing twice for a first open that waits as its paused recording %s",
    async (how) => {
      const { dataDir, recordings, id, row, file, reads } = await capturing([bytes]);
      await recordings.suspend();
      const whole = await readWhole(file.path, (await row()).gaps);
      reads.bytes = 0;
      const { promise: released, resolve: release } = Promise.withResolvers<void>();
      onTestFinished(() => release());
      reads.before = () => released;
      const opening = recordings.copy(id).catch(() => null);

      await until(
        async () => reads.open,
        (open) => open === 1,
      );

      await recordings.stop(id);

      if (how === "is deleted") await recordings.remove(id);
      release();
      const opened = await opening;
      expect(reads).toMatchObject({ bytes: bytes.length, open: 0 });

      if (how === "is deleted") expect(await leftBehind(dataDir)).toEqual([]);
      else
        expect(await opened!.recording!.read()).toMatchObject({
          final: true,
          layout: whole.layout,
        });
    },
  );
});

it.runIf(hasTools)(
  "retains a recording checkpoint with unknown length across a fresh copy and resume read",
  async () => {
    const { recordings, channel } = await connected();
    const started = await recordings.start(channel(TRACKS), Date.now() + 60_000, {});

    if (started.kind !== "started") throw new Error("Recording did not start");
    const id = started.recording.id;
    await recordings.stop(id);
    await recordings.recordProgress(id, 115, 0);
    expect((await recordings.copy(id))?.progress).toEqual({ position: 115, duration: 0 });
    expect((await recordings.resume()).items).toMatchObject([
      { recording: { id }, progress: { position: 115, duration: 0 } },
    ]);
  },
);
