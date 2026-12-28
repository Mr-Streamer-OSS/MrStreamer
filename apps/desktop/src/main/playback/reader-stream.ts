// The body of a response that reads what several readers share (./live-capture.ts and
// ./hls-capture.ts): it stops reading once, whichever comes first of its signal, its cancel and
// its own end.

export interface Reader {
  /** Whether it stopped reading. */
  readonly left: () => boolean;
  /** Stops reading, and releases what it held the first time. */
  readonly leave: () => void;
}

/**
 * A stream that `pull` fills only when read. `release` runs once, when the reader leaves; an
 * abort of `signal`, also one before now, leaves and fails the stream with the signal's reason.
 */
export function readerStream(
  signal: AbortSignal,
  release: () => void,
  pull: (controller: ReadableStreamDefaultController<Uint8Array>, reader: Reader) => Promise<void>,
): Reader & { readonly body: ReadableStream<Uint8Array> } {
  let left = false;
  let stream: ReadableStreamDefaultController<Uint8Array> | null = null;

  const leave = () => {
    if (left) return;
    left = true;
    signal.removeEventListener("abort", aborted);
    release();
  };

  const aborted = () => {
    leave();

    try {
      stream?.error(signal.reason);
    } catch {
      // Already closed.
    }
  };

  signal.addEventListener("abort", aborted, { once: true });
  const reader: Reader = { left: () => left, leave };

  const body = new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        stream = controller;

        if (signal.aborted) aborted();
      },
      pull: (controller) => pull(controller, reader),
      cancel: leave,
    },
    { highWaterMark: 0 },
  );

  return { ...reader, body };
}
