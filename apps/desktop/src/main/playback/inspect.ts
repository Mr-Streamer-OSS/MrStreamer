// Reads the start of an MPEG-TS stream to learn which tracks it carries, before any byte reaches
// the player. The program tables name each track's format, language and, for teletext and DVB
// subtitles, their pages; for MPEG audio, H.264, HEVC and AAC the first frame header adds what the
// tables leave open: MP2 or MP3, H.264 field capability, HEVC bit depth, the channel layout.
import { CODECS, H264_CODECS, type Codec } from "@mrstreamer/contracts/playback";
import { bitReader, unescape } from "@mrstreamer/core/bitstream";

const PACKET = 188;
const SYNC = 0x47;

interface Track {
  readonly pid: number;
  readonly codec: Codec | "unknown";
}

interface AudioStream extends Track {
  /** ISO 639-2 code from the program table, or null. */
  readonly language: string | null;
  /** Describes the picture for viewers who can't see it. */
  readonly description: boolean;
}

/** A teletext subtitle page, or the pictures of a DVB subtitle page. */
interface SubtitleStream {
  readonly pid: number;
  readonly format: "teletext" | "picture";
  /** Teletext: the page, 888. DVB: the composition page. */
  readonly page: number;
  readonly language: string | null;
  readonly hearingImpaired: boolean;
}

/** The tracks of the first program, in the order its table lists them. */
export interface StreamLayout {
  /** The pid of the program table, which names the tracks. */
  readonly programPid: number;
  /** The current program clock, which can move to another PID at an HLS epoch. */
  readonly pcrPid?: number;
  readonly video: Track | null;
  readonly audio: readonly AudioStream[];
  readonly subtitles: readonly SubtitleStream[];
}

/** A track whose codec needs a look at its first frame. */
type Pending = "mpeg-audio" | "h264" | "hevc" | "aac";

/** The codecs a pending track can turn out to be. */
const CANDIDATES: Record<Pending, readonly Codec[]> = {
  "mpeg-audio": ["mp2", "mp3"],
  h264: CODECS.filter((codec) => H264_CODECS.has(codec)),
  hevc: ["hevc", "hevc-10bit"],
  aac: ["aac", "aac-pce"],
};

/** The tracks so far. `open` lists what each still undetermined track may turn out to be. */
export interface Inspection {
  /** PMT identity, unchanged by packet-dependent codec refinements. */
  readonly signature: string;
  readonly layout: StreamLayout;
  readonly open: readonly (readonly Codec[])[];
}

/**
 * Feed chunks from the start of a stream. Once the program table has arrived, `push` returns the
 * tracks, and `open` lists the ones whose first frame has not shown its exact codec yet; the
 * layout assumes `fallback`'s variant for those. Null means no table yet, and
 * `notTransportStream` tells when the data is something else, such as a raw radio stream.
 */
export function createInspector() {
  let carry = new Uint8Array(0);
  /** Bytes seen before the packet boundaries were found. */
  let unaligned = 0;
  let aligned = false;
  let pmtPid: number | null = null;
  let table: ProgramTable | null = null;
  /** Payload collected from the first PES packet of each pending track. */
  const payloads = new Map<number, Uint8Array>();
  const videos = new Map<number, ReturnType<typeof videoInspector>>();

  function inspection(): Inspection | null {
    if (!table || pmtPid === null) return null;

    return buildInspection(pmtPid, table);
  }

  function packet(bytes: Uint8Array): void {
    const pid = ((bytes[1]! & 0x1f) << 8) | bytes[2]!;
    const start = (bytes[1]! & 0x40) !== 0;
    const adaptation = (bytes[3]! >> 4) & 0x03;
    let offset = 4;

    if (adaptation === 2) return;

    if (adaptation === 3) offset += 1 + bytes[4]!;

    if (offset >= PACKET) return;
    const payload = bytes.subarray(offset);

    if (pid === 0 && start && pmtPid === null) pmtPid = parsePat(payload);
    else if (pid === pmtPid && start && table === null) table = parsePmt(payload);
    else if (table) {
      const track = table.tracks.find((entry) => entry.pid === pid);

      if (!track?.pending) return;
      let codec: Codec | null;
      let exhausted: boolean;

      if (track.pending === "h264" || track.pending === "hevc") {
        let scanner = videos.get(pid);

        if (!scanner) {
          if (!start) return;
          scanner = videoInspector(track.pending);
          videos.set(pid, scanner);
        }

        codec = scanner.push(payload, start);
        exhausted = scanner.bytes >= 1024 * 1024;
      } else {
        const collected = payloads.get(pid);

        if (!collected && !start) return;
        const joined = collected ? concat(collected, payload) : payload;
        payloads.set(pid, joined);
        codec = examine(track.pending, pesData(joined));
        exhausted = joined.length > 64 * 1024;
      }

      if (codec || exhausted) {
        track.codec = codec ?? fallback(track.pending);
        track.pending = null;
        payloads.delete(pid);
        videos.delete(pid);
      }
    }
  }

  return {
    push(chunk: Uint8Array): Inspection | null {
      const data = carry.length ? concat(carry, chunk) : chunk;
      let offset = align(data);

      if (offset < 0) {
        // Too little data to find the packet boundaries yet: keep the tail for the next chunk.
        unaligned += chunk.length;
        carry = data.subarray(Math.max(0, data.length - 3 * PACKET)).slice();

        return null;
      }

      aligned = true;

      while (offset + PACKET <= data.length) {
        if (data[offset] !== SYNC) {
          const next = align(data.subarray(offset));

          if (next < 0) break;
          offset += next;
          continue;
        }

        packet(data.subarray(offset, offset + PACKET));
        offset += PACKET;
      }

      carry = data.subarray(offset).slice();

      return inspection();
    },
    /** True once enough data has passed to be sure it is not MPEG-TS, such as a radio stream. */
    get notTransportStream(): boolean {
      return !aligned && unaligned > 32 * 1024;
    },
  };
}

/**
 * Reads PAT and PMT from aligned 188-byte MPEG-TS packets, returning the declared program table
 * without waiting for stream alignment or refining codecs from elementary-stream frames.
 */
export function createTableInspector() {
  let pmtPid: number | null = null;
  let parsed = false;
  let lastPmtPid: number | null = null;
  let lastSection: Uint8Array | null = null;
  let lastInspection: Inspection | null = null;

  return {
    reset(): void {
      pmtPid = null;
      parsed = false;
    },
    pushPacket(data: Uint8Array, offset = 0): Inspection | null {
      if (parsed) return null;
      const b1 = data[offset + 1]!;

      if ((b1 & 0x40) === 0) return null;
      const pid = ((b1 & 0x1f) << 8) | data[offset + 2]!;

      if (pid !== 0 && pid !== pmtPid) return null;
      const adaptation = (data[offset + 3]! >> 4) & 0x03;

      if (adaptation === 0 || adaptation === 2) return null;
      const payloadOffset = adaptation === 3 ? 5 + data[offset + 4]! : 4;

      if (payloadOffset >= PACKET) return null;
      const payload = data.subarray(offset + payloadOffset, offset + PACKET);

      if (pid === 0 && pmtPid === null) {
        pmtPid = parsePat(payload);

        return null;
      }

      if (pid === pmtPid) {
        const raw = pmtSection(payload);

        if (!raw) return null;

        if (pmtPid === lastPmtPid && lastSection !== null && bytesEqual(raw, lastSection)) {
          parsed = true;

          return lastInspection;
        }

        const inspected = buildInspection(pmtPid, parsePmtSection(raw));
        parsed = true;
        lastPmtPid = pmtPid;
        // A Buffer slice aliases the recording scanner's reusable read buffer.
        lastSection = new Uint8Array(raw);
        lastInspection = inspected;

        return inspected;
      }

      return null;
    },
  };
}

function buildInspection(pmtPid: number, table: ProgramTable): Inspection {
  const settled = (track: TableTrack) => ({
    pid: track.pid,
    codec: track.pending ? fallback(track.pending) : track.codec,
  });

  const video = table.tracks.find((track) => track.kind === "video");

  return {
    signature: table.signature,
    layout: {
      programPid: pmtPid,
      pcrPid: table.pcrPid,
      video: video ? settled(video) : null,
      audio: table.tracks
        .filter((track) => track.kind === "audio")
        .map((track) => ({
          ...settled(track),
          language: track.language,
          description: track.description,
        })),
      subtitles: table.subtitles,
    },
    open: table.tracks.flatMap((track) => (track.pending ? [CANDIDATES[track.pending]] : [])),
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;

  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;

  return true;
}

/** Scan each elementary byte once, retaining only a bounded sequence header and split PES header. */
function videoInspector(kind: "h264" | "hevc") {
  let bytes = 0;
  let zeros = 0;
  let header = false;
  let nal: number[] = [];
  let pes: number[] | null = null;

  return {
    get bytes() {
      return bytes;
    },
    push(payload: Uint8Array, start: boolean): Codec | null {
      if (start) pes = [];

      for (const byte of payload) {
        if (++bytes > 1024 * 1024) break;

        if (pes) {
          pes.push(byte);

          if (pes.length >= 9 && pes.length >= 9 + pes[8]!) pes = null;
          continue;
        }

        if (byte === 1 && zeros >= 2) {
          const codec = nal.length ? examine(kind, Uint8Array.from([0, 0, 1, ...nal])) : null;

          if (codec) return codec;
          header = true;
          nal = [];
          zeros = 0;
          continue;
        }

        // Hold zeros until a nonzero byte distinguishes payload from the next start code.
        // Otherwise a truncated SPS can consume delimiter zeros as missing header bits.
        if (byte === 0) {
          zeros++;
          continue;
        }

        if (nal.length > 0)
          while (zeros > 0 && nal.length < 1024) {
            nal.push(0);
            zeros--;
          }

        zeros = 0;

        if (header) {
          header = false;
          const target = kind === "h264" ? (byte & 31) === 7 : ((byte >> 1) & 63) === 33;

          if (target) nal.push(byte);
        } else if (nal.length > 0 && nal.length < 1024) nal.push(byte);
      }

      if (nal.length === 0) return null;

      // A 1 KB cap bounds malformed scaling lists; a later SPS can still settle the track.
      return examine(kind, Uint8Array.from([0, 0, 1, ...nal]));
    },
  };
}

/** Offset of the first byte that starts three consecutive packets, or -1. */
function align(data: Uint8Array): number {
  for (let offset = 0; offset + 2 * PACKET < data.length; offset++) {
    if (
      data[offset] === SYNC &&
      data[offset + PACKET] === SYNC &&
      data[offset + 2 * PACKET] === SYNC
    ) {
      return offset;
    }
  }

  return -1;
}

/** The PMT pid of the first program in a PAT section. */
function parsePat(payload: Uint8Array): number | null {
  const section = payload.subarray(1 + payload[0]!);

  if (section[0] !== 0x00) return null;
  const length = ((section[1]! & 0x0f) << 8) | section[2]!;
  const end = Math.min(3 + length - 4, section.length);

  for (let offset = 8; offset + 4 <= end; offset += 4) {
    const program = (section[offset]! << 8) | section[offset + 1]!;

    if (program !== 0) return ((section[offset + 2]! & 0x1f) << 8) | section[offset + 3]!;
  }

  return null;
}

interface TableTrack {
  readonly streamType: number;
  readonly pid: number;
  readonly kind: "video" | "audio";
  codec: Codec | "unknown";
  pending: Pending | null;
  readonly language: string | null;
  readonly description: boolean;
}

interface ProgramTable {
  readonly signature: string;
  readonly pcrPid: number;
  readonly tracks: TableTrack[];
  readonly subtitles: readonly SubtitleStream[];
}

function pmtSection(payload: Uint8Array): Uint8Array | null {
  if (payload.length === 0) return null;
  const startAt = 1 + payload[0]!;

  if (startAt + 12 > payload.length || payload[startAt] !== 0x02) return null;
  const length = ((payload[startAt + 1]! & 0x0f) << 8) | payload[startAt + 2]!;

  if (length < 9) return null;

  return payload.subarray(startAt, Math.min(startAt + 3 + length, payload.length));
}

function parsePmtSection(section: Uint8Array): ProgramTable {
  const length = ((section[1]! & 0x0f) << 8) | section[2]!;
  const end = Math.min(Math.max(12, 3 + length - 4), section.length);
  const programInfo = ((section[10]! & 0x0f) << 8) | section[11]!;
  const tracks: TableTrack[] = [];
  const subtitles: SubtitleStream[] = [];

  for (let offset = 12 + programInfo; offset + 5 <= end;) {
    const type = section[offset]!;
    const pid = ((section[offset + 1]! & 0x1f) << 8) | section[offset + 2]!;
    const infoLength = ((section[offset + 3]! & 0x0f) << 8) | section[offset + 4]!;
    const descriptors = section.subarray(offset + 5, Math.min(offset + 5 + infoLength, end));
    offset += 5 + infoLength;
    const pages = type === 0x06 ? subtitlePages(pid, descriptors) : [];

    if (pages.length > 0) {
      subtitles.push(...pages);
      continue;
    }

    const entry = classify(type, descriptors);

    if (entry) tracks.push({ pid, streamType: type, ...entry, ...audioFacts(descriptors) });
  }

  const pcrPid = ((section[8]! & 0x1f) << 8) | section[9]!;

  return {
    tracks,
    subtitles,
    pcrPid,
    // Capture declared types/descriptors before frame headers refine the mutable tracks.
    signature: JSON.stringify({ tracks, subtitles, pcrPid }),
  };
}

function parsePmt(payload: Uint8Array): ProgramTable | null {
  const section = pmtSection(payload);

  return section ? parsePmtSection(section) : null;
}

/** The language and purpose a track's descriptors give it. */
function audioFacts(descriptors: Uint8Array): { language: string | null; description: boolean } {
  let language: string | null = null;
  let description = false;

  for (const [tag, body] of descriptorsOf(descriptors)) {
    // ISO 639 language, then the audio type: 3 is commentary for viewers who can't see.
    if (tag === 0x0a && body.length >= 4) {
      language = code(body.subarray(0, 3));
      description ||= body[3] === 0x03;
    }

    // DVB's supplementary audio descriptor: an editorial classification of 1 is a description.
    if (tag === 0x7f && body[0] === 0x06 && body.length >= 2) {
      description ||= ((body[1]! >> 2) & 0x1f) === 0x01;

      if (body[1]! & 0x01 && body.length >= 5) language = code(body.subarray(2, 5));
    }
  }

  return { language, description };
}

/** Teletext subtitle pages and DVB subtitle pages a private data track describes. */
function subtitlePages(pid: number, descriptors: Uint8Array): SubtitleStream[] {
  const pages: SubtitleStream[] = [];

  for (const [tag, body] of descriptorsOf(descriptors)) {
    // Teletext, or VBI teletext: language, type and magazine, page. Types 2 and 5 are subtitles,
    // 5 for viewers who are hard of hearing.
    if (tag === 0x56 || tag === 0x46) {
      for (let entry = 0; entry + 5 <= body.length; entry += 5) {
        const kind = body[entry + 3]! >> 3;

        if (kind !== 0x02 && kind !== 0x05) continue;
        const magazine = body[entry + 3]! & 0x07 || 8;
        const page = magazine * 100 + Number(body[entry + 4]!.toString(16));

        if (!Number.isInteger(page)) continue;
        pages.push({
          pid,
          format: "teletext",
          page,
          language: code(body.subarray(entry, entry + 3)),
          hearingImpaired: kind === 0x05,
        });
      }
    }

    // DVB subtitles: language, type, composition page, ancillary page. Types 0x20 to 0x24 are
    // for viewers who are hard of hearing.
    if (tag === 0x59) {
      for (let entry = 0; entry + 8 <= body.length; entry += 8) {
        const kind = body[entry + 3]!;
        pages.push({
          pid,
          format: "picture",
          page: (body[entry + 4]! << 8) | body[entry + 5]!,
          language: code(body.subarray(entry, entry + 3)),
          hearingImpaired: kind >= 0x20 && kind <= 0x24,
        });
      }
    }
  }

  return pages;
}

/** Each descriptor's tag and body. */
function* descriptorsOf(descriptors: Uint8Array): Generator<readonly [number, Uint8Array]> {
  for (let offset = 0; offset + 2 <= descriptors.length; offset += 2 + descriptors[offset + 1]!) {
    yield [
      descriptors[offset]!,
      descriptors.subarray(offset + 2, offset + 2 + descriptors[offset + 1]!),
    ];
  }
}

/** A three-letter language code, or null for one that isn't letters. */
function code(bytes: Uint8Array): string | null {
  const text = String.fromCharCode(...bytes).toLowerCase();

  return /^[a-z]{3}$/.test(text) ? text : null;
}

/** What a PMT entry is, from its stream type and descriptors. Subtitles and data are skipped. */
function classify(
  type: number,
  descriptors: Uint8Array,
): { kind: "video" | "audio"; codec: Codec | "unknown"; pending: Pending | null } | null {
  switch (type) {
    case 0x01:
    case 0x02:
      return { kind: "video", codec: "mpeg2", pending: null };
    case 0x1b:
      return { kind: "video", codec: "unknown", pending: "h264" };
    case 0x24:
      return { kind: "video", codec: "unknown", pending: "hevc" };
    case 0x10:
    case 0xea:
      return { kind: "video", codec: "unknown", pending: null };
    case 0x03:
    case 0x04:
      return { kind: "audio", codec: "unknown", pending: "mpeg-audio" };
    case 0x0f:
      return { kind: "audio", codec: "unknown", pending: "aac" };
    case 0x11:
      return { kind: "audio", codec: "aac-latm", pending: null };
    case 0x81:
      return { kind: "audio", codec: "ac3", pending: null };
    case 0x87:
      return { kind: "audio", codec: "eac3", pending: null };
    case 0x82:
    case 0x85:
    case 0x8a:
      return { kind: "audio", codec: "dts", pending: null };
    case 0x06: {
      const codec = privateCodec(descriptors);

      return codec ? { kind: "audio", codec, pending: null } : null;
    }

    default:
      return null;
  }
}

/** DVB carries AC-3, E-AC-3, DTS and Opus as private data, named by a descriptor. */
function privateCodec(descriptors: Uint8Array): Codec | null {
  for (let offset = 0; offset + 2 <= descriptors.length; offset += 2 + descriptors[offset + 1]!) {
    const tag = descriptors[offset]!;

    if (tag === 0x6a) return "ac3";

    if (tag === 0x7a) return "eac3";

    if (tag === 0x7b) return "dts";

    if (tag === 0x05) {
      const id = String.fromCharCode(...descriptors.subarray(offset + 2, offset + 6));

      if (id === "AC-3") return "ac3";

      if (id === "EAC3") return "eac3";

      if (id.startsWith("DTS")) return "dts";

      if (id === "Opus") return "opus";
    }
  }

  return null;
}

/** The elementary stream bytes of a PES packet, or empty when its header is incomplete. */
function pesData(pes: Uint8Array): Uint8Array {
  if (pes.length < 9 || pes[0] !== 0 || pes[1] !== 0 || pes[2] !== 1) return new Uint8Array(0);

  return pes.subarray(9 + pes[8]!);
}

/** The codec a first frame reveals, or null when the data does not show it yet. */
function examine(pending: Pending, data: Uint8Array): Codec | null {
  switch (pending) {
    case "mpeg-audio":
      for (let i = 0; i + 1 < data.length; i++) {
        if (data[i] === 0xff && (data[i + 1]! & 0xe0) === 0xe0) {
          const layer = (data[i + 1]! >> 1) & 0x03;

          if (layer === 1) return "mp3";

          if (layer !== 0) return "mp2";
        }
      }

      return null;
    case "aac":
      for (let i = 0; i + 3 < data.length; i++) {
        if (data[i] === 0xff && (data[i + 1]! & 0xf6) === 0xf0) {
          // An ADTS channel configuration of 0 leaves the layout to an in-band element that
          // browsers do not read.
          const channels = ((data[i + 2]! & 0x01) << 2) | (data[i + 3]! >> 6);

          return channels === 0 ? "aac-pce" : "aac";
        }
      }

      return null;
    case "h264":
      for (const nal of nalUnits(data)) {
        if ((nal[0]! & 0x1f) === 7) {
          const fields = allowsFields(nal);

          if (fields !== null) return fields ? "h264-interlaced" : "h264";
        }
      }

      return null;
    case "hevc":
      for (const nal of nalUnits(data)) {
        if (((nal[0]! >> 1) & 0x3f) === 33 && nal.length > 3) {
          const profile = nal[3]! & 0x1f;

          return profile === 1 || profile === 3 ? "hevc" : "hevc-10bit";
        }
      }

      return null;
  }
}

/**
 * When a track's first frame never shows up, assume the variant that needs the most help. H.264 is
 * the exception: taken for progressive, an interlaced picture plays as it always did, combed;
 * taken for interlaced, a progressive one would be re-encoded for nothing.
 */
function fallback(pending: Pending): Codec {
  switch (pending) {
    case "mpeg-audio":
      return "mp2";
    case "h264":
      return "h264";
    case "aac":
      return "aac";
    case "hevc":
      return "hevc-10bit";
  }
}

/** H.264 profiles whose sequence parameter set carries chroma format, bit depths and scaling lists. */
const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

/**
 * Whether an H.264 sequence parameter set allows field pictures, its frame_mbs_only_flag 0, read
 * as section 7.3.2.1.1 of the specification lays it out. Null when the NAL unit is cut short.
 */
function allowsFields(nal: Uint8Array): boolean | null {
  const sps = bitReader(unescape(nal.subarray(1)));
  const profile = sps.bits(8);
  // Constraint flags and level, then seq_parameter_set_id.
  sps.bits(16);
  sps.ue();

  if (HIGH_PROFILES.has(profile)) {
    const chroma = sps.ue();

    if (chroma === 3) sps.bits(1);
    // Luma and chroma bit depths, and the lossless flag.
    sps.ue();
    sps.ue();
    sps.bits(1);

    if (sps.bits(1)) {
      for (let list = 0; list < (chroma === 3 ? 12 : 8) && !sps.overrun; list++) {
        if (!sps.bits(1)) continue;
        let last = 8;
        let next = 8;

        for (let entry = 0; entry < (list < 6 ? 16 : 64) && next !== 0; entry++) {
          next = (last + sps.se() + 256) % 256;
          last = next === 0 ? last : next;
        }
      }
    }
  }

  // log2_max_frame_num_minus4, then the picture order count type and what it brings.
  sps.ue();
  const order = sps.ue();

  if (order === 0) sps.ue();

  if (order === 1) {
    sps.bits(1);
    sps.se();
    sps.se();

    for (let cycle = sps.ue(); cycle > 0 && !sps.overrun; cycle--) sps.se();
  }

  // max_num_ref_frames, gaps allowed, width and height in macroblocks.
  sps.ue();
  sps.bits(1);
  sps.ue();
  sps.ue();
  const frameOnly = sps.bits(1);

  return sps.overrun ? null : frameOnly === 0;
}

/** NAL units in Annex B data, each starting at its header byte. */
function* nalUnits(data: Uint8Array): Generator<Uint8Array> {
  let start = -1;

  for (let i = 0; i + 2 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      if (start >= 0) yield data.subarray(start, i);
      start = i + 3;
      i += 2;
    }
  }

  if (start >= 0 && start < data.length) yield data.subarray(start);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const joined = new Uint8Array(a.length + b.length);
  joined.set(a);
  joined.set(b, a.length);

  return joined;
}
