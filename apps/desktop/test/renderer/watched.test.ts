// @vitest-environment happy-dom
// A channel is saved as watched, which is what Recents lists, once it played for a second: played,
// not stood on screen. One the viewer zapped past isn't, nor one that froze.
import { ipc, SUBSCRIPTION } from "./support.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LiveChannel } from "@mrstreamer/contracts/library";
import { player } from "../../src/renderer/src/player/player.ts";

const channel = (id: string): LiveChannel => ({
  subscriptionId: SUBSCRIPTION,
  id,
  name: id,
  title: id,
  tags: [],
  number: null,
  logoUrl: null,
  categoryIds: [],
  catchupDays: null,
  variants: [{ id, name: id, tags: [], quality: null }],
});

const watched = () => ipc.argsOf("viewing.recordWatch").map(({ channel }) => channel.id);

beforeEach(() => {
  vi.useFakeTimers();
  ipc.reset();
  const timeline = { start: 0, end: 60_000, cursor: 60_000, expired: false };
  ipc.always("playback.timeline", timeline);
  ipc.always("playback.seekLive", timeline);
});

afterEach(() => {
  player.reset();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

/** The picture moves for `ms`, as that of a stream that plays. */
async function plays(ms: number): Promise<void> {
  for (let at = 0; at < ms; at += 50) {
    player.element.currentTime += 0.05;
    await vi.advanceTimersByTimeAsync(50);
  }
}

/** Opens `id` and has its picture move for under half a second, by when the player shows it. */
async function shows(id: string): Promise<void> {
  const opened = ipc.hold("playback.open");
  // Chromium's clock starts over with each stream.
  player.element.currentTime = 0;
  player.play(channel(id));
  await vi.waitFor(() => expect(ipc.argsOf("playback.open").at(-1)?.channel.id).toBe(id));
  opened.resolve({
    sessionId: id,
    channel: { subscriptionId: SUBSCRIPTION, id },
    url: `http://127.0.0.1/stream/${id}`,
    format: "hls",
  });
  await vi.waitFor(() => expect(player.element.src).toBe(`http://127.0.0.1/stream/${id}`));
  await vi.advanceTimersByTimeAsync(600);
  await plays(400);
  expect(player.state().phase.kind).toBe("playing");
}

it("saves a channel that played for a second, also when the viewer leaves right then", async () => {
  await shows("a");
  await plays(550);
  expect(watched()).toEqual([]);
  await plays(100);
  player.stop();
  expect(watched()).toEqual(["a"]);
});

it("saves it while it goes on playing, and never twice", async () => {
  await shows("a");
  await plays(1500);
  expect(watched()).toEqual(["a"]);
  await plays(3000);
  player.stop();
  expect(watched()).toEqual(["a"]);
});

it("saves none the viewer zapped past, stopped or left before that", async () => {
  await shows("a");
  await shows("b");
  player.stop();
  await shows("c");
  player.reset();
  await vi.advanceTimersByTimeAsync(5000);
  expect(watched()).toEqual([]);
});

it("doesn't save one that froze, however long it stands on screen", async () => {
  await shows("a");
  await vi.advanceTimersByTimeAsync(4000);
  player.stop();
  expect(watched()).toEqual([]);
});

it("saves one paused right after its first second", async () => {
  await shows("a");
  await plays(650);
  player.pause();
  expect(watched()).toEqual(["a"]);
});

it("counts on after a pause, and looks at nothing meanwhile", async () => {
  await shows("a");
  await plays(300);
  player.pause();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(5000);
  expect(watched()).toEqual([]);
  player.element.currentTime = 0;
  player.resume();
  await vi.waitFor(() => expect(player.element.src).toContain("/stream/a"));
  await plays(400);
  player.stop();
  expect(watched()).toEqual(["a"]);
});
