import { describe, expect, it } from "vitest";
import {
  RECONNECT_DELAYS_MS,
  SPEEDS,
  STABLE_PLAYBACK_MS,
  STALL_TIMEOUT_MS,
  START_TIMEOUT_MS,
} from "../src/playback.ts";

describe("what every player agrees on", () => {
  it("reconnects a Live stream after 1, 2, 4 and 8 seconds, earned back in 30", () => {
    expect(RECONNECT_DELAYS_MS).toEqual([1000, 2000, 4000, 8000]);
    expect(STABLE_PLAYBACK_MS).toBe(30_000);
  });

  it("gives a Live stream 20 seconds to start and 15 to move again", () => {
    expect(START_TIMEOUT_MS).toBe(20_000);
    expect(STALL_TIMEOUT_MS).toBe(15_000);
  });

  it("offers a title's speeds slowest first, its own among them", () => {
    expect(SPEEDS).toEqual([0.5, 0.75, 1, 1.25, 1.5, 2]);
  });
});
