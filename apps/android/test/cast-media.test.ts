import { expect, it } from "vitest";
import { tvPath } from "../src/cast/media.ts";

it("refuses Matroska, with no way to remux it", () => {
  expect(tvPath("MKV", false)).toEqual({ kind: "refused", refusal: "format" });
});

it("sends HLS as HLS, an MP4 or MOV as it is, and no other file", () => {
  expect(tvPath("m3u8", true)).toEqual({ kind: "hls" });
  expect(tvPath("m3u8", false)).toEqual({ kind: "hls" });

  for (const container of ["mp4", "m4v", "mov"])
    expect(tvPath(container, false)).toEqual({ kind: "file", contentType: "video/mp4" });

  expect(tvPath("avi", false)).toEqual({ kind: "refused", refusal: "format" });
});

it("refuses a channel that isn't HLS", () => {
  for (const container of ["ts", "mp4", "mkv"])
    expect(tvPath(container, true)).toEqual({ kind: "refused", refusal: "stream" });
});
