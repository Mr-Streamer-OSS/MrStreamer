import { describe, expect, it } from "vitest";
import { oddParity } from "@mrstreamer/core/bitstream";
import { captionDecoder } from "@mrstreamer/core/subtitles/captions";
import { pesReader } from "@mrstreamer/core/subtitles/transport";
import { CAPTION_PID, createCaptionCopy } from "../src/main/playback/caption-stream.ts";
import { crc32 } from "../src/main/playback/program-table.ts";
import { createTimestampShift } from "../src/main/playback/ts-shift.ts";

const PACKET = 188;
const PTS_WRAP = 2 ** 33;
const PMT_PID = 0x1000;
const VIDEO_PID = 0x0100;
const AUDIO_PID = 0x0101;
const PCR_PID = 0x0100;
const FRAME_TICKS = 3_000; // 30 fps at 90 kHz

const withOddParity = (byte: number): number => {
  const low = byte & 0x7f;

  return oddParity(low) ? low : low | 0x80;
};

/** Encodes a 33-bit PTS into 5 PES timestamp bytes (prefix nibble 0x2). */
function encodePts(pts: number): number[] {
  const wrapped = ((pts % PTS_WRAP) + PTS_WRAP) % PTS_WRAP;
  const high = Math.floor(wrapped / 2 ** 30) & 0x07;
  const low = wrapped % 2 ** 30;

  return [
    0x21 | (high << 1),
    (low >>> 22) & 0xff,
    ((low >>> 14) & 0xfe) | 1,
    (low >>> 7) & 0xff,
    ((low << 1) & 0xfe) | 1,
  ];
}

/** Encodes a 33-bit 90 kHz PCR base (extension 0) into 6 adaptation-field PCR bytes. */
function encodePcr(pcr: number): number[] {
  const wrapped = ((pcr % PTS_WRAP) + PTS_WRAP) % PTS_WRAP;
  const top = Math.floor(wrapped / 2 ** 25) & 0xff;
  const rest = wrapped % 2 ** 25;

  return [
    top,
    (rest >>> 17) & 0xff,
    (rest >>> 9) & 0xff,
    (rest >>> 1) & 0xff,
    ((rest & 1) << 7) | 0x7e,
    0x00,
  ];
}

function psiPacket(pid: number, body: number[]): Uint8Array {
  const crc = crc32(Uint8Array.from(body));
  const packet = new Uint8Array(PACKET).fill(0xff);
  packet.set([0x47, 0x40 | (pid >> 8), pid & 0xff, 0x10, 0x00]);
  packet.set(body, 5);
  packet.set([crc >>> 24, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff], 5 + body.length);

  return packet;
}

function patPacket(pmtPid = PMT_PID): Uint8Array {
  // table_id=0x00, section_length=13 (5 header + 4 program entry + 4 CRC)
  return psiPacket(0, [
    0x00,
    0xb0,
    13,
    0x00,
    0x01,
    0xc1,
    0x00,
    0x00,
    0x00,
    0x01,
    0xe0 | (pmtPid >> 8),
    pmtPid & 0xff,
  ]);
}

function pmtPacket(
  videoPid: number | null = VIDEO_PID,
  pcrPid = PCR_PID,
  pmtPid = PMT_PID,
): Uint8Array {
  const entry =
    videoPid !== null
      ? [0x1b, 0xe0 | (videoPid >> 8), videoPid & 0xff, 0xf0, 0x00]
      : [0x0f, 0xe0 | (AUDIO_PID >> 8), AUDIO_PID & 0xff, 0xf0, 0x00];

  const sectionLength = 9 + entry.length + 4;

  return psiPacket(pmtPid, [
    0x02,
    0xb0 | ((sectionLength >> 8) & 0x0f),
    sectionLength & 0xff,
    0x00,
    0x01,
    0xc1,
    0x00,
    0x00,
    0xe0 | (pcrPid >> 8),
    pcrPid & 0xff,
    0xf0,
    0x00,
    ...entry,
  ]);
}

/** An H.264 SEI NAL unit with ATSC A/53 user data carrying one CEA-608 field-1 pair. */
function captionSei(first: number, second: number): Uint8Array {
  const userData = [
    0xb5,
    0x00,
    0x31,
    0x47,
    0x41,
    0x39,
    0x34, // "GA94"
    0x03,
    0x40 | 1, // process_cc_data + 1 triple
    0xff,
    0xfc, // valid + cc_type 0 (NTSC field 1)
    withOddParity(first),
    withOddParity(second),
    0xff,
  ];

  return Uint8Array.from([0, 0, 0, 1, 0x06, 0x04, userData.length, ...userData, 0x80]);
}

const AUD_NAL = Uint8Array.from([0, 0, 0, 1, 0x09, 0x10]);

/** Builds a video PES start packet carrying an optional CEA-608 pair, PCR, and discontinuity flag. */
function videoPicture(
  pts: number,
  options: {
    readonly pair?: readonly [number, number] | undefined;
    readonly es?: Uint8Array | undefined;
    readonly pcr?: number | undefined;
    readonly discontinuity?: boolean | undefined;
    readonly videoPid?: number | undefined;
    readonly counter?: number | undefined;
    readonly headerDataLength?: number | undefined;
  } = {},
): Uint8Array {
  const pid = options.videoPid ?? VIDEO_PID;

  const es = options.es ?? (options.pair ? captionSei(options.pair[0], options.pair[1]) : AUD_NAL);

  const pes = Uint8Array.from([
    0x00,
    0x00,
    0x01,
    0xe0,
    0x00,
    0x00,
    0x80,
    0x80,
    options.headerDataLength ?? 5,
    ...encodePts(pts),
    ...es,
  ]);

  const packet = new Uint8Array(PACKET).fill(0xff);
  const cc = (options.counter ?? 0) & 0x0f;
  const flags = (options.discontinuity ? 0x80 : 0x00) | (options.pcr !== undefined ? 0x10 : 0x00);

  if (options.pcr !== undefined) {
    const adaptationLength = PACKET - 5 - pes.length;
    packet.set([0x47, 0x40 | (pid >> 8), pid & 0xff, 0x30 | cc, adaptationLength, flags]);
    packet.set(encodePcr(options.pcr), 6);
    packet.set(pes, 5 + adaptationLength);
  } else {
    const stuffing = PACKET - 4 - pes.length;
    packet.set([0x47, 0x40 | (pid >> 8), pid & 0xff, 0x30 | cc, stuffing - 1]);

    if (stuffing > 1) packet[5] = flags;
    packet.set(pes, 4 + stuffing);
  }

  return packet;
}

/** Builds a video PES continuation packet (PUSI = 0) carrying additional ES payload bytes. */
function videoContinuation(
  es: Uint8Array,
  options: {
    readonly videoPid?: number | undefined;
    readonly counter?: number | undefined;
  } = {},
): Uint8Array {
  const pid = options.videoPid ?? VIDEO_PID;
  const cc = (options.counter ?? 0) & 0x0f;
  const packet = new Uint8Array(PACKET).fill(0xff);
  const stuffing = PACKET - 4 - es.length;
  packet.set([0x47, (pid >> 8) & 0x1f, pid & 0xff, 0x30 | cc, stuffing - 1]);

  if (stuffing > 1) packet[5] = 0x00;
  packet.set(es, 4 + stuffing);

  return packet;
}

/** Builds a standalone adaptation-only PCR packet on `pid`. */
function pcrPacket(
  pid: number,
  pcr: number,
  options: { readonly discontinuity?: boolean | undefined } = {},
): Uint8Array {
  const packet = new Uint8Array(PACKET).fill(0xff);
  const flags = (options.discontinuity ? 0x80 : 0x00) | 0x10;
  packet.set([0x47, (pid >> 8) & 0x1f, pid & 0xff, 0x20, 183, flags]);
  packet.set(encodePcr(pcr), 6);

  return packet;
}

/** Builds a standalone adaptation-only discontinuity packet without a PCR. */
function discontinuityPacket(pid: number): Uint8Array {
  const packet = new Uint8Array(PACKET).fill(0xff);
  packet.set([0x47, (pid >> 8) & 0x1f, pid & 0xff, 0x20, 183, 0x80]);

  return packet;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;

  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }

  return out;
}

function pairText(payload: Uint8Array): string {
  return String.fromCharCode(payload[1]! & 0x7f, payload[2]! & 0x7f);
}

/**
 * Mirrors mpegts.js's TSDemuxer PMT discovery and PCR-epoch timestamp unwrapping (`parsePMT`,
 * `getPcrBase`, `getTimestamp`):
 * - Only accepts `CAPTION_PID` PES packets once a PMT advertises `CAPTION_PID` as `0x06` private
 *   data.
 * - Parses PCR on packets where `pid === pmtPcrPid || afc === 3` and increments
 *   `timestampOffset += 2^33` whenever `pcrBase + 2^32 < lastPcrBase`.
 */
function demuxWithMpegtsEpoch(stream: Uint8Array): {
  readonly pid: number;
  readonly rawPts: number;
  readonly unwrappedPts: number;
  readonly payload: Uint8Array;
}[] {
  let pmtPid = -1;
  let pmtPcrPid = -1;
  let captionPidAdvertised = false;
  let lastPcrBase = Number.NaN;
  let timestampOffset = 0;
  const open = new Map<number, { rawPts: number; unwrappedPts: number; parts: Uint8Array[] }>();

  const out: {
    readonly pid: number;
    readonly rawPts: number;
    readonly unwrappedPts: number;
    readonly payload: Uint8Array;
  }[] = [];

  const finish = (pid: number) => {
    const current = open.get(pid);
    open.delete(pid);

    if (!current) return;
    out.push({
      pid,
      rawPts: current.rawPts,
      unwrappedPts: current.unwrappedPts,
      payload: concat(current.parts),
    });
  };

  for (let offset = 0; offset + PACKET <= stream.length; offset += PACKET) {
    if (stream[offset] !== 0x47) continue;
    const pid = ((stream[offset + 1]! & 0x1f) << 8) | stream[offset + 2]!;
    const start = (stream[offset + 1]! & 0x40) !== 0;
    const afc = (stream[offset + 3]! >> 4) & 0x03;

    if (
      (afc === 2 || afc === 3) &&
      (pid === pmtPcrPid || afc === 3) &&
      stream[offset + 4]! >= 7 &&
      (stream[offset + 5]! & 0x10) !== 0
    ) {
      let pcrBase =
        stream[offset + 6]! * 2 ** 25 +
        (stream[offset + 7]! << 17) +
        (stream[offset + 8]! << 9) +
        (stream[offset + 9]! << 1) +
        (stream[offset + 10]! >> 7) +
        timestampOffset;

      if (pcrBase + 0x100000000 < lastPcrBase) {
        pcrBase += PTS_WRAP;
        timestampOffset += PTS_WRAP;
      }

      lastPcrBase = pcrBase;
    }

    if (afc !== 1 && afc !== 3) continue;
    const payloadStart = afc === 3 ? offset + 5 + stream[offset + 4]! : offset + 4;

    if (payloadStart >= offset + PACKET) continue;
    const payload = stream.subarray(payloadStart, offset + PACKET);

    if (pid === 0 && start) {
      const section = payload.subarray(1 + payload[0]!);

      if (section[0] === 0x00) {
        const length = ((section[1]! & 0x0f) << 8) | section[2]!;

        for (let at = 8; at + 4 <= 3 + length - 4 && at + 4 <= section.length; at += 4) {
          if (((section[at]! << 8) | section[at + 1]!) !== 0) {
            pmtPid = ((section[at + 2]! & 0x1f) << 8) | section[at + 3]!;
            break;
          }
        }
      }

      continue;
    }

    if (pid === pmtPid && start) {
      const section = payload.subarray(1 + payload[0]!);

      if (section[0] === 0x02) {
        const length = ((section[1]! & 0x0f) << 8) | section[2]!;

        if (3 + length <= section.length) {
          const body = section.subarray(0, 3 + length - 4);
          pmtPcrPid = ((body[8]! & 0x1f) << 8) | body[9]!;
          const programInfo = ((body[10]! & 0x0f) << 8) | body[11]!;
          captionPidAdvertised = false;

          for (let at = 12 + programInfo; at + 5 <= body.length;) {
            const streamType = body[at]!;
            const esPid = ((body[at + 1]! & 0x1f) << 8) | body[at + 2]!;
            const esInfo = ((body[at + 3]! & 0x0f) << 8) | body[at + 4]!;

            if (streamType === 0x06 && esPid === CAPTION_PID) captionPidAdvertised = true;
            at += 5 + esInfo;
          }
        }
      }

      continue;
    }

    if (pid !== CAPTION_PID || !captionPidAdvertised) continue;

    if (start) {
      finish(pid);

      if (payload.length >= 14 && payload[0] === 0 && payload[1] === 0 && payload[2] === 1) {
        const rawPts =
          ((payload[9]! >> 1) & 0x07) * 2 ** 30 +
          (payload[10]! << 22) +
          ((payload[11]! >> 1) << 15) +
          (payload[12]! << 7) +
          (payload[13]! >> 1);

        let unwrappedPts = rawPts + timestampOffset;

        if (unwrappedPts + 0x100000000 < lastPcrBase) {
          unwrappedPts += PTS_WRAP;
        }

        const headerEnd = 9 + payload[8]!;
        open.set(pid, { rawPts, unwrappedPts, parts: [payload.subarray(headerEnd)] });
      }
    } else {
      open.get(pid)?.parts.push(payload);
    }
  }

  finish(CAPTION_PID);

  return out;
}

describe("caption stream 33-bit PTS wrap", () => {
  it("orders and flushes held pre-wrap captions before post-wrap captions without delaying for a gap", () => {
    const copy = createCaptionCopy(() => {});
    const reader = pesReader();
    const emitted: { pts: number; pair: string }[] = [];

    const push = (chunk: Uint8Array) => {
      const out = copy.push(chunk);

      for (const packet of reader.push(out)) {
        if (packet.pid === CAPTION_PID && packet.pts !== null) {
          emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
        }
      }
    };

    push(concat([patPacket(), pmtPacket()]));

    // 14 pre-wrap pictures in the last ~0.47 s before 2^33, including B-frame reordering across
    // the wrap boundary, followed immediately by 19 post-wrap pictures with captions (no 16-frame
    // caption-free gap between them).
    const preWrapCount = 14;
    const postWrapCount = 19;
    const preBase = PTS_WRAP - preWrapCount * FRAME_TICKS;

    // Decoding order: pictures 0..12 in order, then P-frame at +3000 (post-wrap) BEFORE B-frame
    // at 2^33 - 3000 (pre-wrap) and B-frame at 0 (wrap), then +6000..+54000.
    const frames: { readonly pts: number; readonly label: string }[] = [];

    for (let i = 0; i < preWrapCount - 1; i++) {
      const ch = String.fromCharCode(65 + i);
      frames.push({ pts: preBase + i * FRAME_TICKS, label: `${ch}${ch}` });
    }

    // Out-of-order across the wrap: post-wrap P-frame (+3000), pre-wrap B-frame (2^33 - 3000),
    // exact wrap B-frame (0).
    frames.push({ pts: FRAME_TICKS, label: "01" });
    frames.push({ pts: PTS_WRAP - FRAME_TICKS, label: "NN" });
    frames.push({ pts: 0, label: "00" });

    for (let i = 2; i < postWrapCount; i++) {
      const label = String(i).padStart(2, "0");
      frames.push({ pts: i * FRAME_TICKS, label });
    }

    // Feed all 33 captioned pictures with NO caption-free gap.
    for (let index = 0; index < frames.length; index++) {
      const frame = frames[index]!;
      push(
        videoPicture(frame.pts, {
          pair: [frame.label.charCodeAt(0), frame.label.charCodeAt(1)],
          counter: index,
        }),
      );
    }

    // Timely flush: after 33 pictures (no 16-picture silent gap), ALL 14 pre-wrap captions MUST
    // already have flushed in chronological order!
    const expectedPreWrap = Array.from({ length: preWrapCount }, (_, i) => ({
      pts: preBase + i * FRAME_TICKS,
      pair: `${String.fromCharCode(65 + i)}${String.fromCharCode(65 + i)}`,
    }));

    expect(emitted.slice(0, preWrapCount)).toEqual(expectedPreWrap);

    // Flush the remaining reorder buffer with 17 trailing caption-free pictures.
    for (let i = 0; i < 17; i++) {
      push(videoPicture((postWrapCount + i) * FRAME_TICKS, { counter: frames.length + i }));
    }

    for (const packet of reader.end()) {
      if (packet.pid === CAPTION_PID && packet.pts !== null) {
        emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
      }
    }

    const expectedPostWrap = Array.from({ length: postWrapCount }, (_, i) => ({
      pts: i * FRAME_TICKS,
      pair: String(i).padStart(2, "0"),
    }));

    expect(emitted).toEqual([...expectedPreWrap, ...expectedPostWrap]);
  });

  it("flushes pre-wrap captions before the wrapped PCR packet so mpegts.js keeps continuous timestamps", () => {
    const copy = createCaptionCopy(() => {});
    const chunks: Uint8Array[] = [];
    const push = (chunk: Uint8Array) => chunks.push(copy.push(chunk));

    push(concat([patPacket(), pmtPacket()]));

    // Paint-on caption across the 33-bit wrap: "PRE-1234" before 2^33, "P OST!" after 0.
    // PCR advances alongside DTS and wraps at the exact transition from pre-wrap to post-wrap.
    const schedule: {
      readonly pts: number;
      readonly pcr: number;
      readonly pair?: readonly [number, number];
    }[] = [
      { pts: PTS_WRAP - 5 * FRAME_TICKS, pcr: PTS_WRAP - 6 * FRAME_TICKS, pair: [0x14, 0x29] },
      { pts: PTS_WRAP - 4 * FRAME_TICKS, pcr: PTS_WRAP - 5 * FRAME_TICKS, pair: [0x50, 0x52] }, // "PR"
      { pts: PTS_WRAP - 3 * FRAME_TICKS, pcr: PTS_WRAP - 4 * FRAME_TICKS, pair: [0x45, 0x2d] }, // "E-"
      { pts: FRAME_TICKS, pcr: PTS_WRAP - 3 * FRAME_TICKS, pair: [0x4f, 0x53] }, // P-frame "OS" (post-wrap!)
      { pts: PTS_WRAP - 2 * FRAME_TICKS, pcr: PTS_WRAP - 2 * FRAME_TICKS, pair: [0x31, 0x32] }, // B-frame "12" (pre-wrap)
      { pts: PTS_WRAP - FRAME_TICKS, pcr: PTS_WRAP - FRAME_TICKS, pair: [0x33, 0x34] }, // B-frame "34" (pre-wrap)
      // PCR wraps to 0 here!
      { pts: 0, pcr: 0, pair: [0x50, 0x20] }, // "P " at exact wrap (0)
      { pts: 2 * FRAME_TICKS, pcr: FRAME_TICKS, pair: [0x54, 0x21] }, // "T!"
    ];

    for (let i = 0; i < schedule.length; i++) {
      const step = schedule[i]!;
      push(videoPicture(step.pts, { pcr: step.pcr, pair: step.pair, counter: i }));

      // Periodic PMT after captions are discovered so the player registers CAPTION_PID.
      if (i === 1) push(pmtPacket());
    }

    // 18 trailing pictures to drain the post-wrap reorder buffer.
    for (let i = 0; i < 18; i++) {
      const t = (3 + i) * FRAME_TICKS;
      push(videoPicture(t, { pcr: t - FRAME_TICKS, counter: schedule.length + i }));
    }

    const stream = concat(chunks);
    const demuxed = demuxWithMpegtsEpoch(stream);

    // Every emitted caption must have a strictly monotonic unwrapped timestamp on mpegts.js's
    // PCR-based timeline, never jumping +2^33 (+26.5 hours) ahead.
    expect(demuxed.map((entry) => entry.unwrappedPts)).toEqual([
      PTS_WRAP - 5 * FRAME_TICKS,
      PTS_WRAP - 4 * FRAME_TICKS,
      PTS_WRAP - 3 * FRAME_TICKS,
      PTS_WRAP - 2 * FRAME_TICKS,
      PTS_WRAP - FRAME_TICKS,
      PTS_WRAP,
      PTS_WRAP + FRAME_TICKS,
      PTS_WRAP + 2 * FRAME_TICKS,
    ]);

    // Decode with CEA-608 captionDecoder to confirm the exact rendered line across the wrap.
    const decoder = captionDecoder(1);
    let latest: readonly string[] = [];

    for (const entry of demuxed) {
      const change = decoder.push(entry.payload, entry.unwrappedPts / 90_000);

      if (change && change.screen.kind === "text") latest = change.screen.lines;
    }

    expect(latest).toEqual(["PRE-1234P OST!"]);

    // Also verify timestamp shift downstream keeps continuous monotonic timestamps across wrap.
    const shifted = createTimestampShift(200, {
      programPid: PMT_PID,
      video: [VIDEO_PID],
    }).push(stream);

    const shiftedDemuxed = demuxWithMpegtsEpoch(shifted);
    const shiftTicks = 200 * 90;

    expect(shiftedDemuxed.map((entry) => entry.unwrappedPts)).toEqual(
      demuxed.map((entry) => entry.unwrappedPts + shiftTicks),
    );
  });

  it("flushes pre-wrap captions when a wrapped PCR arrives on a separate PCR PID", () => {
    const dedicatedPcrPid = 0x01ff;
    const copy = createCaptionCopy(() => {});
    const chunks: Uint8Array[] = [];
    const push = (chunk: Uint8Array) => chunks.push(copy.push(chunk));

    push(concat([patPacket(), pmtPacket(VIDEO_PID, dedicatedPcrPid)]));
    push(pcrPacket(dedicatedPcrPid, PTS_WRAP - 3 * FRAME_TICKS));
    push(videoPicture(PTS_WRAP - 3 * FRAME_TICKS, { pair: [0x41, 0x42], counter: 0 }));
    push(pcrPacket(dedicatedPcrPid, PTS_WRAP - 2 * FRAME_TICKS));
    push(videoPicture(PTS_WRAP - 2 * FRAME_TICKS, { pair: [0x43, 0x44], counter: 1 }));
    // Periodic PMT after first caption picture finalized so mpegts.js registers CAPTION_PID.
    push(pmtPacket(VIDEO_PID, dedicatedPcrPid));
    push(pcrPacket(dedicatedPcrPid, PTS_WRAP - FRAME_TICKS));
    push(videoPicture(PTS_WRAP - FRAME_TICKS, { pair: [0x45, 0x46], counter: 2 }));
    // Separate PCR PID wraps before the next video picture starts ("EF" is still open).
    push(pcrPacket(dedicatedPcrPid, 0));
    push(videoPicture(0, { pair: [0x47, 0x48], counter: 3 }));

    for (let i = 1; i <= 18; i++) {
      push(pcrPacket(dedicatedPcrPid, i * FRAME_TICKS));
      push(videoPicture(i * FRAME_TICKS, { counter: 3 + i }));
    }

    const demuxed = demuxWithMpegtsEpoch(concat(chunks));

    // "AB" and "CD" flushed before PCR = 0 with exact pre-wrap PTS; "EF" was still open across
    // PCR = 0 so it finishes cleanly, stays ahead of "GH", and clamps to PTS_WRAP instead of +26.5 h.
    expect(demuxed.map((entry) => [entry.unwrappedPts, pairText(entry.payload)])).toEqual([
      [PTS_WRAP - 3 * FRAME_TICKS, "AB"],
      [PTS_WRAP - 2 * FRAME_TICKS, "CD"],
      [PTS_WRAP, "EF"],
      [PTS_WRAP, "GH"],
    ]);
  });

  it("preserves caption SEI when PCR wraps mid-picture for both post-wrap and pre-wrap split pictures", () => {
    const dedicatedPcrPid = 0x01ff;

    // 1. Post-wrap split picture: header arrives before PCR = 0, caption SEI arrives after PCR = 0.
    {
      const copy = createCaptionCopy(() => {});
      const chunks: Uint8Array[] = [];
      const push = (chunk: Uint8Array) => chunks.push(copy.push(chunk));

      push(concat([patPacket(), pmtPacket(VIDEO_PID, dedicatedPcrPid)]));
      push(pcrPacket(dedicatedPcrPid, PTS_WRAP - 3 * FRAME_TICKS));
      push(videoPicture(PTS_WRAP - 3 * FRAME_TICKS, { pair: [0x50, 0x31], counter: 0 })); // "P1"
      push(pcrPacket(dedicatedPcrPid, PTS_WRAP - 2 * FRAME_TICKS));
      push(videoPicture(PTS_WRAP - 2 * FRAME_TICKS, { pair: [0x50, 0x32], counter: 1 })); // "P2"
      push(pmtPacket(VIDEO_PID, dedicatedPcrPid));
      // Post-wrap P-frame (pts = +3000) starts BEFORE PCR wraps, without its SEI yet.
      push(videoPicture(FRAME_TICKS, { es: AUD_NAL, counter: 2 }));
      // PCR wraps while the post-wrap picture is still open!
      push(pcrPacket(dedicatedPcrPid, 0));
      // Continuation packet carrying the post-wrap picture's caption SEI ("W1") arrives AFTER PCR = 0.
      push(videoContinuation(captionSei(0x57, 0x31), { counter: 3 }));
      // Wrap B-frame (pts = 0, "W0") arrives next and sorts before "W1".
      push(videoPicture(0, { pair: [0x57, 0x30], counter: 4 }));

      for (let i = 2; i <= 20; i++) {
        push(pcrPacket(dedicatedPcrPid, i * FRAME_TICKS));
        push(videoPicture(i * FRAME_TICKS, { counter: 3 + i }));
      }

      const demuxed = demuxWithMpegtsEpoch(concat(chunks));

      expect(demuxed.map((entry) => [entry.unwrappedPts, pairText(entry.payload)])).toEqual([
        [PTS_WRAP - 3 * FRAME_TICKS, "P1"],
        [PTS_WRAP - 2 * FRAME_TICKS, "P2"],
        [PTS_WRAP, "W0"],
        [PTS_WRAP + FRAME_TICKS, "W1"],
      ]);
    }

    // 2. Pre-wrap split picture: header arrives before PCR = 0, caption SEI arrives after PCR = 0.
    {
      const copy = createCaptionCopy(() => {});
      const chunks: Uint8Array[] = [];
      const push = (chunk: Uint8Array) => chunks.push(copy.push(chunk));

      push(concat([patPacket(), pmtPacket(VIDEO_PID, dedicatedPcrPid)]));
      push(pcrPacket(dedicatedPcrPid, PTS_WRAP - 3 * FRAME_TICKS));
      push(videoPicture(PTS_WRAP - 3 * FRAME_TICKS, { pair: [0x41, 0x31], counter: 0 })); // "A1"
      push(pcrPacket(dedicatedPcrPid, PTS_WRAP - 2 * FRAME_TICKS));
      push(videoPicture(PTS_WRAP - 2 * FRAME_TICKS, { pair: [0x41, 0x32], counter: 1 })); // "A2"
      push(pmtPacket(VIDEO_PID, dedicatedPcrPid));
      // Pre-wrap picture (pts = 2^33 - 3000) starts BEFORE PCR wraps, without its SEI yet.
      push(videoPicture(PTS_WRAP - FRAME_TICKS, { es: AUD_NAL, counter: 2 }));
      // PCR wraps while this pre-wrap picture is still open.
      push(pcrPacket(dedicatedPcrPid, 0));
      // Continuation packet carrying the pre-wrap picture's caption SEI ("A3") arrives AFTER PCR = 0.
      push(videoContinuation(captionSei(0x41, 0x33), { counter: 3 }));
      push(videoPicture(0, { pair: [0x42, 0x31], counter: 4 })); // "B1"

      for (let i = 1; i <= 18; i++) {
        push(pcrPacket(dedicatedPcrPid, i * FRAME_TICKS));
        push(videoPicture(i * FRAME_TICKS, { counter: 4 + i }));
      }

      const demuxed = demuxWithMpegtsEpoch(concat(chunks));

      // "A3" must NOT be lost, must stay ordered before "B1", and must NOT jump +26.5 hours ahead!
      expect(demuxed.map((entry) => [entry.unwrappedPts, pairText(entry.payload)])).toEqual([
        [PTS_WRAP - 3 * FRAME_TICKS, "A1"],
        [PTS_WRAP - 2 * FRAME_TICKS, "A2"],
        [PTS_WRAP, "A3"],
        [PTS_WRAP, "B1"],
      ]);
    }
  });

  it("flushes pre-wrap captions across a >10 s signal gap and a 20 h -> 0 PCR splice", () => {
    // 1. 20-second signal loss across the 33-bit wrap.
    {
      const copy = createCaptionCopy(() => {});
      const chunks: Uint8Array[] = [];
      const push = (chunk: Uint8Array) => chunks.push(copy.push(chunk));

      push(concat([patPacket(), pmtPacket()]));
      push(
        videoPicture(PTS_WRAP - 2 * FRAME_TICKS, {
          pcr: PTS_WRAP - 2 * FRAME_TICKS,
          pair: [0x47, 0x31], // "G1"
          counter: 0,
        }),
      );
      push(
        videoPicture(PTS_WRAP - FRAME_TICKS, {
          pcr: PTS_WRAP - FRAME_TICKS,
          pair: [0x47, 0x32], // "G2"
          counter: 1,
        }),
      );
      push(pmtPacket());

      const afterGap = 20 * 90_000;
      push(videoPicture(afterGap, { pcr: afterGap, pair: [0x47, 0x33], counter: 2 })); // "G3"

      for (let i = 1; i <= 18; i++) {
        const t = afterGap + i * FRAME_TICKS;
        push(videoPicture(t, { pcr: t, counter: 2 + i }));
      }

      const demuxed = demuxWithMpegtsEpoch(concat(chunks));

      expect(demuxed.map((entry) => [entry.unwrappedPts, pairText(entry.payload)])).toEqual([
        [PTS_WRAP - 2 * FRAME_TICKS, "G1"],
        [PTS_WRAP - FRAME_TICKS, "G2"],
        [PTS_WRAP + afterGap, "G3"],
      ]);
    }

    // 2. High-to-low splice (20 h -> 0) where mpegts.js advances timestamp_offset_ by 2^33.
    {
      const copy = createCaptionCopy(() => {});
      const chunks: Uint8Array[] = [];
      const push = (chunk: Uint8Array) => chunks.push(copy.push(chunk));
      const twentyHours = 20 * 3_600 * 90_000;

      push(concat([patPacket(), pmtPacket()]));
      push(
        videoPicture(twentyHours, {
          pcr: twentyHours,
          pair: [0x53, 0x31], // "S1"
          counter: 0,
        }),
      );
      push(
        videoPicture(twentyHours + FRAME_TICKS, {
          pcr: twentyHours + FRAME_TICKS,
          pair: [0x53, 0x32], // "S2"
          counter: 1,
        }),
      );
      push(pmtPacket());
      // Splice jumps from 20 h to 0 (> 2^32 drop).
      push(videoPicture(0, { pcr: 0, pair: [0x53, 0x33], counter: 2 })); // "S3"

      for (let i = 1; i <= 18; i++) {
        push(videoPicture(i * FRAME_TICKS, { pcr: i * FRAME_TICKS, counter: 2 + i }));
      }

      const demuxed = demuxWithMpegtsEpoch(concat(chunks));

      expect(demuxed.map((entry) => [entry.unwrappedPts, pairText(entry.payload)])).toEqual([
        [twentyHours, "S1"],
        [twentyHours + FRAME_TICKS, "S2"],
        [PTS_WRAP, "S3"],
      ]);
    }
  });

  it("handles a second continuous 33-bit wrap cleanly", () => {
    const copy = createCaptionCopy(() => {});
    const chunks: Uint8Array[] = [];
    const push = (chunk: Uint8Array) => chunks.push(copy.push(chunk));

    push(concat([patPacket(), pmtPacket()]));

    let counter = 0;

    const pushFrame = (pts: number, pair?: readonly [number, number]) => {
      push(videoPicture(pts, { pcr: pts, pair, counter: counter++ }));
    };

    // First wrap: 2 frames before 2^33, 2 frames after 0.
    pushFrame(PTS_WRAP - 2 * FRAME_TICKS, [0x41, 0x31]); // "A1"
    pushFrame(PTS_WRAP - FRAME_TICKS, [0x41, 0x32]); // "A2"
    push(pmtPacket());
    pushFrame(0, [0x42, 0x31]); // "B1"
    pushFrame(FRAME_TICKS, [0x42, 0x32]); // "B2"

    // Advance continuously across ~26.5 hours in 9-second steps (within continuous playback bounds)
    // to approach the second 33-bit wrap without a discontinuity.
    const step = 9 * 90_000;
    let clock = 2 * FRAME_TICKS;

    while (clock + step < PTS_WRAP - 3 * FRAME_TICKS) {
      clock += step;
      pushFrame(clock);
    }

    // Second wrap: 2 frames before 2^33, 2 frames after 0.
    pushFrame(PTS_WRAP - 2 * FRAME_TICKS, [0x43, 0x31]); // "C1"
    pushFrame(PTS_WRAP - FRAME_TICKS, [0x43, 0x32]); // "C2"
    pushFrame(0, [0x44, 0x31]); // "D1"
    pushFrame(FRAME_TICKS, [0x44, 0x32]); // "D2"

    // Drain reorder buffer.
    for (let i = 2; i < 20; i++) pushFrame(i * FRAME_TICKS);

    const demuxed = demuxWithMpegtsEpoch(concat(chunks));

    expect(demuxed.map((entry) => [entry.unwrappedPts, pairText(entry.payload)])).toEqual([
      [PTS_WRAP - 2 * FRAME_TICKS, "A1"],
      [PTS_WRAP - FRAME_TICKS, "A2"],
      [PTS_WRAP, "B1"],
      [PTS_WRAP + FRAME_TICKS, "B2"],
      [2 * PTS_WRAP - 2 * FRAME_TICKS, "C1"],
      [2 * PTS_WRAP - FRAME_TICKS, "C2"],
      [2 * PTS_WRAP, "D1"],
      [2 * PTS_WRAP + FRAME_TICKS, "D2"],
    ]);
  });

  it("flushes held captions cleanly across a backward PTS discontinuity", () => {
    const copy = createCaptionCopy(() => {});
    const reader = pesReader();
    const emitted: { pts: number; pair: string }[] = [];

    const push = (chunk: Uint8Array) => {
      for (const packet of reader.push(copy.push(chunk))) {
        if (packet.pid === CAPTION_PID && packet.pts !== null) {
          emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
        }
      }
    };

    push(concat([patPacket(), pmtPacket()]));

    // Timeline 1 at 1 hour: 4 held captions in B-frame decoding order.
    const oneHour = 3_600 * 90_000;
    push(videoPicture(oneHour, { pair: [0x4f, 0x31], counter: 0 })); // "O1"
    push(videoPicture(oneHour + 2 * FRAME_TICKS, { pair: [0x4f, 0x33], counter: 1 })); // "O3"
    push(videoPicture(oneHour + FRAME_TICKS, { pair: [0x4f, 0x32], counter: 2 })); // "O2"
    push(videoPicture(oneHour + 3 * FRAME_TICKS, { pair: [0x4f, 0x34], counter: 3 })); // "O4"

    // Sudden backward jump / splice back to 0 (e.g. program reset).
    push(videoPicture(0, { pair: [0x4e, 0x31], counter: 4 })); // "N1"
    push(videoPicture(2 * FRAME_TICKS, { pair: [0x4e, 0x33], counter: 5 })); // "N3"
    push(videoPicture(FRAME_TICKS, { pair: [0x4e, 0x32], counter: 6 })); // "N2"

    // Drain reorder buffer.
    for (let i = 3; i < 22; i++) {
      push(videoPicture(i * FRAME_TICKS, { counter: 4 + i }));
    }

    for (const packet of reader.end()) {
      if (packet.pid === CAPTION_PID && packet.pts !== null) {
        emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
      }
    }

    expect(emitted).toEqual([
      { pts: oneHour, pair: "O1" },
      { pts: oneHour + FRAME_TICKS, pair: "O2" },
      { pts: oneHour + 2 * FRAME_TICKS, pair: "O3" },
      { pts: oneHour + 3 * FRAME_TICKS, pair: "O4" },
      { pts: 0, pair: "N1" },
      { pts: FRAME_TICKS, pair: "N2" },
      { pts: 2 * FRAME_TICKS, pair: "N3" },
    ]);
  });

  it("flushes held captions cleanly on a flagged 1-second backward splice (discontinuity_indicator)", () => {
    const tenSeconds = 10 * 90_000;
    const nineSeconds = 9 * 90_000;

    // 1. Flagged on the first video packet of the spliced timeline.
    {
      const copy = createCaptionCopy(() => {});
      const reader = pesReader();
      const emitted: { pts: number; pair: string }[] = [];

      const push = (chunk: Uint8Array) => {
        for (const packet of reader.push(copy.push(chunk))) {
          if (packet.pid === CAPTION_PID && packet.pts !== null) {
            emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
          }
        }
      };

      push(concat([patPacket(), pmtPacket()]));
      push(videoPicture(tenSeconds, { pair: [0x41, 0x31], counter: 0 })); // "A1"
      push(videoPicture(tenSeconds + 2 * FRAME_TICKS, { pair: [0x41, 0x33], counter: 1 })); // "A3"
      push(videoPicture(tenSeconds + FRAME_TICKS, { pair: [0x41, 0x32], counter: 2 })); // "A2"
      // Flagged 1-second backward splice (within the 2 s B-frame threshold!).
      push(videoPicture(nineSeconds, { discontinuity: true, pair: [0x42, 0x31], counter: 3 })); // "B1"
      push(videoPicture(nineSeconds + FRAME_TICKS, { pair: [0x42, 0x32], counter: 4 })); // "B2"

      for (let i = 2; i < 20; i++) {
        push(videoPicture(nineSeconds + i * FRAME_TICKS, { counter: 3 + i }));
      }

      for (const packet of reader.end()) {
        if (packet.pid === CAPTION_PID && packet.pts !== null) {
          emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
        }
      }

      expect(emitted).toEqual([
        { pts: tenSeconds, pair: "A1" },
        { pts: tenSeconds + FRAME_TICKS, pair: "A2" },
        { pts: tenSeconds + 2 * FRAME_TICKS, pair: "A3" },
        { pts: nineSeconds, pair: "B1" },
        { pts: nineSeconds + FRAME_TICKS, pair: "B2" },
      ]);
    }

    // 2. Flagged on a standalone PCR PID packet before the spliced picture starts.
    {
      const dedicatedPcrPid = 0x01ff;
      const copy = createCaptionCopy(() => {});
      const reader = pesReader();
      const emitted: { pts: number; pair: string }[] = [];

      const push = (chunk: Uint8Array) => {
        for (const packet of reader.push(copy.push(chunk))) {
          if (packet.pid === CAPTION_PID && packet.pts !== null) {
            emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
          }
        }
      };

      push(concat([patPacket(), pmtPacket(VIDEO_PID, dedicatedPcrPid)]));
      push(videoPicture(tenSeconds, { pair: [0x58, 0x31], counter: 0 })); // "X1"
      push(videoPicture(tenSeconds + FRAME_TICKS, { pair: [0x58, 0x32], counter: 1 })); // "X2"
      push(discontinuityPacket(dedicatedPcrPid));
      push(videoPicture(nineSeconds, { pair: [0x59, 0x31], counter: 2 })); // "Y1"
      push(videoPicture(nineSeconds + FRAME_TICKS, { pair: [0x59, 0x32], counter: 3 })); // "Y2"

      for (let i = 2; i < 20; i++) {
        push(videoPicture(nineSeconds + i * FRAME_TICKS, { counter: 2 + i }));
      }

      for (const packet of reader.end()) {
        if (packet.pid === CAPTION_PID && packet.pts !== null) {
          emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
        }
      }

      expect(emitted).toEqual([
        { pts: tenSeconds, pair: "X1" },
        { pts: tenSeconds + FRAME_TICKS, pair: "X2" },
        { pts: nineSeconds, pair: "Y1" },
        { pts: nineSeconds + FRAME_TICKS, pair: "Y2" },
      ]);
    }
  });

  it("handles repeated PMTs, PCR PID switches before wrap, PMT with no PCR PID (0x1fff), and disappearing video", () => {
    // 1. Repeated PMT and PCR PID switch right before a 33-bit wrap keep the PCR clock reference.
    {
      const switchedPcrPid = 0x01ff;
      const copy = createCaptionCopy(() => {});
      const chunks: Uint8Array[] = [];
      const push = (chunk: Uint8Array) => chunks.push(copy.push(chunk));

      push(concat([patPacket(), pmtPacket(VIDEO_PID, VIDEO_PID)]));
      push(
        videoPicture(PTS_WRAP - 2 * FRAME_TICKS, {
          pcr: PTS_WRAP - 2 * FRAME_TICKS,
          pair: [0x52, 0x31], // "R1"
          counter: 0,
        }),
      );
      push(
        videoPicture(PTS_WRAP - FRAME_TICKS, {
          pcr: PTS_WRAP - FRAME_TICKS,
          pair: [0x52, 0x32], // "R2"
          counter: 1,
        }),
      );
      // Repeated identical PMT must not drop buffered captions or clock state.
      push(pmtPacket(VIDEO_PID, VIDEO_PID));
      // Subsequent PMT switches PCR_PID to dedicated PID right before the wrap.
      push(pmtPacket(VIDEO_PID, switchedPcrPid));
      push(videoPicture(0, { pair: [0x52, 0x33], counter: 2 })); // finalizes "R2" before wrap PCR
      push(pcrPacket(switchedPcrPid, 0));

      for (let i = 1; i <= 18; i++) {
        push(pcrPacket(switchedPcrPid, i * FRAME_TICKS));
        push(videoPicture(i * FRAME_TICKS, { counter: 2 + i }));
      }

      const demuxed = demuxWithMpegtsEpoch(concat(chunks));

      expect(demuxed.map((entry) => [entry.unwrappedPts, pairText(entry.payload)])).toEqual([
        [PTS_WRAP - 2 * FRAME_TICKS, "R1"],
        [PTS_WRAP - FRAME_TICKS, "R2"],
        [PTS_WRAP, "R3"],
      ]);
    }

    // 2. PMT clearing PCR_PID to 0x1fff ignores stale adaptation-only PCR packets on the old PID.
    {
      const stalePcrPid = 0x01ff;
      const copy = createCaptionCopy(() => {});
      const reader = pesReader();
      const emitted: { pts: number; pair: string }[] = [];

      const push = (chunk: Uint8Array) => {
        for (const packet of reader.push(copy.push(chunk))) {
          if (packet.pid === CAPTION_PID && packet.pts !== null) {
            emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
          }
        }
      };

      push(concat([patPacket(), pmtPacket(VIDEO_PID, stalePcrPid)]));
      push(pcrPacket(stalePcrPid, PTS_WRAP - FRAME_TICKS));
      push(videoPicture(PTS_WRAP - 2 * FRAME_TICKS, { pair: [0x4e, 0x31], counter: 0 })); // "N1"
      push(videoPicture(PTS_WRAP - FRAME_TICKS, { pair: [0x4e, 0x32], counter: 1 })); // "N2"
      // New PMT specifies no PCR PID (0x1fff).
      push(pmtPacket(VIDEO_PID, 0x1fff));
      // Stray adaptation-only wrapped PCR on the removed PID must not trigger a premature flush.
      push(pcrPacket(stalePcrPid, 0));
      expect(emitted).toEqual([]);

      // Normal captions keep flowing.
      push(videoPicture(0, { pair: [0x4e, 0x33], counter: 2 })); // "N3"

      for (let i = 1; i <= 18; i++) {
        push(videoPicture(i * FRAME_TICKS, { counter: 2 + i }));
      }

      for (const packet of reader.end()) {
        if (packet.pid === CAPTION_PID && packet.pts !== null) {
          emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
        }
      }

      expect(emitted).toEqual([
        { pts: PTS_WRAP - 2 * FRAME_TICKS, pair: "N1" },
        { pts: PTS_WRAP - FRAME_TICKS, pair: "N2" },
        { pts: 0, pair: "N3" },
      ]);
    }

    // 3. PMT where video disappears flushes held captions and ignores later packets on the old PID.
    {
      const copy = createCaptionCopy(() => {});
      const reader = pesReader();
      const emitted: { pts: number; pair: string }[] = [];

      const push = (chunk: Uint8Array) => {
        for (const packet of reader.push(copy.push(chunk))) {
          if (packet.pid === CAPTION_PID && packet.pts !== null) {
            emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
          }
        }
      };

      push(concat([patPacket(), pmtPacket(VIDEO_PID, VIDEO_PID)]));
      push(videoPicture(90_000, { pair: [0x56, 0x31], counter: 0 })); // "V1"
      push(videoPicture(93_000, { pair: [0x56, 0x32], counter: 1 })); // "V2"
      // New PMT removes the video elementary stream (audio-only).
      push(pmtPacket(null, AUDIO_PID));
      // Stale packets on the removed video PID must be ignored.
      push(videoPicture(96_000, { pair: [0x56, 0x33], counter: 2 })); // "V3" (ignored!)
      push(videoPicture(99_000, { pair: [0x56, 0x34], counter: 3 })); // "V4" (ignored!)

      for (const packet of reader.end()) {
        if (packet.pid === CAPTION_PID && packet.pts !== null) {
          emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
        }
      }

      expect(emitted).toEqual([
        { pts: 90_000, pair: "V1" },
        { pts: 93_000, pair: "V2" },
      ]);
    }
  });

  it("ignores malformed video PES packets whose PES_header_data_length is shorter than 5 bytes", () => {
    const copy = createCaptionCopy(() => {});
    const reader = pesReader();
    const emitted: { pts: number; pair: string }[] = [];

    const push = (chunk: Uint8Array) => {
      for (const packet of reader.push(copy.push(chunk))) {
        if (packet.pid === CAPTION_PID && packet.pts !== null) {
          emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
        }
      }
    };

    push(concat([patPacket(), pmtPacket()]));
    push(videoPicture(90_000, { pair: [0x4f, 0x4b], counter: 0 })); // "OK"
    // Malformed PES: PTS flag set, but PES_header_data_length = 0 (too short to hold a 5-byte PTS).
    push(videoPicture(93_000, { pair: [0x42, 0x44], headerDataLength: 0, counter: 1 })); // "BD" (ignored)

    for (let i = 2; i < 20; i++) {
      push(videoPicture(90_000 + i * FRAME_TICKS, { counter: i }));
    }

    for (const packet of reader.end()) {
      if (packet.pid === CAPTION_PID && packet.pts !== null) {
        emitted.push({ pts: packet.pts, pair: pairText(packet.payload) });
      }
    }

    expect(emitted).toEqual([{ pts: 90_000, pair: "OK" }]);
  });

  it("preserves B-frame before P-frame display order when an earlier B-frame is open across PCR wrap", () => {
    const dedicatedPcrPid = 0x01ff;
    const copy = createCaptionCopy(() => {});
    const chunks: Uint8Array[] = [];
    const push = (chunk: Uint8Array) => chunks.push(copy.push(chunk));

    push(concat([patPacket(), pmtPacket(VIDEO_PID, dedicatedPcrPid)]));
    push(pcrPacket(dedicatedPcrPid, PTS_WRAP - 3 * FRAME_TICKS));
    // I-frame at wrap - 9000 ("I0").
    push(videoPicture(PTS_WRAP - 3 * FRAME_TICKS, { pair: [0x49, 0x30], counter: 0 }));
    // P-frame at wrap - 3000 ("P2") arrives before the B-frame at wrap - 6000.
    push(pcrPacket(dedicatedPcrPid, PTS_WRAP - 2 * FRAME_TICKS));
    push(videoPicture(PTS_WRAP - FRAME_TICKS, { pair: [0x50, 0x32], counter: 1 }));
    push(pmtPacket(VIDEO_PID, dedicatedPcrPid));
    // B-frame at wrap - 6000 ("B1") starts (finalizing "P2" into waiting), split without SEI yet.
    push(videoPicture(PTS_WRAP - 2 * FRAME_TICKS, { es: AUD_NAL, counter: 2 }));
    // PCR wraps to 0 while the earlier B-frame ("B1") is still open! "P2" must NOT flush ahead of "B1".
    push(pcrPacket(dedicatedPcrPid, 0));
    // Continuation packet delivers "B1"'s caption SEI after PCR = 0.
    push(videoContinuation(captionSei(0x42, 0x31), { counter: 3 }));
    push(videoPicture(0, { pair: [0x57, 0x30], counter: 4 })); // "W0" at exact wrap

    for (let i = 1; i <= 18; i++) {
      push(pcrPacket(dedicatedPcrPid, i * FRAME_TICKS));
      push(videoPicture(i * FRAME_TICKS, { counter: 4 + i }));
    }

    const demuxed = demuxWithMpegtsEpoch(concat(chunks));

    // "I0" flushes before PCR = 0; "B1" must come BEFORE "P2", and neither may jump +26.5 hours!
    expect(demuxed.map((entry) => [entry.unwrappedPts, pairText(entry.payload)])).toEqual([
      [PTS_WRAP - 3 * FRAME_TICKS, "I0"],
      [PTS_WRAP, "B1"],
      [PTS_WRAP, "P2"],
      [PTS_WRAP, "W0"],
    ]);
  });

  it("keeps late pre-wrap captions clamped even if PCR jumps high again before they drain", () => {
    const dedicatedPcrPid = 0x01ff;
    const copy = createCaptionCopy(() => {});
    const chunks: Uint8Array[] = [];
    const push = (chunk: Uint8Array) => chunks.push(copy.push(chunk));

    push(concat([patPacket(), pmtPacket(VIDEO_PID, dedicatedPcrPid)]));
    push(pcrPacket(dedicatedPcrPid, PTS_WRAP - 3 * FRAME_TICKS));
    push(videoPicture(PTS_WRAP - 3 * FRAME_TICKS, { pair: [0x49, 0x30], counter: 0 })); // "I0"
    push(pcrPacket(dedicatedPcrPid, PTS_WRAP - 2 * FRAME_TICKS));
    push(videoPicture(PTS_WRAP - FRAME_TICKS, { pair: [0x50, 0x32], counter: 1 })); // "P2"
    push(pmtPacket(VIDEO_PID, dedicatedPcrPid));
    // Earlier B-frame ("B1") is open across PCR = 0, holding "P2" behind it.
    push(videoPicture(PTS_WRAP - 2 * FRAME_TICKS, { es: AUD_NAL, counter: 2 }));
    push(pcrPacket(dedicatedPcrPid, 0));
    push(videoContinuation(captionSei(0x42, 0x31), { counter: 3 }));
    push(videoPicture(0, { pair: [0x57, 0x30], counter: 4 })); // finalizes "B1" into waiting

    // Before "B1"/"P2" drain from waiting, PCR jumps high into the upper half (>= 2^32).
    const highPcr = 14 * 3_600 * 90_000; // 14 hours (> 2^32)
    push(pcrPacket(dedicatedPcrPid, highPcr));

    for (let i = 1; i <= 18; i++) {
      push(pcrPacket(dedicatedPcrPid, highPcr + i * FRAME_TICKS));
      push(videoPicture(i * FRAME_TICKS, { counter: 4 + i }));
    }

    const demuxed = demuxWithMpegtsEpoch(concat(chunks));

    // "B1" and "P2" must NOT regain the +26.5 h error (2 * PTS_WRAP - ...) after PCR jumps high.
    expect(demuxed.map((entry) => [entry.unwrappedPts, pairText(entry.payload)])).toEqual([
      [PTS_WRAP - 3 * FRAME_TICKS, "I0"],
      [PTS_WRAP, "B1"],
      [PTS_WRAP, "P2"],
      [2 * PTS_WRAP, "W0"],
    ]);
  });

  it("uses the incoming packet's PCR when assigning epoch on a post-wrap 14-hour PCR+PTS jump", () => {
    const copy = createCaptionCopy(() => {});
    const chunks: Uint8Array[] = [];
    const push = (chunk: Uint8Array) => chunks.push(copy.push(chunk));

    push(concat([patPacket(), pmtPacket()]));
    push(
      videoPicture(PTS_WRAP - 2 * FRAME_TICKS, {
        pcr: PTS_WRAP - 2 * FRAME_TICKS,
        pair: [0x50, 0x31], // "P1"
        counter: 0,
      }),
    );
    push(
      videoPicture(PTS_WRAP - FRAME_TICKS, {
        pcr: PTS_WRAP - FRAME_TICKS,
        pair: [0x50, 0x32], // "P2"
        counter: 1,
      }),
    );
    push(pmtPacket());
    // Wrap PCR from ~2^33 to 0 (pcrEpoch becomes 1, lastPcr = 0).
    push(videoPicture(0, { pcr: 0, pair: [0x57, 0x30], counter: 2 })); // "W0"
    // Post-wrap video packet carrying BOTH a 14-hour PCR jump AND a matching 14-hour PTS.
    const fourteenHours = 14 * 3_600 * 90_000;
    push(
      videoPicture(fourteenHours, {
        pcr: fourteenHours,
        pair: [0x4a, 0x31], // "J1"
        counter: 3,
      }),
    );
    push(
      videoPicture(fourteenHours + FRAME_TICKS, {
        pcr: fourteenHours + FRAME_TICKS,
        pair: [0x4a, 0x32], // "J2"
        counter: 4,
      }),
    );

    for (let i = 2; i < 20; i++) {
      const t = fourteenHours + i * FRAME_TICKS;
      push(videoPicture(t, { pcr: t, counter: 3 + i }));
    }

    const demuxed = demuxWithMpegtsEpoch(concat(chunks));

    // "J1" must keep its exact 14-hour timestamp (PTS_WRAP + 14h), NOT be clamped ~13.25h early!
    expect(demuxed.map((entry) => [entry.unwrappedPts, pairText(entry.payload)])).toEqual([
      [PTS_WRAP - 2 * FRAME_TICKS, "P1"],
      [PTS_WRAP - FRAME_TICKS, "P2"],
      [PTS_WRAP, "W0"],
      [PTS_WRAP + fourteenHours, "J1"],
      [PTS_WRAP + fourteenHours + FRAME_TICKS, "J2"],
    ]);
  });

  it("preserves B-frame before P-frame display order when a wrapping PCR arrives on the earlier B-frame's own start packet", () => {
    const copy = createCaptionCopy(() => {});
    const chunks: Uint8Array[] = [];
    const push = (chunk: Uint8Array) => chunks.push(copy.push(chunk));

    push(concat([patPacket(), pmtPacket()]));
    // I-frame at wrap - 9000 ("I0").
    push(
      videoPicture(PTS_WRAP - 3 * FRAME_TICKS, {
        pcr: PTS_WRAP - 3 * FRAME_TICKS,
        pair: [0x49, 0x30],
        counter: 0,
      }),
    );
    // P-frame at wrap - 3000 ("P2") arrives before B-frame at wrap - 6000.
    push(
      videoPicture(PTS_WRAP - FRAME_TICKS, {
        pcr: PTS_WRAP - 2 * FRAME_TICKS,
        pair: [0x50, 0x32],
        counter: 1,
      }),
    );
    push(pmtPacket());
    // Incoming B-frame ("B1", PTS = wrap - 6000) carries the wrapping PCR = 0 on its own start
    // packet! "P2" (wrap - 3000) must NOT flush ahead of "B1".
    push(
      videoPicture(PTS_WRAP - 2 * FRAME_TICKS, {
        pcr: 0,
        pair: [0x42, 0x31],
        counter: 2,
      }),
    );
    push(videoPicture(0, { pcr: FRAME_TICKS, pair: [0x57, 0x30], counter: 3 })); // "W0"

    for (let i = 1; i <= 18; i++) {
      push(videoPicture(i * FRAME_TICKS, { pcr: (i + 1) * FRAME_TICKS, counter: 3 + i }));
    }

    const demuxed = demuxWithMpegtsEpoch(concat(chunks));

    expect(demuxed.map((entry) => [entry.unwrappedPts, pairText(entry.payload)])).toEqual([
      [PTS_WRAP - 3 * FRAME_TICKS, "I0"],
      [PTS_WRAP, "B1"],
      [PTS_WRAP, "P2"],
      [PTS_WRAP, "W0"],
    ]);
  });
});
