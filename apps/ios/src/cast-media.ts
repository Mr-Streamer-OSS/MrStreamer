import type { Refusal } from "@mrstreamer/mobile/cast/playlist";

// The way a source goes to a TV from an iPhone. For playback.ts.

/** How a source goes to the TV: through a format session as HLS, as it is, or not at all. */
export type TvPath =
  | { readonly kind: "session" }
  | { readonly kind: "file"; readonly contentType: string }
  | { readonly kind: "hls" }
  | { readonly kind: "refused"; readonly refusal: Refusal };

const FILES: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/mp4",
};

/**
 * The way a source with `container` goes to a TV. A channel goes only as HLS; a title in Matroska
 * through a format session from its start, and an MP4 or MOV as it is, ranges and all.
 */
export function tvPath(container: string, live: boolean): TvPath {
  const type = container.toLowerCase();

  if (type === "m3u8") return { kind: "hls" };

  if (live) return { kind: "refused", refusal: "stream" };

  if (type === "mkv") return { kind: "session" };
  const file = FILES[type];

  return file ? { kind: "file", contentType: file } : { kind: "refused", refusal: "format" };
}
