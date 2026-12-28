import { AppFailure } from "@mrstreamer/contracts/errors";
import type { PlaylistMapping } from "@mrstreamer/contracts/playlist";
import { streamFormat, type PlaylistStream } from "@mrstreamer/core/playlist/catalogue";
import { archiveAddress } from "@mrstreamer/core/playlist/catchup";
import {
  importPlaylist,
  inspectPlaylist,
  playlistDetails,
  unmappedEntry,
  type ImportedPlaylist,
} from "@mrstreamer/core/playlist/import";
import { playlistGuideLogin, playlistLogin } from "@mrstreamer/core/playlist/login";
import {
  m3uReader,
  waitForPlaylist,
  type PlaylistEntry,
  type PlaylistReading,
} from "@mrstreamer/core/playlist/m3u";
import {
  nextProviderRedirect,
  providerFetch,
  type GuideRequest,
  type LiveCatalogue,
  type Provider,
} from "@mrstreamer/core/provider";
import {
  CHECK_TIMEOUT_MS,
  PLAYLIST_TIMEOUT_MS,
  playlistLink,
  readText,
} from "@mrstreamer/mobile/accounts/playlist";

export { playlistSecrets, playlistUncertain } from "@mrstreamer/core/playlist/login";

// An M3U playlist link as a provider: the desktop app's playlist adapter, read as both phones read
// one (packages/mobile/accounts/playlist.ts). Its parsing, group mapping and exact title versions
// are core's. The link can hold a token: it stays here and in the Keychain, and what it holds is
// the login (`playlistLogin`).

export interface PlaylistAccount {
  readonly link: string;
  readonly mapping?: PlaylistMapping;
}

/** The whole guide download, as the desktop app allows it. */
const GUIDE_TIMEOUT_MS = 15 * 60_000;

/** A first line this long heads no playlist. */
const HEADER_CHARACTERS = 65_536;

// These reasons stay English here: errors.ts says them in the interface language.
const copy = () => ({
  refused:
    "Your provider refused this playlist link. Check it, or get a new one from your provider.",
  notAPlaylist: "The address answered, but not with a playlist.",
  tooLarge: "This playlist is larger than 64 MB, more than iPhone reads.",
  tooMany: "This playlist has more than 100,000 entries, more than iPhone reads.",
});

/** Each line with its ending, and what is left of the last. */
const LINES = /[^\r\n]*(?:\r\n|\r|\n|$)/g;

/** The last read: its import, and its entries until Settings inspects an unmapped one. */
interface Read {
  readonly snapshot: ImportedPlaylist;
  /** The snapshot's channels, without their addresses. */
  readonly channels: LiveCatalogue;
  /** How often the link had been refused when this read began. */
  readonly refusals: number;
  entries: readonly PlaylistEntry[] | null;
  inspected: ImportedPlaylist | null;
}

export function playlistProvider(
  account: PlaylistAccount,
  options: { readonly userAgent: string; readonly fetch: typeof fetch },
): Provider {
  const get = providerFetch(options.fetch, playlistLogin(account.link));
  const guideLogin = playlistGuideLogin(account.link);
  const getGuide = providerFetch(options.fetch, guideLogin);
  const origin = new URL(account.link).origin;

  const playlist = playlistLink(account.link, {
    userAgent: options.userAgent,
    copy,
    dropAborted: true,
  });

  let last: Read | null = null;
  /** How often the link was refused: so may be every live address read before the last time. */
  let refusals = 0;
  let titleAddresses = new Set<string>();
  /** The read under way, shared by every call that needs one. */
  let reading: PlaylistReading<Read> | null = null;

  /** `url`'s answer, its network and HTTP failures typed, its redirects held to `from`. */
  const open = (url: string, timeoutMs: number, signal?: AbortSignal, from = url, request = get) =>
    playlist.open(
      (init) => request(url, init, from),
      timeoutMs,
      signal,
      url === account.link
        ? () => {
            // The link refused or gone, as a revoked or expired token is: no later try helps.
            refusals++;
            // A read under way began before this: the next call reads afresh.
            reading = null;

            return playlist.refused();
          }
        : null,
    );

  // Once every caller leaves, a retry can own the slot before the old read finishes.
  function releaseRead(stop: AbortController) {
    if (reading?.stop === stop) reading = null;
  }

  const wait = (read: PlaylistReading<Read>, signal: AbortSignal | undefined) =>
    waitForPlaylist(read, signal, () => releaseRead(read.stop));

  /** Whether the link was refused and no read begun after that has succeeded. */
  const linkIsRefused = () => refusals > 0 && last?.refusals !== refusals;

  /** What a read the link was refused during answers: the read begun after that, or the refusal. */
  function sinceRefusal(): Read {
    if (!last || linkIsRefused()) throw playlist.refused();

    return last;
  }

  /**
   * The playlist, read again, until `signal` gives up waiting. Calls while a read runs share it,
   * and it stops once every one of them has given up, so the next call reads afresh. One the link
   * was refused during answers neither its list nor its failure (`sinceRefusal`).
   */
  function fresh(signal?: AbortSignal): Promise<Read> {
    signal?.throwIfAborted();

    if (reading) return wait(reading, signal);

    const stop = new AbortController();
    const refusalsBefore = refusals;

    const promise = (async () => {
      try {
        const answer = await open(account.link, PLAYLIST_TIMEOUT_MS, stop.signal);
        const entries = await playlist.entries(answer, stop.signal);
        // The last caller can leave between the body's end and here: nothing of it is kept.
        stop.signal.throwIfAborted();

        if (refusalsBefore !== refusals) return sinceRefusal();

        const snapshot = account.mapping
          ? importPlaylist(entries, account.mapping)
          : importPlaylist(entries.map(unmappedEntry));

        const { categories, channels } = snapshot.live;

        const read: Read = {
          snapshot,
          channels: { categories, channels },
          refusals: refusalsBefore,
          entries: account.mapping ? null : entries,
          inspected: account.mapping ? snapshot : null,
        };

        last = read;
        titleAddresses = new Set([...snapshot.files.values()].map((file) => file.url));

        return read;
      } catch (cause) {
        if (stop.signal.aborted) throw cause;

        if (refusalsBefore !== refusals) return sinceRefusal();
        throw playlist.unreachable(cause);
      } finally {
        releaseRead(stop);
      }
    })();

    reading = { stop, promise, waiting: 0 };

    return wait(reading, signal);
  }

  /** The last read, or a fresh one when there is none yet. */
  const lastRead = async (signal?: AbortSignal) => last ?? (await fresh(signal));

  /** The first line, read alone and afresh: whether the link is a playlist, and its guide. */
  async function firstLine(signal?: AbortSignal) {
    const { body } = await open(account.link, CHECK_TIMEOUT_MS, signal);
    const reader = m3uReader();
    let characters = 0;

    await playlist.typed(signal, () =>
      readText(
        body,
        (text, _bytes, done) => {
          if (done) {
            reader.push(text);
            reader.end();

            return true;
          }

          // Line by line, up to the first that says: a piece can hold the whole playlist.
          for (const [line] of text.matchAll(LINES)) {
            characters += line.length;

            if (characters > HEADER_CHARACTERS) return true;
            reader.push(line);

            if (reader.playlist !== null) return true;
          }

          return false;
        },
        signal,
      ),
    );

    return { playlist: reader.playlist === true, guideUrl: reader.guideUrl };
  }

  async function streamOf(channelId: string, signal?: AbortSignal): Promise<PlaylistStream> {
    const known = last?.snapshot.live.streams.get(channelId);

    if (known) return known;
    // Channels shown from the copy saved at launch, before this adapter read the playlist.
    const stream = (await fresh(signal)).snapshot.live.streams.get(channelId);

    if (!stream) throw new AppFailure({ kind: "channel-not-found", channelId });

    return stream;
  }

  /**
   * The guide the playlist names, held to the link as a redirect from it is, and its redirects
   * too (`from`): an https link's login goes to no http address (`nextProviderRedirect`), as an
   * HLS playlist's segments are held to its address. What counts as that login is
   * `playlistGuideLogin`.
   */
  async function guideRequest(signal?: AbortSignal): Promise<GuideRequest> {
    const first = await firstLine(signal);

    if (!first.playlist) throw playlist.notAPlaylist();

    if (!first.guideUrl) return { kind: "none" };
    let url: string;

    try {
      url = nextProviderRedirect({
        original: account.link,
        current: account.link,
        location: first.guideUrl,
        followed: 0,
        login: guideLogin,
      });
    } catch {
      throw new AppFailure({
        kind: "unreachable",
        server: origin,
        detail: "The playlist names an unencrypted guide address with your login in it.",
      });
    }

    return {
      kind: "request",
      url,
      headers: { "User-Agent": options.userAgent },
      from: account.link,
    };
  }

  return {
    async authenticate(signal) {
      if (!(await firstLine(signal)).playlist) {
        throw new AppFailure({
          kind: "incomplete-login",
          detail: "This address isn't a playlist. A server address needs a username and password.",
        });
      }

      return { state: "active", expiresAt: null, maxConnections: null, activeConnections: null };
    },

    async liveCatalogue(signal) {
      return (await fresh(signal)).channels;
    },

    liveStream: streamOf,

    /** None once the link was refused, until a read begun after that. */
    currentLiveStream: (channelId) =>
      linkIsRefused() ? undefined : last?.snapshot.live.streams.get(channelId),

    currentLiveRefusal: () => (linkIsRefused() ? playlist.refused() : undefined),

    currentLiveCatalogue: () => last?.channels,

    async archiveStream(channelId, window, signal) {
      const stream = await streamOf(channelId, signal);
      const recording = stream.catchup && archiveAddress(stream.catchup, window, Date.now());

      if (!recording) throw new AppFailure({ kind: "catch-up", reason: "none" });

      return {
        url: recording.url,
        start: recording.start,
        format: streamFormat(recording.url) ?? stream.format,
        headers: stream.headers,
      };
    },

    request(url, init, from = url) {
      // A title's file address holds a login of its own, as the desktop app's adapter counts it.
      return titleAddresses.has(from)
        ? providerFetch(options.fetch, playlistLogin(account.link, from))(url, init, from)
        : get(url, init, from);
    },

    liveGuideRequest: guideRequest,

    async liveGuide(signal) {
      const request = await guideRequest(signal);

      if (request.kind === "none") return request;

      return {
        kind: "document",
        ...(await open(request.url, GUIDE_TIMEOUT_MS, signal, request.from, getGuide)),
      };
    },

    async onDemandCatalogue(signal) {
      return (await fresh(signal)).snapshot.catalogue;
    },

    /** The last read inspected for Settings, or with `refresh` a fresh one. */
    async playlistImport(signal, refresh) {
      const read = refresh ? await fresh(signal) : await lastRead(signal);
      signal?.throwIfAborted();

      if (!read.inspected) {
        read.inspected = inspectPlaylist(read.entries ?? []);
        read.entries = null;
      }

      return read.inspected;
    },

    async movieDetails(id, signal) {
      return playlistDetails((await lastRead(signal)).snapshot, "movies", id);
    },

    async seriesDetails(id, signal) {
      return playlistDetails((await lastRead(signal)).snapshot, "series", id);
    },

    async titleFile(kind, id, _container, signal) {
      const file = (await lastRead(signal)).snapshot.files.get(id);

      if (!file || file.kind !== kind)
        throw new AppFailure({ kind: "title-not-found", titleId: id });

      return file;
    },
  };
}
