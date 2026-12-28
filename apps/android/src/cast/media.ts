import type { Refusal } from "@mrstreamer/mobile/cast/playlist";

// The way a source goes to a TV from an Android phone. For the player's output.

/** How a source goes to the TV: as HLS, as a file it reads in ranges, or not at all. */
export type TvPath =
  | { readonly kind: "file"; readonly contentType: string }
  | { readonly kind: "hls" }
  | { readonly kind: "refused"; readonly refusal: Refusal };

const FILES: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/mp4",
};

/**
 * The way a source with `container` goes to a TV. A channel goes only as HLS; an MP4 or MOV goes as it is, ranges and all. Android has no remux route.
 */
export function tvPath(container: string, live: boolean): TvPath {
  const type = container.toLowerCase();

  if (type === "m3u8") return { kind: "hls" };

  if (live) return { kind: "refused", refusal: "stream" };

  const file = FILES[type];

  return file ? { kind: "file", contentType: file } : { kind: "refused", refusal: "format" };
}
