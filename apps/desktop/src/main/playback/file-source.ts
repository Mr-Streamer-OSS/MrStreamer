// A downloaded copy answers playback the way a provider's file server does, from disk: whole or in
// byte ranges, with a strong ETag of the file as it is on disk and 416 past its end. A copy's
// session asks this in place of its provider, so ffprobe, ffmpeg and the subtitle readers behind
// the loopback proxy work unchanged, and the request's address is never read: one session reads
// one exact path, which never leaves the main process.
import { H264_CODECS } from "@mrstreamer/contracts/playback";
import { readPts } from "@mrstreamer/core/subtitles/transport";
import { createReadStream, type BigIntStats } from "node:fs";
import { open, stat } from "node:fs/promises";
import { Readable } from "node:stream";

import type { RecordingCopyState } from "@mrstreamer/contracts/downloads";

import { createTableInspector, type Inspection } from "./inspect.ts";

const TYPES: Readonly<Record<string, string>> = {
  mkv: "video/x-matroska",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  ts: "video/mp2t",
  avi: "video/x-msvideo",
};

/** Answers requests for the file at `path`, as `Provider.request` answers for a provider's file. */
export function fileRequest(
  path: string,
  container: string,
  recording?: RecordingFile,
  mode: "snapshot" | "follow" = "snapshot",
) {
  if (recording) return recordingRequest(path, container, recordingFile(path, recording), mode);
  const contentType = TYPES[container.toLowerCase()] ?? "application/octet-stream";

  return async (_url: string, init: RequestInit = {}): Promise<Response> => {
    init.signal?.throwIfAborted();
    const found = await stat(path).catch(() => null);

    if (!found?.isFile()) return new Response(null, { status: 404 });
    const size = found.size;
    // Changes when the file on disk does, as a server's would.
    const etag = `"${size.toString(16)}-${Math.trunc(found.mtimeMs).toString(16)}-${found.ino.toString(16)}"`;
    const asked = new Headers(init.headers).get("range");
    const range = asked === null ? null : /^bytes=(\d+)-(\d*)$/.exec(asked);
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;

    if (range && start >= size) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    }

    const headers: Record<string, string> = {
      "Accept-Ranges": "bytes",
      "Content-Type": contentType,
      "Content-Length": String(Math.max(0, end - start + 1)),
      ETag: etag,
    };

    if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;

    if (size === 0) return new Response(null, { status: range ? 206 : 200, headers });
    const file = createReadStream(path, { start, end });
    const stop = () => file.destroy();
    init.signal?.addEventListener("abort", stop, { once: true });
    file.once("close", () => init.signal?.removeEventListener("abort", stop));
    const body = Readable.toWeb(file) as ReadableStream<Uint8Array>;

    return new Response(body, { status: range ? 206 : 200, headers });
  };
}

/** Main-only facts about one file incarnation; bytes are a committed, half-open extent. */
export interface RecordingExtent extends RecordingCopyState {
  readonly bytes: number;
  readonly device: string;
  readonly inode: string;
  /**
   * Local program/track facts from declared PMT tables (fallback codec variants without
   * elementary-stream frame refinement), never copied into public recording state.
   */
  readonly layout?: Inspection;
  /** Recorder interruption history; wall-clock gaps do not describe media intervals. */
  readonly mediaRevision?: number;
  /** Verified presentation span on the transport clock, not the final sample end. */
  readonly presentation?: { readonly from: number; readonly to: number };
  /**
   * Where a fresh decoder can start, oldest first; present only with `presentation`. Session
   * seconds need the session's clock origin, which this layer does not have, so `seekable` here
   * stays empty.
   */
  readonly access?: readonly RecordingAccess[];
  /** Each program table the recording has had, in order; published with `access`. */
  readonly tables?: readonly RecordingTable[];
}

/**
 * A program table as the recording took it up: from the PAT at `from`, or the packet its table
 * arrived in when no PAT just before it was read. Repeats of one table are one entry, and
 * `layout` is the object the access points under it share.
 */
interface RecordingTable {
  readonly from: number;
  readonly layout: Inspection;
}

/**
 * An H.264 IDR access unit with its parameter sets, and the program tables just before it: the
 * original bytes from `from` play from this picture on their own. `pts` is the picture's raw
 * 90 kHz transport time, which no wrap has changed. `layout` is the program table that PAT
 * leads to, as it was first read: points under the same table share one.
 */
export interface RecordingAccess {
  readonly from: number;
  readonly pts: number;
  readonly layout: Inspection;
}

/** More access points than a day of one-second groups of pictures is refused, not truncated. */
const ACCESS_LIMIT = 1 << 17;

/** Different program tables, each kept whole, before a recording's points are refused too. */
const TABLE_LIMIT = 1 << 12;

/** An access unit that has not shown its first slice within this much is not an access point. */
const ACCESS_UNIT_BYTES = 64 * 1024;

/** How much of a growing recording `indexRecording` reads per disk call. */
const SCAN_CHUNK_BYTES = 256 * 1024;

const EMPTY_BUFFER = Buffer.alloc(0);

/**
 * wait atomically observes a newer revision or subscribes, and must honor cancellation. A source of
 * an index that is pushed to calls `taken` in the step it takes the bytes it answers with, so the
 * index gives out what it knew then.
 */
export interface RecordingFile {
  read(signal?: AbortSignal, taken?: () => void): Promise<RecordingExtent>;
  wait(afterRevision: number, signal: AbortSignal): Promise<RecordingExtent>;
}

/** A recording's index, which can also be given what is written to the file, so it needn't read it. */
export interface RecordingIndex extends RecordingFile {
  /** Takes in the file's bytes just after those it has. Keeps none of `bytes`. */
  push(bytes: Uint8Array): void;
}

/**
 * Runs each read once every one before it has settled, whatever came of it. A `signal` gives up
 * waiting at once; its read still keeps its turn.
 */
export function serialQueue() {
  let tail = Promise.resolve();

  return <A>(run: () => Promise<A>, signal?: AbortSignal): Promise<A> => {
    const next = tail.then(run);

    tail = next.then(
      () => undefined,
      () => undefined,
    );

    if (!signal) return next;

    return new Promise<A>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });

      if (signal.aborted) abort();
      void next.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  };
}

/** Throws unless `found` is still the file `extent` pinned, with all its committed bytes. */
function assertPinned(found: BigIntStats, extent: RecordingExtent) {
  if (
    !found.isFile() ||
    found.dev.toString() !== extent.device ||
    found.ino.toString() !== extent.inode ||
    found.size < extent.bytes
  )
    throw new Error("Recording file is missing, replaced or truncated.");
}

/** Checks the file now at `path` against `extent`, reporting cancellation after a successful stat. */
async function statPinned(path: string, extent: RecordingExtent, signal?: AbortSignal) {
  const found = await stat(path, { bigint: true }).catch(() => {
    throw new Error("Recording file cannot be read.");
  });

  signal?.throwIfAborted();
  assertPinned(found, extent);
}

/** Which file it is, wherever it is: a path can name another later. */
export type FileIdentity = Pick<RecordingExtent, "device" | "inode">;

/**
 * Pins incarnation and rejects regressing extent/revision or disappearance for every consumer: that
 * of `written`, the file its index was given the bytes of, else the first it reads. While `written`
 * can't tell, every read is rejected.
 */
export function recordingFile(
  path: string,
  source: RecordingFile,
  written?: () => FileIdentity | null,
): RecordingFile {
  let previous: RecordingExtent | undefined;

  const verify = async (extent: RecordingExtent) => {
    const found = await stat(path, { bigint: true }).catch(() => {
      throw new Error("Recording file cannot be read.");
    });

    const pinned = previous ?? written?.();

    if (
      !found.isFile() ||
      found.dev.toString() !== extent.device ||
      found.ino.toString() !== extent.inode ||
      !Number.isSafeInteger(extent.bytes) ||
      extent.bytes < 0 ||
      found.size < extent.bytes ||
      pinned === null ||
      (pinned && (pinned.device !== extent.device || pinned.inode !== extent.inode)) ||
      (previous &&
        (extent.bytes < previous.bytes ||
          extent.revision < previous.revision ||
          (previous.final && !extent.final) ||
          (extent.bytes !== previous.bytes && extent.revision === previous.revision)))
    ) {
      throw new Error("Recording file is missing, replaced or truncated.");
    }

    previous = extent;

    return extent;
  };

  const queued = serialQueue();

  const read = (signal?: AbortSignal, taken?: () => void) =>
    queued(async () => {
      signal?.throwIfAborted();
      const extent = await source.read(signal, taken);
      signal?.throwIfAborted();

      return verify(extent);
    }, signal);

  return {
    read,
    wait: async (revision, signal) => {
      signal.throwIfAborted();
      await source.wait(revision, signal);
      // Wait outside the queue, then read current facts: the wake's extent may already be stale.
      const next = await read(signal);

      if (next.revision <= revision) throw new Error("Recording revision did not advance.");

      return next;
    },
  };
}

function recordingRequest(
  path: string,
  container: string,
  source: RecordingFile,
  mode: "snapshot" | "follow",
) {
  let snapshot: Promise<RecordingExtent> | undefined;

  return async (_url: string, init: RequestInit = {}): Promise<Response> => {
    init.signal?.throwIfAborted();

    const extent =
      mode === "snapshot"
        ? await (snapshot ??= source.read(init.signal ?? undefined).catch((error) => {
            snapshot = undefined;
            throw error;
          }))
        : await source.read(init.signal ?? undefined);

    const asked = new Headers(init.headers).get("range");
    const range = asked === null ? null : /^bytes=(\d+)-(\d*)$/.exec(asked);
    const start = range ? Number(range[1]) : 0;
    const limit = range?.[2] ? Number(range[2]) + 1 : Infinity;
    const bounded = mode === "snapshot" || extent.final;

    if ((bounded && start >= extent.bytes && range) || limit <= start) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${extent.bytes}` },
      });
    }

    const end = bounded ? Math.min(limit, extent.bytes) : limit;

    const headers: Record<string, string> = {
      "Content-Type": TYPES[container.toLowerCase()] ?? "application/octet-stream",
      // Appending to this incarnation must not invalidate the title's source identity.
      ETag: `"recording-${extent.device}-${extent.inode}"`,
    };

    if (bounded) headers["Accept-Ranges"] = "bytes";

    if (bounded) headers["Content-Length"] = String(Math.max(0, end - start));

    if (range && Number.isFinite(end))
      headers["Content-Range"] = `bytes ${start}-${end - 1}/${bounded ? extent.bytes : "*"}`;
    const cancelled = new AbortController();

    const signal = init.signal
      ? AbortSignal.any([init.signal, cancelled.signal])
      : cancelled.signal;

    async function* chunks() {
      signal.throwIfAborted();
      const file = await open(path, "r");

      try {
        const found = await file.stat({ bigint: true });

        if (found.dev.toString() !== extent.device || found.ino.toString() !== extent.inode)
          throw new Error("Recording file was replaced.");
        let current = extent;
        let position = start;

        while (position < end) {
          signal.throwIfAborted();

          // Verify the pinned extent on disk without joining the media index's scan queue.
          await statPinned(path, current);
          const available = Math.min(current.bytes, end) - position;

          if (available > 0) {
            const buffer = Buffer.alloc(Math.min(64 * 1024, available));
            const { bytesRead } = await file.read(buffer, 0, buffer.length, position);

            if (!bytesRead) throw new Error("Recording file was truncated.");
            position += bytesRead;
            yield buffer.subarray(0, bytesRead);
          } else {
            if (current.final && Number.isFinite(end) && position < end)
              throw new Error("Recording ended before the requested range.");

            if (bounded || current.final) break;
            current = await source.wait(current.revision, signal);
          }
        }
      } finally {
        signal.removeEventListener("abort", stop);
        await file.close();
      }
    }

    const iterator = chunks();

    const stop = () => {
      // A paused consumer may never pull again. Release its descriptor on session cancellation.
      // Pending pulls report their own abort error; returning here is cleanup only.
      void iterator.return(undefined).catch(() => undefined);
    };

    signal.throwIfAborted();
    signal.addEventListener("abort", stop, { once: true });

    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await iterator.next();

          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (error) {
          controller.error(error);
        }
      },
      async cancel() {
        cancelled.abort();
        await iterator.return(undefined);
      },
    });

    return new Response(body, { status: range && Number.isFinite(end) ? 206 : 200, headers });
  };
}

/** A video PES spanning multiple TS packets while searching for its first H.264 slice. */
type PendingUnit = RecordingAccess & { data: Buffer; length: number; walked: number; sets: number };

/**
 * Adds the media facts of `source`'s bytes: one bounded scan of existing bytes, then only appended
 * bytes, and none it was given (`push`). No provider or ffprobe reads. `source` should be a
 * verified `recordingFile`. With `from`, it takes the file up there, after a gap: it knows the
 * program from then on, and no media time.
 */
export function indexRecording(path: string, source: RecordingFile, from = 0): RecordingIndex {
  let position = from;
  let carry = EMPTY_BUFFER;
  const tableInspector = createTableInspector();
  let awaitingPmt = false;
  let layout: Inspection | undefined;
  let first: number | undefined;
  let last: number | undefined;
  let maximum = 0;
  let uncertain = from > 0;
  let continuity: number | undefined;
  /** The PAT that reset the inspector, ready once its program table has been read. */
  let tables: { readonly from: number; ready: boolean } | null = null;
  /** The video PES being examined for an access point, allocated only when it spans packets. */
  let unit: PendingUnit | null = null;
  /** Each program table the recording has had, by signature, as first read. */
  const known = new Map<string, Inspection>();
  const access: RecordingAccess[] = [];
  let published: readonly RecordingAccess[] = [];
  const history: RecordingTable[] = [];
  let publishedTables: readonly RecordingTable[] = [];
  /** The clock wrapped, or there were too many points: no access point is published again. */
  let refused = false;
  /** Runs its work once every scan asked for before it has ended. */
  const queued = serialQueue();

  const recordAccess = (from: number, pts: number, tableLayout: Inspection) => {
    if (access.length >= ACCESS_LIMIT) refused = true;
    else access.push({ from, pts, layout: tableLayout });
  };

  // Adds a packet's PES bytes to `unit`, and decides once its first slice shows.
  const examine = (bytes: Uint8Array) => {
    if (!unit) return;
    const nextLength = unit.length + bytes.length;

    if (nextLength > unit.data.length) {
      let capacity = unit.data.length;

      while (capacity < nextLength) capacity *= 2;
      const grown = Buffer.allocUnsafe(capacity);
      unit.data.copy(grown, 0, 0, unit.length);
      unit.data = grown;
    }

    unit.data.set(bytes, unit.length);
    unit.length = nextLength;
    const verdict = accessUnit(unit.data, unit.length, unit);

    if (verdict === undefined && unit.length <= ACCESS_UNIT_BYTES) return;

    if (verdict) recordAccess(unit.from, unit.pts, unit.layout);
    unit = null;
  };

  /** The media facts of the bytes it has, which stay as they are when more come in. */
  const factsNow = () => {
    if (published.length !== access.length) published = access.slice();

    if (publishedTables.length !== history.length) publishedTables = history.slice();

    return {
      position,
      layout,
      // Only the observed presentation span is known, not the final frame's end or a seek map.
      media: !uncertain &&
        first !== undefined &&
        maximum > 0 && {
          duration: maximum / 90_000,
          presentation: { from: first / 90_000, to: (first + maximum) / 90_000 },
          ...(!refused && published.length > 0 && { access: published, tables: publishedTables }),
        },
    };
  };

  /**
   * Takes in the packets of `buffer`, the file's bytes from `base` on, and answers how much of it
   * that was: what is left, less than a packet, goes before the bytes that come next.
   */
  const take = (buffer: Uint8Array, base: number): number => {
    let offset = 0;

    while (offset + 188 <= buffer.length) {
      if (buffer[offset] !== 0x47) {
        uncertain = true;
        offset++;
        continue;
      }

      const at = base + offset;
      const packetOffset = offset;
      offset += 188;
      const b1 = buffer[packetOffset + 1]!;
      const b2 = buffer[packetOffset + 2]!;
      const pid = ((b1 & 31) << 8) | b2;
      const start = (b1 & 64) !== 0;

      // A transport-error PAT cannot establish the program whose clock we report.
      if (pid === 0 && (b1 & 0x80) !== 0) {
        uncertain = true;
        continue;
      }

      // A fresh table can change tracks after capture resumes. Reuse the existing parser.
      if (pid === 0 && start) {
        tableInspector.reset();
        awaitingPmt = true;
        tables = { from: at, ready: false };
      }

      // Indexing needs the declared codec family, not field/bit-depth refinement.
      const inspected = awaitingPmt ? tableInspector.pushPacket(buffer, packetOffset) : null;

      if (inspected) {
        awaitingPmt = false;

        // A new table can carry the program on, as when a provider adds a sound track. Its
        // clock is another stream when it moves to another PID, so the facts stop there.
        if (
          layout &&
          layout.signature !== inspected.signature &&
          clockOf(layout) !== clockOf(inspected)
        )
          uncertain = true;

        if (layout?.signature !== inspected.signature) {
          const seen = known.get(inspected.signature);

          // Tables that keep changing are refused like a flood of access points.
          if (history.length >= ACCESS_LIMIT || (!seen && known.size >= TABLE_LIMIT))
            refused = true;
          else {
            known.set(inspected.signature, seen ?? inspected);
            history.push({ from: tables?.from ?? at, layout: seen ?? inspected });
          }
        }

        layout = inspected;

        // The fresh inspector has read this PAT and its program table, both before here.
        if (tables) tables.ready = true;
      }

      const video = layout?.layout.video;
      const selected = layout && clockOf(layout);

      if (pid !== selected) continue;
      const b3 = buffer[packetOffset + 3]!;
      const adaptation = (b3 >> 4) & 3;

      if (b1 & 0x80 || adaptation === 0) uncertain = true;

      if (adaptation >= 2 && buffer[packetOffset + 4]! > 0 && buffer[packetOffset + 5]! & 0x80)
        uncertain = true;

      if (adaptation === 2 || adaptation === 0) continue;
      const counter = b3 & 15;

      if (continuity !== undefined && counter !== ((continuity + 1) & 15)) uncertain = true;
      continuity = counter;
      const payload = adaptation === 3 ? 5 + buffer[packetOffset + 4]! : 4;

      if (payload >= 188) continue;

      if (!start) {
        if (unit) examine(buffer.subarray(packetOffset + payload, packetOffset + 188));
        continue;
      }

      // The previous picture's PES ended undecided: it is not an access point.
      unit = null;
      // Its tables are this picture's only if no other picture starts between.
      const before = tables?.ready ? tables.from : null;
      tables = null;

      if (payload + 14 > 188) continue;
      const pesOffset = packetOffset + payload;
      const pesLen = 188 - payload;

      if (
        buffer[pesOffset] !== 0 ||
        buffer[pesOffset + 1] !== 0 ||
        buffer[pesOffset + 2] !== 1 ||
        !(buffer[pesOffset + 7]! & 0x80) ||
        buffer[pesOffset + 8]! < 5
      )
        continue;

      if (
        !(buffer[pesOffset + 9]! & 1) ||
        !(buffer[pesOffset + 11]! & 1) ||
        !(buffer[pesOffset + 13]! & 1)
      ) {
        uncertain = true;
        continue;
      }

      const pts = readPts(buffer, pesOffset + 9);

      if (first === undefined) first = pts;

      // Unwrap the 33-bit clock; small backwards steps are normal video reordering.
      const delta =
        last === undefined
          ? 0
          : ((((pts - last + 2 ** 32) % 2 ** 33) + 2 ** 33) % 2 ** 33) - 2 ** 32;

      if (delta < -180_000 || delta > 900_000) uncertain = true;
      const unwrapped: number = last === undefined ? pts : last + delta;
      last = unwrapped;
      maximum = Math.max(maximum, unwrapped - first);

      // How ffmpeg places a wrapped clock is not established; points stop there.
      if (unwrapped !== pts) refused = true;

      if (
        before === null ||
        !layout ||
        refused ||
        !video ||
        !H264_CODECS.has(video.codec) ||
        pid !== video.pid
      )
        continue;
      const flags = buffer[pesOffset + 7]! >> 6;

      // A decoding time other than the picture's own would need reordering facts we lack.
      if (
        flags === 3 &&
        (buffer[pesOffset + 8]! < 10 ||
          payload + 19 > 188 ||
          !(buffer[pesOffset + 14]! & buffer[pesOffset + 16]! & buffer[pesOffset + 18]! & 1) ||
          readPts(buffer, pesOffset + 14) !== pts)
      )
        continue;

      const tableLayout = known.get(layout.signature) ?? layout;
      const pes = buffer.subarray(pesOffset, packetOffset + 188);
      const scanState = { walked: 9 + buffer[pesOffset + 8]!, sets: 0 };
      const verdict = accessUnit(pes, pesLen, scanState);

      if (verdict === true) {
        recordAccess(before, pts, tableLayout);
      } else if (verdict === undefined && pesLen <= ACCESS_UNIT_BYTES) {
        const data = Buffer.allocUnsafe(Math.max(512, pesLen));
        data.set(pes, 0);
        unit = {
          from: before,
          pts,
          layout: tableLayout,
          data,
          length: pesLen,
          walked: scanState.walked,
          sets: scanState.sets,
        };
      }
    }

    return offset;
  };

  /** Scans `extent` from the bytes it has on. */
  const scan = async (extent: RecordingExtent, signal?: AbortSignal) => {
    signal?.throwIfAborted();

    if (position >= extent.bytes) {
      await statPinned(path, extent, signal);

      return;
    }

    const file = await open(path, "r");

    try {
      assertPinned(await file.stat({ bigint: true }), extent);

      const chunkSize = Math.min(SCAN_CHUNK_BYTES, extent.bytes - position);
      const buffer = Buffer.allocUnsafe(188 + chunkSize);
      let carryLen = carry.length;

      if (carryLen > 0) carry.copy(buffer, 0, 0, carryLen);

      try {
        while (position < extent.bytes) {
          signal?.throwIfAborted();
          const toRead = Math.min(chunkSize, extent.bytes - position);
          const { bytesRead } = await file.read(buffer, carryLen, toRead, position);
          signal?.throwIfAborted();

          if (!bytesRead) throw new Error("Recording file was truncated.");
          const dataLen = carryLen + bytesRead;
          const taken = take(buffer.subarray(0, dataLen), position - carryLen);
          carryLen = dataLen - taken;

          if (carryLen > 0 && taken > 0) buffer.copy(buffer, 0, taken, dataLen);
          position += bytesRead;
        }
      } finally {
        carry = carryLen > 0 ? Buffer.from(buffer.subarray(0, carryLen)) : EMPTY_BUFFER;
      }

      signal?.throwIfAborted();
    } finally {
      await file.close();
    }
  };

  const indexed = (signal?: AbortSignal) =>
    queued(async () => {
      signal?.throwIfAborted();
      let then: ReturnType<typeof factsNow> | undefined;

      const extent = await source.read(signal, () => {
        then = factsNow();
      });

      const interrupted = (extent.mediaRevision ?? 0) > 0;

      if (interrupted) uncertain = true;
      await scan(extent, signal);
      // More may have been pushed since the source took its bytes.
      const { layout, media } = then?.position === extent.bytes ? then : factsNow();
      const { duration = null, ...points } = (!interrupted && media) || {};

      return {
        ...extent,
        duration: extent.final ? null : duration,
        ...points,
        ...(layout && { layout }),
      };
    }, signal);

  return {
    read: indexed,
    wait: async (revision, signal) => {
      await source.wait(revision, signal);

      return indexed(signal);
    },
    push: (bytes) => {
      const data = carry.length > 0 ? Buffer.concat([carry, bytes]) : bytes;
      const taken = take(data, position - carry.length);
      // A copy: `bytes` is its owner's again after this.
      carry = Buffer.from(data.subarray(taken));
      position += bytes.length;
    },
  };
}

/** The PID whose timestamps a recording's media facts follow: its picture, else its first sound. */
function clockOf(inspection: Inspection): number | undefined {
  return inspection.layout.video?.pid ?? inspection.layout.audio[0]?.pid;
}

/**
 * Whether a PES's H.264 access unit, read so far, starts a fresh decoder: SPS and PPS before its
 * first slice, which is an IDR's first. Undefined until that slice shows. A non-IDR I slice is
 * not enough here, unlike a live start (clean-start.ts), because nothing has been decoded yet.
 */
function accessUnit(
  data: Uint8Array,
  length: number,
  state: { walked: number; sets: number },
): boolean | undefined {
  for (; state.walked + 4 < length; state.walked++) {
    const at = state.walked;

    if (data[at] !== 0 || data[at + 1] !== 0 || data[at + 2] !== 1) continue;
    const type = data[at + 3]! & 31;

    // SPS and PPS, as bits.
    if (type === 7 || type === 8) state.sets |= type === 7 ? 1 : 2;

    // first_mb_in_slice is 0 when its Exp-Golomb code starts with a one bit.
    if (type >= 1 && type <= 5) return type === 5 && state.sets === 3 && data[at + 4]! >= 0x80;
  }

  return undefined;
}
