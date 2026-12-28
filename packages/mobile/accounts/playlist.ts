import { AppFailure } from "@mrstreamer/contracts/errors";
import { m3uReader, type PlaylistEntry } from "@mrstreamer/core/playlist/m3u";
import { bodySize, describeNetworkError } from "@mrstreamer/core/xtream";

// How both mobile apps read a playlist link: asked for within a time, read as it arrives through
// TextDecoder, and always under core's mapping limits, so a playlist too large for the phone fails
// saying so instead of exhausting its memory. Each app builds its own reader or provider on this,
// and says the failures in its own words.

/** Reading the first line, to check the link answers with a playlist or for its guide. */
export const CHECK_TIMEOUT_MS = 15_000;

/** Reading the whole playlist. */
export const PLAYLIST_TIMEOUT_MS = 90_000;

export const PLAYLIST_BYTES = 64 * 1024 * 1024;
export const PLAYLIST_ENTRIES = 100_000;

/** A first line this long heads no playlist. */
export const HEADER_BYTES = 65_536;

/** What a playlist host answers a link it no longer serves with. */
const REFUSED: ReadonlySet<number> = new Set([401, 403, 404, 410]);

/** What an app says of a link it can't read. */
export interface PlaylistCopy {
  readonly refused: string;
  readonly notAPlaylist: string;
  readonly tooLarge: string;
  readonly tooMany: string;
}

/** What a read that also checks the link does with its first line, before any size limit counts. */
export interface FirstLineCheck {
  /** Told once, when it is in and starts a playlist. */
  readonly passed: () => void;
  /** What an answer that starts none within `HEADER_BYTES` fails with. */
  readonly failure: () => AppFailure;
}

type Body = ReadableStream<Uint8Array>;

/**
 * Hands `take` the text of `body` as it arrives, with the bytes read so far, until it answers
 * true or, with what was left as `done`, the body ends. However that goes, the body is let go of.
 * An aborted `signal` ends it at once, text already buffered included. A piece that goes past the
 * first `cut` bytes is handed over in two, so `take` can judge those without any byte after them.
 */
export async function readText(
  body: Body,
  take: (text: string, bytes: number, done: boolean) => boolean,
  signal?: AbortSignal,
  cut = 0,
): Promise<void> {
  const pieces = body.getReader();

  const cancel = () => {
    void pieces.cancel().catch(() => {});
  };

  const decoder = new TextDecoder();
  let bytes = 0;
  signal?.addEventListener("abort", cancel, { once: true });

  try {
    // One aborted before the listener was added cancels nothing: a silent body would never end.
    signal?.throwIfAborted();

    for (;;) {
      const { done, value } = await pieces.read();
      signal?.throwIfAborted();

      if (done) {
        take(decoder.decode(), bytes, true);

        return;
      }

      const before = cut - bytes;

      const parts =
        before > 0 && before < value.byteLength
          ? [value.subarray(0, before), value.subarray(before)]
          : [value];

      for (const part of parts) {
        bytes += part.byteLength;

        if (take(decoder.decode(part, { stream: true }), bytes, false)) return;
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
  }
}

/** Reads the playlist at `link`. `copy` is asked at each failure, for the language of then. */
export function playlistLink(
  link: string,
  options: {
    readonly userAgent: string;
    readonly copy: () => PlaylistCopy;
    /**
     * Whether `open` asks nothing for a caller that already gave up, and drops an answer that
     * comes once it has. Without it the caller's signal only reaches the request, and an answer
     * that comes anyway is given: its caller tells a late one itself.
     */
    readonly dropAborted?: boolean;
  },
) {
  const server = new URL(link).origin;

  /** A lost connection or a timeout, with no address beyond the link's origin. */
  const unreachable = (cause: unknown) =>
    cause instanceof AppFailure
      ? cause
      : new AppFailure({ kind: "unreachable", server, detail: describeNetworkError(cause) });

  const refused = () =>
    new AppFailure({ kind: "incomplete-login", detail: options.copy().refused });

  const notAPlaylist = () =>
    new AppFailure({ kind: "unreachable", server, detail: options.copy().notAPlaylist });

  const tooLarge = () => new AppFailure({ kind: "unexpected", detail: options.copy().tooLarge });
  const tooMany = () => new AppFailure({ kind: "unexpected", detail: options.copy().tooMany });

  /** `work`'s answer, or its failure typed: as it came once `signal` is aborted. */
  async function typed<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw unreachable(cause);
    }
  }

  /**
   * The body `send` gets, its network and HTTP failures typed. `refusal` says what an answer that
   * the link is no longer served fails with, or null for an address other than the link's. With
   * `dropAborted`, an answer that comes once `signal` is aborted says nothing: only its body is
   * let go of.
   */
  async function open(
    send: (init: RequestInit) => Promise<Response>,
    timeoutMs: number,
    signal?: AbortSignal,
    refusal: (() => AppFailure) | null = refused,
  ): Promise<{ readonly body: Body; readonly size: number | null }> {
    if (options.dropAborted) signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);

    const response = await typed(signal, () =>
      send({
        headers: { "User-Agent": options.userAgent },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }),
    );

    if (options.dropAborted && signal?.aborted) {
      void response.body?.cancel().catch(() => {});
      throw signal.reason;
    }

    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {});

      if (refusal && REFUSED.has(response.status)) throw refusal();
      throw new AppFailure({ kind: "provider-error", status: response.status });
    }

    return { body: response.body, size: bodySize(response) };
  }

  /**
   * Hands `take` the entries of `body` as they arrive, within the limits, until it answers true.
   * Whether the text read is a playlist: one that says it isn't fails, an empty one is not. With
   * `check`, both fail as it says.
   */
  async function read(
    body: Body,
    take: (found: readonly PlaylistEntry[]) => boolean,
    signal?: AbortSignal,
    check?: FirstLineCheck,
  ): Promise<boolean> {
    const reader = m3uReader();
    let entries = 0;
    let unchecked = check;

    await readText(
      body,
      (text, bytes, done) => {
        if (bytes > PLAYLIST_BYTES) throw tooLarge();
        const found = reader.push(text);

        if (done) found.push(...reader.end());

        if (unchecked) {
          if (reader.playlist) {
            unchecked.passed();
            unchecked = undefined;
          } else if (reader.playlist === false || done || bytes > HEADER_BYTES)
            throw unchecked.failure();
        }

        entries += found.length;

        if (entries > PLAYLIST_ENTRIES) throw tooMany();

        if (take(found)) return true;

        if (reader.playlist === false) throw notAPlaylist();

        return false;
      },
      signal,
      // The longest first line and its ending: a longer one fails however its bytes arrive, and
      // before the size limit counts.
      check && HEADER_BYTES + 1,
    );

    return reader.playlist === true;
  }

  /**
   * Every entry of an `open`ed playlist. With `check`, an answer that starts no playlist fails as
   * it says, however large it says it is.
   */
  async function entries(
    { body, size }: { readonly body: Body; readonly size: number | null },
    signal?: AbortSignal,
    check?: FirstLineCheck,
  ): Promise<PlaylistEntry[]> {
    const oversized = size !== null && size > PLAYLIST_BYTES;

    if (oversized && !check) {
      void body.cancel().catch(() => {});
      throw tooLarge();
    }

    const all: PlaylistEntry[] = [];

    const playlist = await read(
      body,
      (found) => {
        all.push(...found);

        return false;
      },
      signal,
      check && {
        failure: check.failure,
        passed() {
          if (oversized) throw tooLarge();
          check.passed();
        },
      },
    );

    if (!playlist) throw notAPlaylist();

    return all;
  }

  return { unreachable, refused, notAPlaylist, typed, open, read, entries };
}
