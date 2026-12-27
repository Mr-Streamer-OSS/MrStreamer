import { expect, it } from "vitest";
import {
  SUBTITLE_FRAME_RATES,
  SUBTITLE_TIMING_STEPS,
  SubtitleTiming,
} from "../src/online-subtitles.ts";

it("steps a subtitle a second or a tenth, earlier first", () => {
  expect(SUBTITLE_TIMING_STEPS).toEqual([-1, -0.1, 0.1, 1]);
});

it("converts between each pair of frame rates by subtitle fps over video fps", () => {
  expect(SUBTITLE_FRAME_RATES).toEqual([
    { label: "23.976 → 24 fps", speed: 24000 / 1001 / 24 },
    { label: "23.976 → 25 fps", speed: 24000 / 1001 / 25 },
    { label: "24 → 23.976 fps", speed: 24 / (24000 / 1001) },
    { label: "24 → 25 fps", speed: 24 / 25 },
    { label: "25 → 23.976 fps", speed: 25 / (24000 / 1001) },
    { label: "25 → 24 fps", speed: 25 / 24 },
  ]);
});

it("offers only conversions a saved timing accepts", () => {
  for (const { speed } of SUBTITLE_FRAME_RATES)
    expect(SubtitleTiming().allows({ offset: 0, speed })).toBe(true);
});
