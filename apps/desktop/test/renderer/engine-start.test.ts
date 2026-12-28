// @vitest-environment happy-dom
// A channel's card goes as soon as the channel plays, not at the next once-a-second check, and
// stays over everything that check would have failed. The element is Chromium's as a test can
// drive it: its clock, what it played through since its last jump, and what is buffered.
import "./support.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nativeEngine, type Engine } from "../../src/renderer/src/player/engine.ts";

let engine: Engine;
let video: HTMLVideoElement;
let from: number;
let end: number;
let outcome: "started" | "failed" | null;

const range = (start: number, stop: number) => ({
  length: stop > start ? 1 : 0,
  start: () => start,
  end: () => stop,
});

beforeEach(() => {
  vi.useFakeTimers();
  video = document.createElement("video");
  from = end = 0;
  outcome = null;
  Object.defineProperty(video, "played", { get: () => range(from, video.currentTime) });
  Object.defineProperty(video, "buffered", { get: () => range(0, end) });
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
  await plays(20);
  await passes(900);
  expect(outcome).toBeNull();
  await passes(100);
  await expect(engine.started).rejects.toMatchObject({ kind: "unsupported" });
});

it("is no start when the clock jumps without playing", async () => {
  end = 3;
  await passes(300);
  from = video.currentTime = 1;
  await passes(600);
  expect(outcome).toBeNull();
});

it("is no start when nothing waits beyond the few pictures that came", async () => {
  end = 0.2;
  await plays(200, 0);
  await passes(700);
  expect(outcome).toBeNull();
});

it("never starts a clip sent faster than it plays that ends before the next check", async () => {
  await plays(700, 8);
  expect(outcome).toBeNull();
  video.dispatchEvent(new Event("error"));
  await passes(0);
  expect(outcome).toBe("failed");
});

it("counts a standstill from the start, not from before it", async () => {
  const waiting = vi.fn();
  const failed = vi.fn();
  engine.onWaiting(waiting);
  engine.onFailure(failed);
  end = 0.1;
  await plays(100, 0);
  // Nothing more for five seconds, then enough, and the sound takes a moment to go on.
  await passes(5950);
  end = 5;
  await passes(900);
  expect(outcome).toBe("started");
  await passes(100);
  await plays(1000);
  expect(waiting).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
});
