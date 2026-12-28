// What this window's player decodes. The main process converts every other codec before the
// stream reaches the player, so this list decides between playing a stream as it is and
// converting part of it.
import type { Codec } from "@mrstreamer/contracts/playback";

type Probe = readonly [Codec, string];

/**
 * MediaSource types that stand for each codec the player might decode. Interlaced H.264 is never
 * listed: Chromium decodes it without deinterlacing, so the main process converts it, deinterlaced.
 */
const PROBES: readonly Probe[] = [
  ["h264", 'video/mp4; codecs="avc1.640028"'],
  ["hevc", 'video/mp4; codecs="hvc1.1.6.L150.90"'],
  ["hevc-10bit", 'video/mp4; codecs="hvc1.2.4.L150.90"'],
  ["aac", 'audio/mp4; codecs="mp4a.40.2"'],
  ["mp3", "audio/mpeg"],
  ["ac3", 'audio/mp4; codecs="ac-3"'],
  ["eac3", 'audio/mp4; codecs="ec-3"'],
  ["opus", 'audio/mp4; codecs="opus"'],
];

const supported = (probes: readonly Probe[]): readonly Codec[] =>
  probes.flatMap(([codec, type]) =>
    typeof MediaSource !== "undefined" && MediaSource.isTypeSupported(type) ? [codec] : [],
  );

export const decoders: readonly Codec[] = supported(PROBES);

/**
 * What the player decodes from the fragmented MP4 movies and episodes arrive in. Unlike live
 * streams, MP3 needs its MP4 form here, which Chromium doesn't play: it becomes AAC.
 */
const TITLE_PROBES: readonly Probe[] = [
  ...PROBES.map((probe): Probe =>
    probe[0] === "mp3" ? ["mp3", 'audio/mp4; codecs="mp4a.6B"'] : probe,
  ),
  ["flac", 'audio/mp4; codecs="flac"'],
];

/**
 * VP9 and AV1 titles play as they are only where hardware decodes 4K of them at 60 frames. In
 * software Chromium drops frames, and it skips slower than the conversion does.
 */
const HARDWARE_PROBES: readonly Probe[] = [
  ["vp9", 'video/mp4; codecs="vp09.00.51.08"'],
  ["vp9-10bit", 'video/mp4; codecs="vp09.02.51.10"'],
  ["av1", 'video/mp4; codecs="av01.0.13M.08"'],
  ["av1-10bit", 'video/mp4; codecs="av01.0.13M.10"'],
];

const found: Codec[] = [...supported(TITLE_PROBES)];

// Chromium answers within milliseconds of the window's start, before a title can be opened. Until
// then, or without an answer, these pictures convert.
for (const [codec, contentType] of HARDWARE_PROBES) {
  const video = { contentType, width: 4096, height: 2160, bitrate: 60_000_000, framerate: 60 };

  void navigator.mediaCapabilities
    ?.decodingInfo({ type: "media-source", video })
    .then((answer) => {
      if (answer.supported && answer.smooth && answer.powerEfficient) found.push(codec);
    })
    .catch(() => {});
}

export const titleDecoders: readonly Codec[] = found;
