import { AppFailure } from "@mrstreamer/contracts/errors";
import type { PlaylistMapping } from "@mrstreamer/contracts/playlist";
import { streamFormat, type PlaylistStream } from "@mrstreamer/core/playlist/catalogue";
import { archiveAddress } from "@mrstreamer/core/playlist/catchup";
import {
  importPlaylist,
  inspectPlaylist,
  playlistDetails,
  safeName,
  type ImportedPlaylist,
} from "@mrstreamer/core/playlist/import";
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
  type ProviderLogin,
} from "@mrstreamer/core/provider";
import { bodySize, describeNetworkError } from "@mrstreamer/core/xtream";

// An M3U playlist link as a provider: the desktop app's playlist adapter, read the way the phone
// reads (a body stream through TextDecoder) and always under the mapping limits, so a playlist
// too large for the phone fails saying so instead of exhausting its memory. Its parsing, group
// mapping and exact title versions are core's. The link can hold a token: it stays here and in
// the Keychain, and what it holds is the login (`playlistLogin`).

export interface PlaylistAccount {
  readonly link: string;
  readonly mapping?: PlaylistMapping;
}

/** Reading the first line, to check the link answers with a playlist or for its guide. */
const CHECK_TIMEOUT_MS = 15_000;
const PLAYLIST_TIMEOUT_MS = 90_000;

/** The whole guide download, as the desktop app allows it. */
const GUIDE_TIMEOUT_MS = 15 * 60_000;

/** Core's mapping limits, for every read on the phone. */
const PLAYLIST_BYTES = 64 * 1024 * 1024;
const PLAYLIST_ENTRIES = 100_000;
const HEADER_CHARACTERS = 65_536;

/** What a playlist host answers a link it no longer serves with. */
const REFUSED: ReadonlySet<number> = new Set([401, 403, 404, 410]);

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
  let last: Read | null = null;
  /** How often the link was refused: so may be every live address read before the last time. */
  let refusals = 0;
  let titleAddresses = new Set<string>();
  /** The read under way, shared by every call that needs one. */
  let reading: PlaylistReading<Read> | null = null;

  /** `url`'s answer, its network and HTTP failures typed, its redirects held to `from`. */
  async function open(
    url: string,
    timeoutMs: number,
    signal?: AbortSignal,
    from = url,
    request = get,
  ) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;

    try {
      response = await request(
        url,
        {
          headers: { "User-Agent": options.userAgent },
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        },
        from,
      );
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw unreachable(cause);
    }

    if (signal?.aborted) {
      void response.body?.cancel().catch(() => {});
      throw signal.reason;
    }

    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {});

      // The link refused or gone, as a revoked or expired token is: no later try helps.
      if (url === account.link && REFUSED.has(response.status)) {
        refusals++;
        // A read under way began before this: the next call reads afresh.
        reading = null;
        throw linkRefused();
      }

      throw new AppFailure({ kind: "provider-error", status: response.status });
    }

    return { body: response.body, size: bodySize(response) };
  }

  const unreachable = (cause: unknown) =>
    cause instanceof AppFailure
      ? cause
      : new AppFailure({
          kind: "unreachable",
          server: origin,
          detail: describeNetworkError(cause),
        });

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
    if (!last || linkIsRefused()) throw linkRefused();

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
        const { body, size } = await open(account.link, PLAYLIST_TIMEOUT_MS, stop.signal);

        if (size !== null && size > PLAYLIST_BYTES) {
          void body.cancel().catch(() => {});
          throw tooLarge();
        }

        const pieces = body.getReader();

        const cancel = () => {
          void pieces.cancel().catch(() => {});
        };

        const decoder = new TextDecoder();
        const reader = m3uReader();
        const entries: PlaylistEntry[] = [];

        const take = (found: readonly PlaylistEntry[]) => {
          entries.push(...found);

          if (entries.length > PLAYLIST_ENTRIES) throw tooMany();
        };

        let bytes = 0;
        stop.signal.addEventListener("abort", cancel, { once: true });

        try {
          for (;;) {
            const { done, value } = await pieces.read();
            // A chunk or EOF may already be buffered when the final waiter cancels the request.
            stop.signal.throwIfAborted();

            if (done) break;
            bytes += value.byteLength;

            if (bytes > PLAYLIST_BYTES) throw tooLarge();
            take(reader.push(decoder.decode(value, { stream: true })));

            if (reader.playlist === false) throw notAPlaylist(origin);
          }
        } catch (cause) {
          cancel();
          throw cause;
        } finally {
          stop.signal.removeEventListener("abort", cancel);
        }

        take([...reader.push(decoder.decode()), ...reader.end()]);

        if (!reader.playlist) throw notAPlaylist(origin);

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
        throw unreachable(cause);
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
    const pieces = (await open(account.link, CHECK_TIMEOUT_MS, signal)).body.getReader();

    const cancel = () => {
      void pieces.cancel().catch(() => {});
    };

    const decoder = new TextDecoder();
    const reader = m3uReader();
    let characters = 0;
    signal?.addEventListener("abort", cancel, { once: true });

    try {
      while (reader.playlist === null) {
        const { done, value } = await pieces.read();
        signal?.throwIfAborted();

        if (done) {
          reader.push(decoder.decode());
          reader.end();
          break;
        }

        // Line by line, up to the first that says: a piece can hold the whole playlist.
        for (const [line] of decoder.decode(value, { stream: true }).matchAll(LINES)) {
          characters += line.length;

          // A first line this long heads no playlist.
          if (characters > HEADER_CHARACTERS) return { playlist: false, guideUrl: null };
          reader.push(line);

          if (reader.playlist !== null) break;
        }
      }
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw unreachable(cause);
    } finally {
      signal?.removeEventListener("abort", cancel);
      cancel();
    }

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
    const { playlist, guideUrl } = await firstLine(signal);

    if (!playlist) throw notAPlaylist(origin);

    if (!guideUrl) return { kind: "none" };
    let url: string;

    try {
      url = nextProviderRedirect({
        original: account.link,
        current: account.link,
        location: guideUrl,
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

    currentLiveRefusal: () => (linkIsRefused() ? linkRefused() : undefined),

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

/**
 * `entry` with no address in what Live shows and saves of it, as a mapping's import has it.
 * The desktop app keeps an unmapped playlist's names as they were for favourites saved before;
 * the phone has none.
 */
const unmappedEntry = (entry: PlaylistEntry): PlaylistEntry => ({
  ...entry,
  name: safeName(entry.name),
  group: entry.group === null ? null : eachGroup(entry.group),
  attributes: {
    ...entry.attributes,
    ...Object.fromEntries(
      (["tvg-id", "tvg-name", "group-title"] as const).flatMap((name) => {
        const value = entry.attributes[name];

        return value === undefined ? [] : [[name, eachGroup(value)]];
      }),
    ),
  },
});

/** `value` with each of several groups cleaned on its own, as a mapping's import reads them. */
const eachGroup = (value: string) => value.split(";").map(safeName).join(";");

/** Query names whose values are as much a playlist link's login as the user info before its host. */
const LOGIN_NAMES: ReadonlySet<string> = new Set([
  "username",
  "user",
  "password",
  "pass",
  "pwd",
  "login",
  "token",
  "access_token",
  "auth",
  "key",
  "apikey",
  "api_key",
  "secret",
]);

/**
 * What of playlist links is a login (`ProviderLogin`): the user info and `LOGIN_NAMES` values for
 * certain, other query values uncertain, as the desktop app's adapter reads them.
 */
export function playlistLogin(...links: string[]): ProviderLogin {
  const secrets: string[] = [];
  const uncertain: string[] = [];

  for (const link of links) {
    const url = new URL(link);
    secrets.push(decoded(url.username), decoded(url.password));

    for (const [name, value] of url.searchParams)
      (LOGIN_NAMES.has(name.toLowerCase()) ? secrets : uncertain).push(value);
  }

  return { secrets: secrets.filter(Boolean), uncertain };
}

/** Query names whose values say what a panel's playlist serves, as `type=m3u_plus&output=ts`. */
const SETTING_NAMES: ReadonlySet<string> = new Set(["type", "output"]);

/**
 * The query values of `link` under names neither of its login (`LOGIN_NAMES`) nor of a setting
 * (`SETTING_NAMES`): each may be a token under a name of the publisher's own, as `sig`, as well
 * as a setting the app doesn't know. Saved copies hold none whole, however short (`Source.uncertain`).
 */
export function playlistUncertain(link: string): readonly string[] {
  return [...new URL(link).searchParams].flatMap(([name, value]) => {
    const known = name.toLowerCase();

    return value !== "" && !LOGIN_NAMES.has(known) && !SETTING_NAMES.has(known) ? [value] : [];
  });
}

/** An uncertain value this long is taken for a token wherever it is: settings are shorter. */
const TOKEN_LENGTH = 16;

/** Query names whose values name the viewer, as the user info before the host does. */
const USER_NAMES: ReadonlySet<string> = new Set(["username", "user", "login"]);

/**
 * What of a playlist link no saved copy may hold, as a Source's `[username, ...passwords]`: the
 * user it names, found only as a whole text as an account's username is, and as passwords the
 * rest of its login (`playlistLogin`), that user too when it is long enough to be a token, and
 * each uncertain value (`playlistUncertain`) that long. Shorter ones, as `hd=1`, would be found
 * within ordinary words: they count only whole.
 */
export function playlistSecrets(link: string): readonly string[] {
  const url = new URL(link);

  const username =
    [
      decoded(url.username),
      ...[...url.searchParams].flatMap(([name, value]) =>
        USER_NAMES.has(name.toLowerCase()) ? [value] : [],
      ),
    ].find(Boolean) ?? "";

  const { secrets } = playlistLogin(link);
  const at = username.length < TOKEN_LENGTH ? secrets.indexOf(username) : -1;

  return [
    username,
    ...(at === -1 ? secrets : secrets.toSpliced(at, 1)),
    ...playlistUncertain(link).filter((value) => value.length >= TOKEN_LENGTH),
  ];
}

/** `text` with its percent escapes read as core's login checks read them: a broken one stays. */
function decoded(text: string): string {
  const utf8 = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });

  return text.replace(/(?:%[\da-f]{2})+/gi, (run) =>
    utf8.decode(Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16))),
  );
}

/**
 * What of a playlist link its guide's address may not carry over http, as the native guide
 * reader checks the guide's redirects: `type` and `output` never count, and an unknown value long
 * enough to be a token counts wherever it is.
 */
function playlistGuideLogin(link: string): ProviderLogin {
  return { secrets: playlistSecrets(link).filter(Boolean), uncertain: playlistUncertain(link) };
}

// These reasons stay English here: errors.ts says them in the interface language.

const linkRefused = () =>
  new AppFailure({
    kind: "incomplete-login",
    detail:
      "Your provider refused this playlist link. Check it, or get a new one from your provider.",
  });

const notAPlaylist = (server: string) =>
  new AppFailure({
    kind: "unreachable",
    server,
    detail: "The address answered, but not with a playlist.",
  });

const tooLarge = () =>
  new AppFailure({
    kind: "unexpected",
    detail: "This playlist is larger than 64 MB, more than iPhone reads.",
  });

const tooMany = () =>
  new AppFailure({
    kind: "unexpected",
    detail: "This playlist has more than 100,000 entries, more than iPhone reads.",
  });
