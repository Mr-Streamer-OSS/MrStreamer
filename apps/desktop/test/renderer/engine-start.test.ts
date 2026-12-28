// @vitest-environment happy-dom
// A channel's card goes as soon as the channel plays, not at the next once-a-second check, and
// stays over everything that check would have failed. A good channel whose sound output is slow, or
// that arrived right before the check, or that jumps on a busy computer, isn't called undecodable.
// The element is Chromium's as a test can drive it: its clock, its jumps and what is buffered.

import "./support.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nativeEngine, type Engine } from "../../src/renderer/src/player/engine.ts";

let engine: Engine;
let video: HTMLVideoElement;
let end: number;
let readyState: number;
let decoded: number;
let seeking: boolean;
let outcome: "started" | "failed" | null;

const range = (start: number, stop: number) => ({
  length: stop > start ? 1 : 0,
  start: () => start,
  end: () => stop,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("HTMLMediaElement", { HAVE_FUTURE_DATA: 3 });
  video = document.createElement("video");
  end = 0;
  seeking = false;
  // A picture was decoded, and not enough to play.
  readyState = 1;
  decoded = 1000;
  outcome = null;
  Object.defineProperty(video, "seeking", { get: () => seeking });
  Object.defineProperty(video, "buffered", { get: () => range(0, end) });
  Object.defineProperty(video, "readyState", { get: () => readyState });
  Object.defineProperty(video, "webkitVideoDecodedByteCount", { get: () => decoded });
  Object.defineProperty(video, "webkitAudioDecodedByteCount", { get: () => 0 });
  engine = nativeEngine(video, "http://127.0.0.1/stream");
  engine.started.then(
    () => (outcome = "started"),
    () => (outcome = "failed"),
  );
});

afterEach(() => {
  engine.destroy();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const passes = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** The clock runs for `ms`, while `arriving` times as much media comes in. */
async function plays(ms: number, arriving = 1): Promise<void> {
  for (let at = 0; at < ms; at += 5) {
    video.currentTime += 0.005;
    end += 0.005 * arriving;
    await passes(5);
  }
}

/** The clock moves to `to` without playing there, as to skip a gap or to catch up with live. */
function jumps(to: number): void {
  video.currentTime = to;
  video.dispatchEvent(new Event("seeking"));
}

it("starts as soon as the stream plays", async () => {
  end = 5;
  await passes(200);
  expect(outcome).toBeNull();
  await plays(100);
  expect(outcome).toBe("started");
});

it("starts right after a piece of data came, as they do in real time", async () => {
  end = 0.5;
  await passes(300);
  end += 0.4;
  await plays(100, 0);
  expect(outcome).toBe("started");
});

it("is no start when the sound output takes its first piece and nothing plays", async () => {
  end = 5;
  await passes(300);
  await plays(40);
  await passes(600);
  expect(outcome).toBeNull();
  await passes(200);
  await expect(engine.started).rejects.toMatchObject({ kind: "unsupported" });
});

it("is no start when the clock jumps without playing", async () => {
  end = 3;
  await passes(300);
  jumps(1);
  await passes(2000);
  expect(outcome).toBeNull();
});

// As with sound sent earlier, whose stream begins at 1 s, or the browser placing the first picture.
it.each([2, 0.1, 0.045])(
  "is no start when the clock is placed at %d s without a seek",
  async (to) => {
    readyState = 4;
    end = to + 0.5;
    await passes(300);
    video.currentTime = to;
    await passes(400);
    expect(outcome).toBeNull();
  },
);

it("is no start when nothing waits beyond the few pictures that came", async () => {
  await passes(300);
  end = 0.2;
  await plays(200, 0);
  await passes(400);
  expect(outcome).toBeNull();
});

it.each([2, 0.1])("is no start when a clock that just began moves %d s at once", async (by) => {
  readyState = 4;
  end = 3;
  await passes(300);
  await plays(25);
  video.currentTime += by;
  await passes(400);
  expect(outcome).toBeNull();
});

it("never starts a clip sent faster than it plays that ends before the next check", async () => {
  await plays(700, 8);
  expect(outcome).toBeNull();
  video.dispatchEvent(new Event("error"));
  await passes(0);
  expect(outcome).toBe("failed");
});

it("starts a clip that came before the first look no sooner than one that came after", async () => {
  await passes(10);
  end = 1.5;
  await plays(125, 0);
  end += 1.5;
  await plays(65, 0);
  expect(outcome).toBeNull();
  video.dispatchEvent(new Event("error"));
  await passes(0);
  expect(outcome).toBe("failed");
});

it.each([
  ["a standstill", () => {}],
  ["a jump to live", () => jumps(5)],
])("needs the clock to run again after %s, whatever played before", async (_, then) => {
  readyState = 4;
  end = 1;
  await plays(100, 0);
  then();
  await passes(2900);
  // Enough comes in, and still nothing moves.
  end = 8;
  await passes(900);
  expect(outcome).toBeNull();
  await plays(300);
  expect(outcome).toBe("started");
});

it("goes on without a word when it starts after a standstill", async () => {
  const waiting = vi.fn();
  const failed = vi.fn();
  engine.onWaiting(waiting);
  engine.onFailure(failed);
  end = 0.1;
  await plays(100, 0);
  await passes(5850);
  end = 3;
  await plays(3000);
  expect(outcome).toBe("started");
  expect(waiting).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
});

it.each([
  ["sound that woke late", 4700, 5],
  ["a slow provider", 15_700, 1],
])("takes a hitch right after the start for no standstill, after %s", async (_, ms, buffered) => {
  const waiting = vi.fn();
  const failed = vi.fn();
  engine.onWaiting(waiting);
  engine.onFailure(failed);
  readyState = 4;
  await passes(ms);
  end = buffered;
  // The element moves its clock right before a look, and stops right after it was enough.
  await passes(225);

  while (outcome === null) {
    video.currentTime += 0.025;
    await passes(25);
  }

  await passes(100);
  await plays(1000);
  expect(outcome).toBe("started");
  expect(waiting).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
});

it.each([
  ["is ready to play", { ready: 4, bytes: 1000 }],
  ["has nothing decoded yet", { ready: 1, bytes: 0 }],
])("waits for a sound output that wakes slowly while the stream %s", async (_, state) => {
  readyState = state.ready;
  decoded = state.bytes;
  end = 6;
  await passes(4000);
  // Once it answers, the decoders still need a moment to be ready.
  readyState = 1;
  decoded = 1000;
  await passes(100);
  readyState = 4;
  expect(outcome).toBeNull();
  await plays(100);
  expect(outcome).toBe("started");
});

it("gives up on a sound output that never wakes, also when the stream jumps to live", async () => {
  readyState = 4;
  end = 6;
  await passes(3000);
  // The jump leaves less buffered, and the decoders start over.
  end = 8;
  jumps(5);
  readyState = 1;
  await passes(100);
  readyState = 4;
  await passes(2800);
  expect(outcome).toBeNull();
  await passes(200);
  await expect(engine.started).rejects.toMatchObject({ kind: "unsupported" });
});

it("gives up as soon on a stream that only plays a moment with each piece it gets", async () => {
  readyState = 4;
  end = 6;

  for (let piece = 0; piece < 4; piece++) {
    end += 1.5;

    if (end - video.currentTime > 8) jumps(end - 3);
    await plays(100, 0);
    await passes(1400);
  }

  await passes(100);
  expect(outcome).toBe("failed");
  await expect(engine.started).rejects.toMatchObject({ kind: "unsupported" });
});

it("gives up as soon when the sound takes a first piece after each jump", async () => {
  readyState = 4;
  end = 6;

  for (let jump = 0; jump < 2; jump++) {
    await passes(2000);
    end += 3;
    jumps(end - 3);
    await plays(20);
  }

  await passes(1900);
  expect(outcome).toBeNull();
  await passes(200);
  await expect(engine.started).rejects.toMatchObject({ kind: "unsupported" });
});

it("waits for a jump that takes long to decode on a busy computer", async () => {
  readyState = 4;
  end = 9;
  await passes(300);
  jumps(6);
  seeking = true;
  readyState = 1;
  await passes(3500);
  expect(outcome).toBeNull();
  seeking = false;
  readyState = 4;
  await plays(100);
  expect(outcome).toBe("started");
});

it("is no start when a check falls inside a jump", async () => {
  readyState = 4;
  end = 9;
  await passes(990);
  // The element says it jumps before its event comes.
  video.currentTime = 6;
  seeking = true;
  await passes(1500);
  expect(outcome).toBeNull();
});

it("gives a burst its time also when it comes at the end of the start timeout", async () => {
  readyState = 4;
  await passes(18_000);
  end = 6;
  await passes(4000);
  expect(outcome).toBeNull();
  await plays(300);
  expect(outcome).toBe("started");
});

it("isn't given up while it plays, when the sound woke as time ran out", async () => {
  readyState = 4;
  end = 6;
  await passes(5850);
  // A burst comes in too, which a start waits for.
  await plays(400, 8);
  expect(outcome).toBeNull();
  await plays(300);
  expect(outcome).toBe("started");
});

it("lets the decoders work on a burst that came right before the check", async () => {
  await passes(950);
  end = 6;
  await passes(150);
  expect(outcome).toBeNull();
  await plays(300);
  expect(outcome).toBe("started");
});
