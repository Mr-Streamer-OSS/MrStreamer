// What the recordings tests share: the app on a data folder, the fake provider it records, waits for
// what it does, and a clock a test can move.
import { spawnSync } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { inspect } from "node:util";
import type { Recording } from "@mrstreamer/contracts/recordings";
import { Guide } from "@mrstreamer/core/guide/service";
import { onTestFailed, onTestFinished, vi } from "vitest";
import { readRecordings, type StoredRecording } from "../src/main/recordings/store.ts";
import { mainLayer } from "../src/main/runtime.ts";
import { Downloads } from "../src/main/services/downloads.ts";
import { Library } from "../src/main/services/library.ts";
import { OnDemand } from "../src/main/services/ondemand.ts";
import { Playback } from "../src/main/services/playback.ts";
import { Recordings } from "../src/main/services/recordings.ts";
import { Roster } from "../src/main/services/roster.ts";
import { Subscriptions } from "../src/main/services/subscription.ts";
import { fixture, type FakeProviderOptions } from "./fake-provider.ts";
import { SavedSubtitles } from "../src/main/platform/saved-subtitles.ts";
import {
  demoLogin,
  fakeProvider,
  promised,
  runtimeFor,
  tempDir,
  testConfig,
  testSecrets,
} from "./support.ts";

// Taken before any test sets its clock, so waits for observed state go on in real time.
const { setTimeout: realTimeout } = globalThis;

export const hasTools =
  spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

export const TRACKS = "TEST | Subtitles and two sound tracks";

/** The app's services on `dataDir`, as one start of the app has them, with `ffprobe` as its tool. */
export async function app(dataDir: string, secrets = testSecrets, ffprobe = "ffprobe") {
  const runtime = runtimeFor(
    mainLayer({
      ...testConfig(dataDir),
      secrets,
      ffmpeg: "ffmpeg",
      ffprobe,
      // A picture for every artwork address, so a download needs no network.
      downloads: {
        fetch: async () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
      },
    }),
  );

  return {
    recordings: await promised(runtime, Recordings),
    downloads: await promised(runtime, Downloads),
    onDemand: await promised(runtime, OnDemand),
    playback: await promised(runtime, Playback),
    subscriptions: await promised(runtime, Subscriptions),
    library: await promised(runtime, Library),
    roster: await promised(runtime, Roster),
    guide: await promised(runtime, Guide),
    savedSubtitles: await promised(runtime, SavedSubtitles),
    runtime,
    quit: () => runtime.dispose(),
  };
}

/** A connected subscription of a live fake provider, its channels loaded. */
export async function connected(options: FakeProviderOptions = {}, ffprobe?: string) {
  const provider = await fakeProvider({
    live: true,
    maxConnections: 1,
    slotReleaseMs: 0,
    ...options,
  });

  const dataDir = await tempDir();
  const started = await app(dataDir, testSecrets, ffprobe);
  const { id: subscriptionId } = await started.subscriptions.add(demoLogin(provider));
  await started.library.refresh(subscriptionId);

  const channel = (name: string) => {
    const found = provider.catalogue.channels.find((each) => each.name === name);

    if (!found) throw new Error(`No channel ${name}`);

    return { subscriptionId, id: String(found.streamId) };
  };

  return { provider, dataDir, subscriptionId, channel, ...started };
}

/**
 * Reads until `done` or `ms` of real time passed, whatever clock the test set, and answers what it
 * read last, so the test's own assertion says what was missing. A test that runs out of time first
 * logs what it still waited on.
 */
export async function until<A>(read: () => Promise<A>, done: (value: A) => boolean, ms = 10_000) {
  const began = performance.now();
  let waiting: { last: A } | null = null;

  for (;;) {
    const value = await read();
    const waited = performance.now() - began;

    if (done(value) || waited > ms) {
      waiting = null;

      return value;
    }

    if (!waiting && waited > 1000)
      onTestFailed(() => {
        if (waiting)
          console.error("Still waited, having read", inspect(waiting.last, { depth: 6 }));
      });

    if (waiting || waited > 1000) waiting = { last: value };
    await new Promise((resolve) => realTimeout(resolve, 10));
  }
}

/**
 * Waits until recordings.json keeps its one recording as `done` describes: the list shows a change
 * before it is written, and a test that replaces the file must not meet that write.
 */
export async function written(dataDir: string, done: (record: StoredRecording) => boolean) {
  const path = join(dataDir, "recordings", "recordings.json");

  const kept = await until(
    async () => {
      const file = await readRecordings(path);

      return file.kind === "read" ? file.items[0] : undefined;
    },
    (record) => record !== undefined && done(record),
  );

  if (!kept || !done(kept)) throw new Error("recordings.json never kept that.");
}

/** Whether a recording pauses, for the `time`th time. */
export const pausedNow =
  (time = 1) =>
  ({ gaps }: StoredRecording) =>
    gaps?.length === time && gaps.at(-1)?.to === null;

/**
 * Puts the wall clock, timers and `AbortSignal.timeout` on one clock that goes on by itself and
 * that the answer moves ahead at once, firing each timer due meanwhile in its order. The provider's
 * intervals, files and sockets stay in real time: wait for what they do before moving it.
 * A stream that sent nothing for 15 seconds counts as broken on it too.
 */
export function movableClock() {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldAdvanceTime: true,
    advanceTimeDelta: 5,
  });

  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);

    return controller.signal;
  });

  onTestFinished(() => {
    timeout.mockRestore();
    vi.useRealTimers();
  });

  return {
    pass: async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
    },
    /** To just after `time`, as `Date.now()` says it. */
    passTo: async (time: number) => {
      await vi.advanceTimersByTimeAsync(Math.max(0, time + 1 - Date.now()));
    },
  };
}

/** Whether the provider sees every stream closed, waiting a moment for its sockets to end. */
export async function allClosed(provider: { activeStreams(): number }) {
  return (
    (await until(
      async () => provider.activeStreams(),
      (open) => open === 0,
    )) === 0
  );
}

/** The one recording's file in its folder. */
export async function fileOf(dataDir: string, recording: Recording) {
  const folder = join(dataDir, "recordings", recording.id);
  const name = (await readdir(folder)).find((each) => each.endsWith(".ts"));

  if (!name) throw new Error("No file");

  return { name, path: join(folder, name), size: (await stat(join(folder, name))).size };
}

/** Recording folders, and records in recordings.json, a failed start would leave behind. */
export async function leftBehind(dataDir: string) {
  const root = join(dataDir, "recordings");

  const folders = (await readdir(root).catch(() => [])).filter(
    (name) => !name.startsWith("recordings.json"),
  );

  const kept = await readFile(join(root, "recordings.json"), "utf8").catch(() => null);
  const records = kept ? (JSON.parse(kept) as { recordings: unknown[] }).recordings : [];

  return [...folders, ...records];
}

/** The codecs of the file's tracks, in its order. */
export function probe(path: string): string[] {
  const result = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=codec_name", "-of", "json", path],
    { encoding: "utf8" },
  );

  const { streams } = JSON.parse(result.stdout) as { streams: { codec_name: string }[] };

  return streams.map((each) => each.codec_name);
}

/** Whether ffmpeg decodes the file's picture and every sound track to its end. */
export function decodes(path: string): boolean {
  const args = ["-v", "fatal", "-i", path, "-map", "0:v", "-map", "0:a", "-f", "null", "-"];

  return spawnSync("ffmpeg", args).status === 0;
}

/** A channel's recording sent whole at once, its connection then kept open. */
export const atOnce: NonNullable<FakeProviderOptions["streams"]> = (source, out) => {
  out.write(fixture(source.fixture ?? "h264-aac.mpegts"));
};

export const GUIDED = "TEST | H.264 + AAC";
export const TRACKS_FIXTURE = "h264-subtitles.mpegts";
export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;

/** Reads a player's answer as it plays: `next` takes at least `bytes` more, `closed` its end. */
export function reading(answer: Response) {
  const reader = answer.body!.getReader();

  return {
    next: async (bytes: number) => {
      const taken: Uint8Array[] = [];
      let size = 0;

      while (size < bytes) {
        const { done, value } = await reader.read();

        if (done) throw new Error("The stream ended.");
        taken.push(value);
        size += value.length;
      }

      return Buffer.concat(taken);
    },
    closed: reader.closed.catch(() => {}),
  };
}
