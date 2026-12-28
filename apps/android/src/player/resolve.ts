import { AppFailure } from "@mrstreamer/contracts/errors";
import { adultIn } from "@mrstreamer/core/adult";
import { archiveHolds } from "@mrstreamer/core/catchup";
import { archiveAddress } from "@mrstreamer/core/playlist/catchup";
import {
  playlistCatalogue,
  streamFormat,
  type PlaylistStream,
} from "@mrstreamer/core/playlist/catalogue";
import { unmappedEntry } from "@mrstreamer/core/playlist/import";
import { playlistLogin } from "@mrstreamer/core/playlist/login";
import type { PlaylistEntry } from "@mrstreamer/core/playlist/m3u";
import { providerFetch, type LiveStream } from "@mrstreamer/core/provider";
import { xtreamProvider } from "@mrstreamer/core/xtream";
import { PLAYLIST_TIMEOUT_MS, playlistLink } from "@mrstreamer/mobile/accounts/playlist";
import type { Credentials } from "../platform/credentials.ts";
import type { PlayIntent } from "./intent.ts";
import type { Admission, PlaybackMode, StreamFormat } from "./native.ts";

// From an intent to the address the native player opens, read from the source's protected login
// each time. Xtream addresses are core's; a playlist's channel is found by reading the playlist
// again until its entry, under the limits the app's playlist reader keeps
// (packages/mobile/accounts/playlist.ts).

/** An admission without its attempt: what an intent plays. */
export type StreamRequest = Omit<Admission, "attempt">;

export type Resolve = ((intent: PlayIntent, signal: AbortSignal) => Promise<StreamRequest>) & {
  /** Fresh provider accounting before one extra bounded relay reader. Unknown budgets refuse. */
  readonly canOverlap?: (sourceId: string, signal: AbortSignal) => Promise<boolean>;
  /** Whether `intent` is a channel its source by now lists for adults, which nothing plays. */
  readonly refuses?: (intent: PlayIntent) => boolean;
};

export interface ResolvePlatform {
  readonly credentials: Credentials;
  readonly fetch: typeof fetch;
  readonly userAgent: string;
  readonly now: () => number;
}

const copy = () => ({
  refused:
    "Your provider refused this playlist link. Check it, or get a new one from your provider.",
  notAPlaylist: "The address answered, but not with a playlist.",
  tooLarge: "This playlist is larger than 64 MB, more than the phone reads.",
  tooMany: "This playlist has more than 100,000 entries, more than the phone reads.",
});

/**
 * The playlist's stream for `channelId`, reading the playlist only as far as its entry. Channel
 * ids depend only on the entries before them, so the catalogue of what is read so far, its entries
 * cleaned as the app's playlist reader cleans them (`unmappedEntry`), names it as the whole
 * playlist's does.
 */
async function playlistStream(
  link: string,
  channelId: string,
  platform: ResolvePlatform,
  signal: AbortSignal,
): Promise<PlaylistStream> {
  const { open, read, typed } = playlistLink(link, { userAgent: platform.userAgent, copy });
  const get = providerFetch(platform.fetch, playlistLogin(link));
  const { body } = await open((init) => get(link, init), PLAYLIST_TIMEOUT_MS, signal);
  const entries: PlaylistEntry[] = [];
  let stream: PlaylistStream | undefined;

  // An entry names the channel only when the id starts with its tvg-id, else its name, else the
  // "Channel <n>" one without either gets: the catalogue is worked out again only after such an
  // entry, not after every piece read.
  const couldName = (entry: PlaylistEntry) => {
    const base = entry.attributes["tvg-id"] || entry.name || entry.attributes["tvg-name"];

    return channelId.startsWith(base || "Channel ");
  };

  const found = (latest: readonly PlaylistEntry[]) => {
    const more = latest.map(unmappedEntry);
    entries.push(...more);

    if (!more.some(couldName)) return;
    const { categories, channels, streams } = playlistCatalogue(entries);
    const channel = channels.find((each) => each.id === channelId);

    // One for adults by now is not listed, whatever list it was chosen from.
    if (channel && adultIn(categories)(channel))
      throw new AppFailure({ kind: "channel-not-found", channelId });

    return streams.get(channelId);
  };

  await typed(signal, () =>
    read(body, (latest) => {
      stream = found(latest);

      return stream !== undefined;
    }),
  );

  if (!stream) throw new AppFailure({ kind: "channel-not-found", channelId });

  return stream;
}

/** Resolves intents for the sources whose logins `platform.credentials` holds. */
export function sourceStreams(platform: ResolvePlatform): Resolve {
  const resolve: Resolve = async (intent, signal) => {
    if (intent.kind === "file") {
      return {
        url: `file://${intent.path.split("/").map(encodeURIComponent).join("/")}`,
        headers: {},
        format: "progressive",
        mode: "file",
        startMs: intent.resumeAt ?? 0,
        path: intent.path,
      };
    }

    const { sourceId } = intent;

    if (
      intent.kind === "catch-up" &&
      !archiveHolds(intent.days, intent.window.start, platform.now())
    )
      throw new AppFailure({ kind: "catch-up", reason: "outside", days: intent.days });
    const authority = await platform.credentials.read(sourceId);
    signal.throwIfAborted();

    if (!authority) throw new AppFailure({ kind: "needs-secret", subscriptionId: sourceId });

    const request = (
      stream: Pick<LiveStream, "url" | "headers">,
      format: StreamFormat,
      mode: PlaybackMode,
      startMs = 0,
    ): StreamRequest => ({
      url: stream.url,
      headers: { "User-Agent": platform.userAgent, ...stream.headers },
      format,
      mode,
      startMs,
      sourceId,
    });

    /**
     * A recording starting at `start` plays from the intent's `from`, else its window's start.
     * It ends with the window only when every bound is a safe integer and they are in order.
     */
    const recording = (
      stream: Pick<LiveStream, "url" | "headers">,
      format: StreamFormat,
      start: number,
    ): StreamRequest => {
      if (intent.kind !== "catch-up") return request(stream, format, "archive");

      const { window } = intent;
      const archiveDurationMs = window.end - start;

      const trusted =
        [start, window.start, window.end, archiveDurationMs].every(Number.isSafeInteger) &&
        start <= window.start &&
        window.start < window.end;

      return {
        ...request(stream, format, "archive", Math.max(0, (intent.from ?? window.start) - start)),
        ...(trusted && { archiveDurationMs }),
      };
    };

    if (authority.kind === "xtream") {
      const provider = xtreamProvider(authority, {
        userAgent: platform.userAgent,
        fetch: platform.fetch,
      });

      switch (intent.kind) {
        case "live": {
          const stream = await provider.liveStream(intent.channelId, signal);

          return request(stream, stream.format, "live");
        }

        case "catch-up": {
          const stream = await provider.archiveStream(intent.channelId, intent.window, signal);

          return recording(stream, stream.format, stream.start);
        }

        case "title": {
          const file = await provider.titleFile(intent.media, intent.id, intent.container, signal);

          return request(file, "progressive", "title", intent.resumeAt);
        }
      }
    }

    // A playlist link lists its channels; its movies and series aren't read on Android yet.
    if (intent.kind === "title")
      throw new AppFailure({ kind: "title-not-found", titleId: intent.id });
    const stream = await playlistStream(authority.link, intent.channelId, platform, signal);

    if (intent.kind === "live") return request(stream, stream.format, "live");

    const archive = stream.catchup
      ? archiveAddress(stream.catchup, intent.window, platform.now())
      : null;

    if (!archive) throw new AppFailure({ kind: "catch-up", reason: "none" });

    return recording(
      { url: archive.url, headers: stream.headers },
      streamFormat(archive.url) ?? stream.format,
      archive.start,
    );
  };

  return Object.assign(resolve, {
    async canOverlap(sourceId: string, signal: AbortSignal) {
      const authority = await platform.credentials.read(sourceId);
      signal.throwIfAborted();

      if (authority?.kind !== "xtream") return false;

      const account = await xtreamProvider(authority, {
        userAgent: platform.userAgent,
        fetch: platform.fetch,
      }).authenticate(signal);

      signal.throwIfAborted();

      return (
        account.state === "active" &&
        account.maxConnections !== null &&
        account.activeConnections !== null &&
        account.maxConnections - account.activeConnections >= 1
      );
    },
  });
}
