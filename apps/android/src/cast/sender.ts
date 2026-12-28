import { providerRequired } from "../preview/session.ts";
import { isCallable } from "../../../../packages/contracts/src/callable.ts";
import { type } from "arktype";
import { rewritePlaylist, type Refusal, type RouteKind } from "@mrstreamer/mobile/cast/playlist";
import { fromBase64 } from "@mrstreamer/mobile/cast/protocol";
import {
  connectTv as openTv,
  type OpenChannels,
  type Tv,
  type TvLink,
} from "@mrstreamer/mobile/cast/session";
import type { TvPath } from "./media.ts";
import { store, useStore } from "../platform/store.ts";
import { defined } from "@mrstreamer/core/defined";

export type {
  Payload,
  Tv,
  TvLink,
  TvLoaded,
  TvMedia,
  TvStatus,
  Volume,
} from "@mrstreamer/mobile/cast/session";

// Android-owned open sender. Native NSD, scoped TLS and relay readers live in modules/cast.
// The existing player owns admission, output changes and release. Receiver identity is unverified.
// Native visible-activity teardown closes the relay even when JavaScript cannot run.

/** Looking for TVs, while the chooser is open. */
export type Search =
  | { readonly kind: "off" }
  | { readonly kind: "searching"; readonly tvs: readonly Tv[] }
  /** The platform actually denied discovery. */
  | { readonly kind: "denied" }
  | { readonly kind: "failed" };

/** A refusal said before anything reached the TV, for playback.ts to show. */
export class TvRefused extends Error {
  /** Beside the media's own: no private Wi-Fi address, or the stream couldn't be read. */
  readonly refusal: Refusal | "network" | "unreadable" | "budget" | "audio";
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
  readonly pinned?: boolean;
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
  /** Keeps the message that stops the receiver, for native teardown to send. */
  armStop(channel: string, data: string): void;
  /** Serves only the existing player's admitted source, retaining its exact native hold. */
  serve(
    attempt: string,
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
 * Looks for TVs until the returned stop is called: only while the chooser is open, with no speculative permission prompt.
 */
export function browseTvs(): () => void {
  if (providerRequired("cast")) return () => {};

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

/** Told when native cleanup stopped the route as the app left the foreground. */
let leaving: (() => void) | null = null;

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
    } catch {
      // No private upstream error may escape the native event callback.
      answer = null;
    } finally {
      module.answer(request, answer);
    }
  });
  module.addListener("onBackground", () => leaving?.());
}

// --- The relay -------------------------------------------------------------------------------

/** One load's media on the relay, until revoked. */
export interface Relay {
  /** The address the TV loads. */
  readonly address: string;
  readonly contentType: string;
  /** An HLS stream's segment format, as its first variant says; null for a file. */
  readonly segments: "fmp4" | "ts" | null;
  readonly failed?: Promise<void>;
  /** Ends every request under it; resolves once they all ended. */
  revoke(): Promise<void>;
}

/** The relay's most segment routes per token (`Relay.route`'s limit). */
const ROUTES_KEPT = 65535;

/** The file extension `url`'s path ends in, else `fallback`. */
const extension = (url: string, fallback: string) =>
  /\.([a-z0-9]{2,4})$/i.exec(url.replace(/[?#].*$/, ""))?.[1]?.toLowerCase() ?? fallback;

/**
 * Serves admitted `attempt`, read from `url`, for one load: a file as it is, an HLS stream with
 * each playlist rewritten as it is read. An HLS stream's playlist, and its first variant's, are
 * read once first, so a stream the TV can't be given is refused before anything reaches it.
 * Rejects with `TvRefused`.
 */
export async function serveOnRelay(
  attempt: string,
  url: string,
  path: Exclude<TvPath, { kind: "refused" }>,
  signal: AbortSignal,
): Promise<Relay> {
  const module = native();

  if (!module) throw new TvRefused("network");

  const served = await module.serve(attempt, path.kind === "hls").catch((cause: unknown) => {
    throw new TvRefused(
      type.keywords.object.root.allows(cause) &&
        !isCallable(cause) &&
        cause !== null &&
        "code" in cause &&
        cause.code === "CAST_NETWORK"
        ? "network"
        : "unreadable",
    );
  });

  if (!served) throw new TvRefused("network");
  const { token } = served;

  const revoke = () => {
    relays.delete(token);

    return module.revoke(token);
  };

  // Given up on, as when the viewer stops or plays something else while it is read: the token
  // goes now, which ends any read under way, rather than once the reads answer.
  const abort = () => void revoke();

  if (signal.aborted) {
    await revoke();
    throw new Error("Cast cancelled");
  } else signal.addEventListener("abort", abort, { once: true });

  if (path.kind === "file") {
    signal.removeEventListener("abort", abort);

    return {
      address: `${served.address}0.${extension(url, "mp4")}`,
      contentType: path.contentType,
      segments: null,
      revoke,
    };
  }

  let fail!: () => void;

  const failed = new Promise<void>((resolve) => {
    fail = resolve;
  });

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
    const referenced = new Set<string>();

    const route = (target: string, kind: RouteKind) => {
      const key = `${kind} ${target}`;
      referenced.add(key);
      const found = known.get(key) ?? fresh.get(key);

      if (found) return found;
      const id = String(next++);
      const path = `${id}.${kind === "playlist" ? "m3u8" : extension(target, "ts")}`;
      made.push({ id, url: target, playlist: kind === "playlist", pinned: kind !== "media" });
      fresh.set(key, path);

      return path;
    };

    const rewritten = rewritePlaylist(body, base, route, { sound: null, strict: false });

    if (rewritten.kind === "playlist") {
      const required = new Set(
        [...known.keys(), ...fresh.keys()].filter((key) => !key.startsWith("media ")),
      );

      for (const key of referenced) required.add(key);

      if (required.size > ROUTES_KEPT) throw new TvRefused("unreadable");

      // Refresh existing current references before adding anything that can evict them.
      const retained: RelayRoute[] = [];

      for (const key of referenced) {
        const path = known.get(key);

        if (!path) continue;
        known.delete(key);
        known.set(key, path);
        const space = key.indexOf(" ");
        const kind = key.slice(0, space);
        retained.push({
          id: path.split(".")[0]!,
          url: key.slice(space + 1),
          playlist: kind === "playlist",
          pinned: kind !== "media",
        });
      }

      const registering = [...retained, ...made];

      for (let index = 0; index < registering.length; index += 4096)
        module.route(token, registering.slice(index, index + 4096));

      for (const [key, path] of fresh) known.set(key, path);

      for (const key of known.keys()) {
        if (known.size <= ROUTES_KEPT) break;

        if (key.startsWith("media ") && !referenced.has(key)) known.delete(key);
      }
    }

    return rewritten;
  };

  relays.set(token, (base, body) => {
    try {
      const rewritten = rewrite(base, body);

      if (rewritten.kind === "playlist" && rewritten.text.length <= 1_048_576)
        return rewritten.text;
    } catch {
      /* Refuse safely and notify the current output owner. */
    }

    fail();

    return null;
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

    if (signal.aborted) throw new Error("Cast cancelled");
    // From here the load's own teardown stops the TV's media before the token goes.
    signal.removeEventListener("abort", abort);

    return {
      address: `${served.address}0.m3u8`,
      contentType: "application/x-mpegURL",
      segments: first.segments ?? "ts",
      failed,
      revoke,
    };
  } catch (cause) {
    await revoke();
    throw cause;
  }
}

// --- Background ------------------------------------------------------------------------------

/** Told when native visibility cleanup has stopped the route. The output owner registers it. */
export function onLeftApp(listener: () => void) {
  native();
  leaving = listener;
}

// --- The connection --------------------------------------------------------------------------

/**
 * Connects to `tv` and starts the media receiver on it, once `beforeLaunch` found the stream can
 * go there. Rejects when it can't be reached or the receiver doesn't start.
 */
export async function connectTv(tv: Tv, beforeLaunch?: () => Promise<void>): Promise<TvLink> {
  if (providerRequired("cast")) throw new TvRefused("network");
  const module = native();

  if (!module) throw new Error("This build can't play on a TV.");

  return openTv(tv, {
    native: module,
    channels,
    store,
    armStop: (channel, data) => module.armStop(channel, data),
    ...defined({ beforeLaunch }),
  });
}
