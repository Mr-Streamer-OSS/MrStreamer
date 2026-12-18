// Shifts MPEG-TS video and private-data/subtitle PES timestamps forward by +advanceMs so sound
// arrives earlier relative to the picture without subtracting across 0 (which wraps 33-bit PTS to
// ~95,443 s on streams starting near 0, such as converted streams with -muxdelay 0). Audio PES and
// PCR are left untouched; mpegts.js rebases its timeline against the earliest track so shifted
// video and subtitle/teletext/caption private data stay locked together while audio plays earlier.
import { CAPTION_PID } from "./caption-stream.ts";

const PACKET = 188;
const SYNC = 0x47;
const PTS_WRAP = 2 ** 33;

/** Elementary stream types carrying video pictures in MPEG-TS PMTs. */
const VIDEO_TYPES = new Set([0x01, 0x02, 0x10, 0x1b, 0x24]);

/** DVB descriptors inside stream_type 0x06 that identify teletext or DVB subtitles. */
const SUBTITLE_DESCRIPTORS = new Set([0x46, 0x56, 0x59]);

/** Registration fourCCs inside stream_type 0x06 that identify copied closed captions. */
const CAPTION_REGISTRATIONS = new Set(["CC08"]);

/** PES stream_ids that do not carry the standard optional MPEG-2 PES header. */
const NO_OPTIONAL_HEADER = new Set([0xbc, 0xbe, 0xbf, 0xf0, 0xf1, 0xf2, 0xf8, 0xff]);

export interface InitialShiftPids {
  readonly programPid?: number;
  readonly video?: readonly number[];
  readonly privateData?: readonly number[];
}

/**
 * A streaming 188-byte MPEG-TS filter that adds `+advanceMs` (in 90 kHz ticks, mod 2^33) to video
 * and subtitle/private-data PES PTS/DTS. Never mutates input chunks; allocates a copy only when
 * rewriting packets.
 */
export function createTimestampShift(advanceMs: number, initial?: InitialShiftPids) {
  const ticks = advanceMs > 0 ? Math.round(advanceMs * 90) : 0;
  let carry = new Uint8Array(0);
  const pinnedProgramPid = initial?.programPid ?? null;
  let programPid: number | null = pinnedProgramPid;
  let videoPids = new Set<number>(initial?.video);
  let privatePids = new Set<number>([CAPTION_PID, ...(initial?.privateData ?? [])]);

  return {
    push(chunk: Uint8Array): Uint8Array {
      if (ticks === 0 || chunk.length === 0) return chunk;

      const data = carry.length > 0 ? concat(carry, chunk) : chunk;
      let start = 0;

      while (start < data.length) {
        if (
          data[start] === SYNC &&
          (start + PACKET >= data.length || data[start + PACKET] === SYNC)
        )
          break;
        start++;
      }

      const whole = Math.floor((data.length - start) / PACKET) * PACKET;
      const end = start + whole;
      carry = new Uint8Array(data.subarray(end));

      // An unknown stream may be raw radio. Preserve bytes before sync so the player can
      // detect the format and fall back to native playback.
      const bytes = data.subarray(0, end);

      let out: Uint8Array | null = null;

      const ensureCopy = () => {
        out ??= new Uint8Array(bytes);

        return out;
      };

      for (let offset = start; offset < end; offset += PACKET) {
        if (data[offset] !== SYNC) continue;
        const pusi = (data[offset + 1]! & 0x40) !== 0;

        if (!pusi) continue;
        const pid = ((data[offset + 1]! & 0x1f) << 8) | data[offset + 2]!;
        const pStart = payloadStart(data, offset);

        if (pStart < 0) continue;

        if (pid === 0) {
          if (pinnedProgramPid === null) {
            programPid = parsePat(data, pStart, offset + PACKET) ?? programPid;
          }

          continue;
        }

        if (programPid !== null && pid === programPid) {
          const parsed = parsePmt(data, pStart, offset + PACKET);

          if (parsed) {
            videoPids = parsed.videoPids;
            privatePids = parsed.privatePids;
            privatePids.add(CAPTION_PID);
          }

          continue;
        }

        if (!videoPids.has(pid) && !privatePids.has(pid)) continue;
        const packetEnd = offset + PACKET;

        if (pStart + 14 > packetEnd) continue;

        if (data[pStart] !== 0 || data[pStart + 1] !== 0 || data[pStart + 2] !== 1) continue;

        if (NO_OPTIONAL_HEADER.has(data[pStart + 3]!)) continue;

        if ((data[pStart + 6]! & 0xc0) !== 0x80) continue;
        const flags = (data[pStart + 7]! >> 6) & 0x03;
        const headerLen = data[pStart + 8]!;

        if (flags === 2 && headerLen >= 5 && pStart + 14 <= packetEnd) {
          const copy = ensureCopy();
          write33(copy, pStart + 9, read33(copy, pStart + 9) + ticks, 0x2);
        } else if (flags === 3 && headerLen >= 10 && pStart + 19 <= packetEnd) {
          const copy = ensureCopy();
          write33(copy, pStart + 9, read33(copy, pStart + 9) + ticks, 0x3);
          write33(copy, pStart + 14, read33(copy, pStart + 14) + ticks, 0x1);
        }
      }

      return out ?? bytes;
    },
  };
}

function payloadStart(buf: Uint8Array, offset: number): number {
  const afc = (buf[offset + 3]! >> 4) & 0x03;

  if (afc === 0 || afc === 2) return -1;
  const start = afc === 3 ? offset + 5 + buf[offset + 4]! : offset + 4;

  return start < offset + PACKET ? start : -1;
}

function read33(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset]! >> 1) & 0x07) * 2 ** 30 +
    (buf[offset + 1]! << 22) +
    ((buf[offset + 2]! >> 1) << 15) +
    (buf[offset + 3]! << 7) +
    (buf[offset + 4]! >> 1)
  );
}

function write33(buf: Uint8Array, offset: number, value: number, prefixNibble: number): void {
  const wrapped = ((value % PTS_WRAP) + PTS_WRAP) % PTS_WRAP;
  const high = Math.floor(wrapped / 2 ** 30) & 0x07;
  const low = wrapped % 2 ** 30;
  buf[offset] = (prefixNibble << 4) | (high << 1) | 1;
  buf[offset + 1] = (low >>> 22) & 0xff;
  buf[offset + 2] = ((low >>> 14) & 0xfe) | 1;
  buf[offset + 3] = (low >>> 7) & 0xff;
  buf[offset + 4] = ((low << 1) & 0xfe) | 1;
}

function parsePat(buf: Uint8Array, pStart: number, end: number): number | null {
  if (pStart >= end) return null;
  const sec = pStart + 1 + buf[pStart]!;

  if (sec + 8 > end || buf[sec] !== 0x00) return null;
  const length = ((buf[sec + 1]! & 0x0f) << 8) | buf[sec + 2]!;
  const secEnd = Math.min(end, sec + 3 + length - 4);

  for (let offset = sec + 8; offset + 4 <= secEnd; offset += 4) {
    const program = (buf[offset]! << 8) | buf[offset + 1]!;

    if (program !== 0) return ((buf[offset + 2]! & 0x1f) << 8) | buf[offset + 3]!;
  }

  return null;
}

function parsePmt(
  buf: Uint8Array,
  pStart: number,
  end: number,
): { readonly videoPids: Set<number>; readonly privatePids: Set<number> } | null {
  if (pStart >= end) return null;
  const sec = pStart + 1 + buf[pStart]!;

  if (sec + 12 > end || buf[sec] !== 0x02) return null;
  const length = ((buf[sec + 1]! & 0x0f) << 8) | buf[sec + 2]!;

  if (sec + 3 + length > end) return null;
  const secEnd = sec + 3 + length - 4;
  const progInfoLen = ((buf[sec + 10]! & 0x0f) << 8) | buf[sec + 11]!;
  const videoPids = new Set<number>();
  const privatePids = new Set<number>();

  for (let offset = sec + 12 + progInfoLen; offset + 5 <= secEnd;) {
    const streamType = buf[offset]!;
    const pid = ((buf[offset + 1]! & 0x1f) << 8) | buf[offset + 2]!;
    const esLen = ((buf[offset + 3]! & 0x0f) << 8) | buf[offset + 4]!;
    const descEnd = Math.min(secEnd, offset + 5 + esLen);

    if (VIDEO_TYPES.has(streamType)) {
      videoPids.add(pid);
    } else if (streamType === 0x06 && isPrivateSubtitle(buf, offset + 5, descEnd)) {
      privatePids.add(pid);
    }

    offset += 5 + esLen;
  }

  return { videoPids, privatePids };
}

function isPrivateSubtitle(buf: Uint8Array, start: number, end: number): boolean {
  for (let offset = start; offset + 2 <= end;) {
    const tag = buf[offset]!;
    const len = buf[offset + 1]!;

    if (SUBTITLE_DESCRIPTORS.has(tag)) return true;

    if (tag === 0x05 && len >= 4 && offset + 6 <= end) {
      const fourCC = String.fromCharCode(
        buf[offset + 2]!,
        buf[offset + 3]!,
        buf[offset + 4]!,
        buf[offset + 5]!,
      );

      if (CAPTION_REGISTRATIONS.has(fourCC)) return true;
    }

    offset += 2 + len;
  }

  return false;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const joined = new Uint8Array(a.length + b.length);
  joined.set(a);
  joined.set(b, a.length);

  return joined;
}
