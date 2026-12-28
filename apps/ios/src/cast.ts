import { rewritePlaylist, type Refusal, type RouteKind } from "@mrstreamer/mobile/cast/playlist";
import { fromBase64 } from "@mrstreamer/mobile/cast/protocol";
import {
  connectTv as openTv,
  type OpenChannels,
  type Tv,
  type TvLink,
} from "@mrstreamer/mobile/cast/session";
import { store, useStore } from "./store.ts";

export type {
  Payload,
  Tv,
  TvLink,
  TvLoaded,
  TvStatus,
  Volume,
} from "@mrstreamer/mobile/cast/session";

// Play on TV: an open Cast sender, with no Google SDK. `modules/cast` finds TVs on the local
// network, opens the TLS connection to one and serves media from the phone; what the protocol says
// is decided in `@mrstreamer/mobile/cast/session`. playback.ts owns what plays and decides when a
// TV plays it.
//
// The TV runs Google's Default Media Receiver and is given one address on the phone's relay per
// load, under a token the native side made, with the title and its line. A provider's address,
// login and headers stay on the phone: the relay reads the provider and rewrites each playlist
// (`@mrstreamer/mobile/cast/playlist`). The connection isn't authenticated: whatever answers the
// browse as a TV gets what a TV gets, and nothing more.
//
// The TV plays only while the app is open. Leaving it with a TV connected, the native side asks
// iOS for a moment in the background at once, in which playback.ts stops the TV and closes the
// relay (`onLeftApp`); when iOS gives none, or it runs out, the native side closes every relay and
// connection itself.

/** Looking for TVs, while the chooser is open. */
export type Search =
  | { readonly kind: "off" }
  | { readonly kind: "searching"; readonly tvs: readonly Tv[] }
  /** Local Network is off for the app in Settings. */
  | { readonly kind: "denied" }
  | { readonly kind: "failed" };

/** A refusal said before anything reached the TV, for playback.ts to show. */
export class TvRefused extends Error {
  /** Beside the media's own: no private Wi-Fi address, or the stream couldn't be read. */
  readonly refusal: Refusal | "network" | "unreadable";
  constructor(refusal: TvRefused["refusal"]) {
    super(`Can't play on a TV: ${refusal}`);
    this.refusal = refusal;
  }
}

/** A route the relay serves under a load's token: its id and the address it reads. */
interface RelayRoute {
  readonly id: string;
  readonly url: string;
  readonly playlist: boolean;
}

type Listener<E> = (event: E) => void;

interface CastModule {
  /** Starts browsing for TVs; `onBrowse` says how it goes and what it found. */
  browse(): void;
  stopBrowsing(): void;
  /** Opens the TLS connection `channel` to TV `device`, as `onBrowse` named it. */
  connect(channel: string, device: string): Promise<void>;
  /** Writes bytes, in base64, on the channel; nothing once it closed. */
  write(channel: string, data: string): void;
  disconnect(channel: string): void;
  /**
   * Serves `url` as route "0" of a new token on the phone's Wi-Fi address, reading it with
   * `headers`. Null when the phone has no private Wi-Fi IPv4 address.
   */
  serve(
    url: string,
    headers: Readonly<Record<string, string>> | null,
    playlist: boolean,
  ): Promise<{ readonly address: string; readonly token: string } | null>;
  /** Adds routes to a token. */
  route(token: string, routes: readonly RelayRoute[]): void;
  /** Reads a playlist route as the TV would, after redirects; null when it can't be read. */
  read(token: string, id: string): Promise<{ readonly url: string; readonly body: string } | null>;
  /** Answers an `onPlaylist` request with the rewritten text, or null to refuse it. */
  answer(request: string, body: string | null): void;
  /** Removes the token and resolves once every request under it, to the TV and upstream, ended. */
  revoke(token: string): Promise<void>;
  /** Gives back the time iOS gave in the background for `onBackground`. */
  endBackground(): void;
  addListener(
    event: "onBrowse",
    listener: Listener<{ state: "searching" | "denied" | "failed"; tvs: Tv[] }>,
  ): { remove(): void };
  addListener(
    event: "onData",
    listener: Listener<{ channel: string; data: string }>,
  ): { remove(): void };
  addListener(event: "onClosed", listener: Listener<{ channel: string }>): { remove(): void };
  addListener(
    event: "onPlaylist",
    listener: Listener<{ request: string; token: string; url: string; body: string }>,
  ): { remove(): void };
  /**
   * The app left the foreground with a connection open; iOS's time in the background is held
   * until `endBackground`, or until it runs out and the native side closed everything itself.
   */
  addListener(event: "onBackground", listener: Listener<object>): { remove(): void };
}

let found: CastModule | null | undefined;

/** The native module, or null in a build without it; looked up on first use, as the tests need. */
function native(): CastModule | null {
  if (found !== undefined) return found;
  const host: { expo?: { modules?: { Cast?: CastModule } } } = globalThis;
  found = host.expo?.modules?.Cast ?? null;

  if (found) listen(found);

  return found;
}

/** Whether this build can play on a TV at all. */
export const tvAvailable = () => native() !== null;

const search = store<Search>({ kind: "off" });
export const useTvSearch = () => useStore(search);
let browsing = 0;

/**
 * Looks for TVs until the returned stop is called: only while the chooser is open, so iOS asks
 * for Local Network the first time it opens and never before.
 */
export function browseTvs(): () => void {
  const module = native();

  if (!module) return () => {};

  if (browsing++ === 0) {
    search.set({ kind: "searching", tvs: [] });
    module.browse();
  }

  let stopped = false;

  return () => {
    if (stopped) return;
    stopped = true;

    if (--browsing > 0) return;
    module.stopBrowsing();
    search.set({ kind: "off" });
  };
}

/** Each open channel's reader, by its name. */
const channels: OpenChannels = new Map();

/** Each served token's playlist rewriting. */
const relays = new Map<string, (url: string, body: string) => string | null>();

/** Told when the app left the foreground with a TV connected. */
let leaving: ((done: () => void) => void) | null = null;

function listen(module: CastModule) {
  module.addListener("onBrowse", ({ state, tvs }) => {
    if (browsing === 0) return;
    search.set(state === "searching" ? { kind: "searching", tvs } : { kind: state });
  });
  module.addListener("onData", ({ channel, data }) =>
    channels.get(channel)?.read(fromBase64(data)),
  );
  module.addListener("onClosed", ({ channel }) => channels.get(channel)?.closed());
  module.addListener("onPlaylist", ({ request, token, url, body }) => {
    let answer: string | null = null;

    try {
      answer = relays.get(token)?.(url, body) ?? null;
    } finally {
      module.answer(request, answer);
    }
  });
  module.addListener("onBackground", () => {
    let done = false;

    const release = () => {
      if (done) return;
      done = true;
      module.endBackground();
    };

    if (leaving) leaving(release);
    else release();
  });
}

// --- The relay -------------------------------------------------------------------------------

/** One load's media on the relay, until revoked. */
export interface Relay {
  /** The address the TV loads. */
  readonly address: string;
  readonly contentType: string;
  /** An HLS stream's segment format, as its first variant says; null for a file. */
  readonly segments: "fmp4" | "ts" | null;
  /** Ends every request under it; resolves once they all ended. */
  revoke(): Promise<void>;
}

/** The relay's most segment routes per token (`CastRelay.routesKept`). */
const ROUTES_KEPT = 100_000;

/** The file extension `url`'s path ends in, else `fallback`. */
const extension = (url: string, fallback: string) =>
  /\.([a-z0-9]{2,4})$/i.exec(url.replace(/[?#].*$/, ""))?.[1]?.toLowerCase() ?? fallback;

/**
 * Serves `url` for one load: a file as it is, an HLS stream with each playlist rewritten as it is
 * read. An HLS stream's playlist, and its first variant's, are read once first, so a stream the
 * TV can't be given is refused before anything reaches it. `sound` is the chosen sound's
 * language. Rejects with `TvRefused`.
 */
export async function serveOnRelay(
  url: string,
  headers: Readonly<Record<string, string>> | undefined,
  kind:
    | {
        readonly hls: true;
        /** The format session's own playlist, which names the codecs of everything it can. */
        readonly strict: boolean;
      }
    | { readonly hls: false; readonly contentType: string },
  sound: string | null,
  signal: AbortSignal,
): Promise<Relay> {
  const module = native();

  if (!module) throw new TvRefused("network");
  const served = await module.serve(url, headers ?? null, kind.hls);

  if (!served) throw new TvRefused("network");
  const { token } = served;

  const revoke = () => {
    relays.delete(token);

    return module.revoke(token);
  };

  // Given up on, as when the viewer stops or plays something else while it is read: the token
  // goes now, which ends any read under way, rather than once the reads answer.
  const abort = () => void revoke();

  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });

  if (!kind.hls) {
    signal.removeEventListener("abort", abort);

    return {
      address: `${served.address}0.${extension(url, "mp4")}`,
      contentType: kind.contentType,
      segments: null,
      revoke,
    };
  }

  let next = 1;
  /**
   * Each address a playlist named and its path, so a refreshed playlist names the same ones; as
   * many as the relay keeps.
   */
  const known = new Map<string, string>();

  /** Rewrites one playlist read from `base`, adding the routes it names to the token. */
  const rewrite = (base: string, body: string) => {
    const made: RelayRoute[] = [];
    const fresh = new Map<string, string>();

    const route = (target: string, kind: RouteKind) => {
      // An initialization in the same file as its segments is one route with them.
      const key = `${kind === "playlist" ? kind : "media"} ${target}`;
      const found = known.get(key) ?? fresh.get(key);

      if (found) return found;
      const id = String(next++);
      const path = `${id}.${kind === "playlist" ? "m3u8" : extension(target, "ts")}`;
      made.push({ id, url: target, playlist: kind === "playlist" });
      fresh.set(key, path);

      return path;
    };

    const rewritten = rewritePlaylist(body, base, route, { sound, strict: kind.strict });

    if (rewritten.kind === "playlist") {
      module.route(token, made);

      for (const [key, path] of fresh) known.set(key, path);

      for (const key of known.keys()) {
        if (known.size <= ROUTES_KEPT) break;
        known.delete(key);
      }
    }

    return rewritten;
  };

  relays.set(token, (base, body) => {
    const rewritten = rewrite(base, body);

    return rewritten.kind === "playlist" ? rewritten.text : null;
  });

  try {
    const entry = await module.read(token, "0");

    if (!entry) throw new TvRefused("unreadable");
    let first = rewrite(entry.url, entry.body);

    if (first.kind === "playlist" && first.variant !== null) {
      const variant = await module.read(token, first.variant.replace(/\.m3u8$/, ""));

      if (!variant) throw new TvRefused("unreadable");
      first = rewrite(variant.url, variant.body);
    }

    if (first.kind === "refused") throw new TvRefused(first.refusal);
    // From here the load's own teardown stops the TV's media before the token goes.
    signal.removeEventListener("abort", abort);

    return {
      address: `${served.address}0.m3u8`,
      contentType: "application/x-mpegURL",
      segments: first.segments ?? "ts",
      revoke,
    };
  } catch (cause) {
    await revoke();
    throw cause;
  }
}

// --- Background ------------------------------------------------------------------------------

/**
 * Told when the app leaves the foreground with a TV connected, with the call that gives back the
 * time iOS gave to stop it. playback.ts registers it.
 */
export function onLeftApp(listener: (done: () => void) => void) {
  native();
  leaving = listener;
}

// --- The connection --------------------------------------------------------------------------

/**
 * Connects to `tv` and starts the media receiver on it. Rejects when it can't be reached or the
 * receiver doesn't start.
 */
export async function connectTv(tv: Tv): Promise<TvLink> {
  const module = native();

  if (!module) throw new Error("This build can't play on a TV.");

  return openTv(tv, { native: module, channels, store });
}
