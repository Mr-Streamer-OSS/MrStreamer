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

export const titleDecoders: readonly Codec[] = supported(TITLE_PROBES);
