// Captures a live channel to a file as the provider sends it: the MPEG-TS packets themselves, every
// program, sound and subtitle track kept byte for byte, with nothing decoded or drawn. An HLS
// channel's segments go into the file one after another, read through the same clear muxed MPEG-TS
// subset playback reads (../playback/hls-ts-input.ts); a discontinuity stays in the file as the
// provider sent it. Each read waits for the write before it, so no more than one piece of the
// stream is ever held here; an HLS stream it shares keeps its last few segments there too
// (../playback/hls-capture.ts). Capture that goes on after a gap appends to the file it wrote
// before, starting again from a program table, as a discontinuity does. A stream that plays
// meanwhile is read from what Watch reads (../playback/live-capture.ts), not asked of the provider
// again: an MPEG-TS stream's request, and an HLS stream's playlist and segments. A recording that
// reads too slowly to keep up with an MPEG-TS stream it shares ends as cut by the disk.
import { fstat } from "node:fs";
import { open, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { StreamFailure, StreamFormat } from "@mrstreamer/contracts/playback";
import type { RecordingCut } from "@mrstreamer/contracts/recordings";
import type { Provider } from "@mrstreamer/core/provider";
import { t } from "@mrstreamer/core/i18n";
import { createInspector } from "../playback/inspect.ts";
import { HlsInputFailure, openHlsTsInput } from "../playback/hls-ts-input.ts";
import { classify } from "../services/playback.ts";
import type { FileIdentity } from "../playback/file-source.ts";
import { FellBehind, type LiveCaptures } from "../playback/live-capture.ts";

/** How long the provider may send nothing before a recording counts its stream as broken. */
const SILENCE_MS = 15_000;

/**
 * Waits before asking again after a refusal: a provider can take a moment to free the slot of a
 * stream that just closed, as Watch's does when the viewer stops it to record.
 */
const REFUSED_RETRY_MS: readonly number[] = [500, 1500];

/** How much of a stream may pass before its program table, while capture starts. */
const START_LIMIT = { bytes: 4 * 1024 * 1024, ms: 15_000 };

/** One of a channel's streams, as its provider gave it. */
export interface CaptureSource {
  readonly url: string;
  readonly format: StreamFormat;
  readonly headers: Readonly<Record<string, string>>;
  /** The live capture the stream is read through; null to ask the provider directly. */
  readonly shared?: string | null;
  /**
   * Of a multivariant HLS stream it shares, the variant Watch holds, as the playlist names it:
   * the one recorded.
   */
  readonly variant?: string | null;
  /** Whether it was admitted to share what reads `shared` now. */
  readonly joining?: boolean;
}

/** Live captures and who the recording reads them as, for a source's `shared`. */
interface Sharing {
  readonly request: LiveCaptures["Service"]["request"];
  readonly resource: LiveCaptures["Service"]["resource"];
  readonly owner: string;
}

/** Why capture couldn't start: what the provider answered, as playback names it. */
export class CaptureFailure extends Error {
  readonly failure: StreamFailure;
  constructor(failure: StreamFailure) {
    super(failure.kind);
    this.failure = failure;
  }
}

/** Why capture couldn't write its file: the system's own words, which say why. */
class DiskFailure extends Error {}

const diskFailure = (cause: unknown) =>
  new DiskFailure(cause instanceof Error ? cause.message : String(cause));

/**
 * Why a capture under way ended: at its stop time, as asked, cut short, out of the room `room`
 * allows, `ended`, as an HLS playlist says its stream is over, or `closed`, as the provider ended
 * its answer cleanly, where `stream` is one that broke or fell silent.
 */
export type CaptureEnd =
  "until" | "aborted" | "space" | "ended" | "closed" | Exclude<RecordingCut, "quit">;

export interface Capture {
  /** Bytes on disk so far. */
  bytes(): number;
  /** When the last bytes were written, or capture began: what came after, until it ended, was lost. */
  lastWrite(): number;
  /** Which of the sources it captures, by its place among them. */
  readonly source: number;
  /** Which file it writes, or null while the system hasn't said. */
  file(): FileIdentity | null;
  /** Settles once the provider's request has ended and the file is closed, never rejecting. */
  readonly ended: Promise<CaptureEnd>;
}

/**
 * Starts capturing the first of `sources` that sends a program table, from now until `until` or
 * `signal`, while `room` allows another write. Answers once the table is in a new file at `path`,
 * or with `append`, after what that file holds. Throws `CaptureFailure` when no source does, or
 * `DiskFailure` when the file can't be written, with the file left as it was before (none, when
 * it was new) and every source's request ended.
 */
export async function startCapture(
  sources: readonly CaptureSource[],
  path: string,
  options: {
    readonly request: Provider["request"];
    readonly userAgent: string;
    readonly until: number;
    readonly signal: AbortSignal;
    /**
     * Told each piece once it is on disk, with its place in the file, before the next is asked
     * for: a source tried after one that failed writes from where that began. Must not throw.
     */
    readonly wrote: (bytes: Uint8Array, at: number) => void;
    readonly room: () => boolean;
    readonly append?: boolean;
    readonly captures?: Sharing;
  },
): Promise<Capture> {
  // Appending takes the file as it is, or makes it when it went. Not in append mode, which
  // Windows opens without the right to truncate it.
  const file = await (
    options.append
      ? open(path, "r+").catch((cause: unknown) =>
          cause instanceof Error && "code" in cause && cause.code === "ENOENT"
            ? open(path, "wx")
            : Promise.reject(cause),
        )
      : open(path, "wx")
  ).catch((cause: unknown) => {
    throw diskFailure(cause);
  });

  // Where an append begins, and where a failed one cuts back to: unknown, nothing is written.
  const before = options.append
    ? await file.stat().then(
        ({ size }) => size,
        async (cause: unknown) => {
          await file.close().catch(() => {});
          throw diskFailure(cause);
        },
      )
    : 0;

  let identity: FileIdentity | null = null;
  // Nothing waits for this, on a drive that may not answer. Not asked of `file` itself, whose close
  // would wait for it.
  fstat(file.fd, { bigint: true }, (error, found) => {
    if (!error) identity = { device: found.dev.toString(), inode: found.ino.toString() };
  });

  // The stop time also ends a start that takes that long.
  const deadline = AbortSignal.timeout(Math.max(0, options.until - Date.now()));
  let written = before;
  let wroteAt = Date.now();

  // Every byte, at its offset: a source that failed before leaves the file emptied, but not its
  // position.
  const write = async (chunk: Uint8Array) => {
    let offset = 0;

    while (offset < chunk.length) {
      const { bytesWritten } = await file
        .write(chunk, offset, chunk.length - offset, written)
        .catch((cause: unknown) => {
          throw diskFailure(cause);
        });

      if (bytesWritten === 0) throw new DiskFailure("Nothing could be written.");
      const at = written;
      written += bytesWritten;
      wroteAt = Date.now();
      options.wrote(chunk.subarray(offset, offset + bytesWritten), at);
      offset += bytesWritten;
    }
  };

  /** Cuts the file back to `before`: one that can't be would keep what a failed source wrote. */
  const cutBack = () => file.truncate(before).then(() => null, diskFailure);
  let last: unknown = new CaptureFailure({ kind: "unavailable", status: 404 });

  for (const [index, source] of sources.entries()) {
    const stop = new AbortController();
    const signal = AbortSignal.any([options.signal, deadline, stop.signal]);
    let opened: Opened | null = null;

    try {
      opened = await openSource(source, options, signal);
      await startTable(opened.chunks, write, signal);

      return {
        bytes: () => written,
        lastWrite: () => wroteAt,
        source: index,
        file: () => identity,
        ended: run(opened, write, file, stop, deadline, options),
      };
    } catch (cause) {
      stop.abort();
      await opened?.close();
      last = cause;

      if (cause instanceof DiskFailure || options.signal.aborted || deadline.aborted) break;
      const cut = await cutBack();

      if (cut) {
        last = cut;
        break;
      }

      written = before;
    }
  }

  if (options.append) last = (await cutBack()) ?? last;
  await file.close().catch(() => {});

  if (!options.append) await rm(path, { force: true });

  if (last instanceof DiskFailure) throw last;

  if (deadline.aborted && !options.signal.aborted)
    throw new CaptureFailure({
      kind: "network",
      detail: t("The stop time passed while it started."),
    });

  if (options.signal.aborted) throw new CaptureFailure({ kind: "network", detail: t("Stopped.") });
  throw new CaptureFailure(last instanceof CaptureFailure ? last.failure : failureOf(last));
}

/**
 * A source's stream, in order, and what ends its request, once the signal it opened with aborts.
 * `ends`: the stream running out means it is over, as an HLS playlist's end says.
 */
interface Opened {
  readonly chunks: AsyncGenerator<Uint8Array, void, undefined>;
  close(): Promise<void>;
  readonly ends?: boolean;
}

async function openSource(
  source: CaptureSource,
  options: {
    readonly request: Provider["request"];
    readonly userAgent: string;
    readonly captures?: Sharing;
  },
  signal: AbortSignal,
): Promise<Opened> {
  const ask = async (address: string, asked: AbortSignal) => {
    const headers = new Headers({ "User-Agent": options.userAgent, ...source.headers });
    const { shared } = source;
    const sharing = options.captures;

    for (let attempt = 0; ; attempt++) {
      const waiting = new AbortController();
      const timeout = setTimeout(() => waiting.abort(), SILENCE_MS);
      let answer: Response;
      const reading = AbortSignal.any([asked, waiting.signal]);

      const open = (at: string, opened: AbortSignal) =>
        options.request(at, { headers, signal: opened }, source.url);

      try {
        answer =
          !shared || !sharing
            ? await open(address, reading)
            : source.format === "hls"
              ? await sharing.resource(
                  shared,
                  sharing.owner,
                  address,
                  open,
                  reading,
                  source.joining,
                )
              : await sharing.request(
                  shared,
                  sharing.owner,
                  (opened) => open(address, opened),
                  reading,
                );
      } catch (cause) {
        if (waiting.signal.aborted && !asked.aborted)
          throw new CaptureFailure({
            kind: "network",
            detail: t("The provider did not answer in time."),
          });
        throw cause;
      } finally {
        // Once headers arrive, the body's own watchdog owns silence on this response.
        clearTimeout(timeout);
      }

      if (answer.ok) return answer;
      await answer.body?.cancel().catch(() => {});
      const failure = classify(answer.status);
      const delay = REFUSED_RETRY_MS[attempt];

      if (failure.kind !== "refused" || delay === undefined) throw new CaptureFailure(failure);
      await sleep(delay, undefined, { signal: asked });
    }
  };

  if (source.format === "hls") {
    const input = await openHlsTsInput(source.url, ask, signal, false, source.variant ?? null);

    const chunks = (async function* () {
      for await (const epoch of input.epochs) yield* epoch.chunks;
    })();

    return {
      chunks,
      close: async () => {
        await chunks.return().catch(() => {});
        await input.close();
      },
      ends: true,
    };
  }

  const answer = await ask(source.url, signal);
  const reader = answer.body?.getReader();

  if (!reader)
    throw new CaptureFailure({ kind: "network", detail: t("The provider sent nothing.") });

  const chunks = (async function* () {
    for (;;) {
      const next = await within(reader.read(), SILENCE_MS, signal);

      if (next.done) return;
      yield next.value;
    }
  })();

  return {
    chunks,
    close: async () => {
      await chunks.return().catch(() => {});
      await reader.cancel().catch(() => {});
    },
  };
}

/** Writes the stream until its program table has passed, or fails as playback would. */
async function startTable(
  chunks: Opened["chunks"],
  write: (chunk: Uint8Array) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  const inspector = createInspector();
  const deadline = Date.now() + START_LIMIT.ms;
  let size = 0;

  for (;;) {
    const next = await within(chunks.next(), Math.max(1, deadline - Date.now()), signal);

    if (next.done) break;
    await write(next.value);
    size += next.value.length;

    if (inspector.push(next.value)) return;

    if (inspector.notTransportStream || size > START_LIMIT.bytes) break;
  }

  throw new CaptureFailure({
    kind: "unsupported",
    detail: "The provider's stream has no MPEG-TS program to record.",
  });
}

/**
 * Writes the rest, then ends the request and flushes and closes the file before saying why it
 * ended. A file that couldn't be flushed or closed ends as cut by the disk, whatever ended it.
 */
async function run(
  opened: Opened,
  write: (chunk: Uint8Array) => Promise<void>,
  file: Awaited<ReturnType<typeof open>>,
  stop: AbortController,
  deadline: AbortSignal,
  options: { readonly signal: AbortSignal; readonly until: number; readonly room: () => boolean },
): Promise<CaptureEnd> {
  let end: CaptureEnd = "stream";
  // Its timer waits out a computer's sleep: the clock says when the stop time passed meanwhile.
  let late = false;

  for (;;) {
    const next = await opened.chunks.next().catch((cause: unknown) => {
      // Too slow for the stream it shares: what it missed is the disk's.
      if (cause instanceof FellBehind) end = "disk";

      return null;
    });

    if (next?.done) end = opened.ends ? "ended" : "closed";

    if (!next || next.done) break;

    if (Date.now() >= options.until) {
      late = true;
      break;
    }

    if (!options.room()) {
      end = "space";
      break;
    }

    const wrote = await write(next.value).then(
      () => true,
      () => false,
    );

    if (!wrote) {
      end = "disk";
      break;
    }
  }

  stop.abort();
  await opened.close();
  const cut = end === "stream" || end === "ended" || end === "closed";

  if (cut && options.signal.aborted) end = "aborted";
  else if (cut && (deadline.aborted || late)) end = "until";

  const flushed = await file.sync().then(
    () => true,
    () => false,
  );

  const closed = await file.close().then(
    () => true,
    () => false,
  );

  return flushed && closed ? end : "disk";
}

/** `promise`, or a `network` failure once `ms` pass or `signal` aborts first. */
async function within<A>(promise: Promise<A>, ms: number, signal: AbortSignal): Promise<A> {
  let timer: NodeJS.Timeout | undefined;
  let abort = () => {};

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new CaptureFailure({
                kind: "network",
                detail: t("The provider stopped sending."),
              }),
            ),
          ms,
        );
        abort = () => reject(new CaptureFailure({ kind: "network", detail: t("Stopped.") }));

        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

function failureOf(cause: unknown): StreamFailure {
  // Recorder-authored details stay on CaptureFailure; transport messages are not localized.
  if (cause instanceof HlsInputFailure)
    return cause.failure.kind === "network" ? { ...cause.failure, detail: "" } : cause.failure;

  return { kind: "network", detail: "" };
}
