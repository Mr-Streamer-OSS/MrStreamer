import { AppFailure } from "@mrstreamer/contracts/errors";
import type { PlaylistStream } from "@mrstreamer/core/playlist/catalogue";
import type { LoadedPlaylist } from "../connect/sources.ts";
import type { Credentials } from "../platform/credentials.ts";
import type { PlayIntent } from "./intent.ts";
import type { Resolve, StreamRequest } from "./resolve.ts";

// The address a playlist's loaded list has for a live channel, where ./resolve.ts reads the
// playlist again for it. It is only a first try: the player (./player.ts) resolves the channel when
// it fails. A list the playlist turns out to have moved on from is not used until it is loaded anew.

/** `intent`'s request at its loaded list's address, or null when it has none to try. */
export type Listed = (
  intent: PlayIntent,
  signal: AbortSignal,
) => Promise<StreamRequest | null> | null;

export function listedFirst(
  resolve: Resolve,
  platform: {
    readonly credentials: Credentials;
    /** The playlist a source's rows show, from its present sign-in. */
    readonly playlist: (sourceId: string) => LoadedPlaylist | null;
    /** Whether the source's list has the channel for adults, as its provider last gave it. */
    readonly adult: (sourceId: string, channelId: string) => boolean;
    readonly userAgent: string;
  },
): { readonly resolve: Resolve; readonly listed: Listed } {
  /** As ./resolve.ts asks for the channel. */
  const requestOf = (sourceId: string, stream: PlaylistStream): StreamRequest => ({
    url: stream.url,
    headers: { "User-Agent": platform.userAgent, ...stream.headers },
    format: stream.format,
    mode: "live",
    startMs: 0,
    sourceId,
  });

  /** The channel of `intent` when its source by now lists it for adults, which nothing plays. */
  const refused = (intent: PlayIntent) =>
    (intent.kind === "live" || intent.kind === "catch-up") &&
    platform.adult(intent.sourceId, intent.channelId)
      ? intent.channelId
      : null;

  // Every address the player gets comes through here or `listed`, whoever asks for it.
  const allowed: Resolve = async (intent, signal) => {
    const request = await resolve(intent, signal);
    // Only now, as the list may have come meanwhile.
    const channelId = refused(intent);

    if (channelId !== null) throw new AppFailure({ kind: "channel-not-found", channelId });

    return request;
  };

  const checked: Resolve = async (intent, signal) => {
    if (intent.kind !== "live") return allowed(intent, signal);
    const list = platform.playlist(intent.sourceId);
    const stream = list?.streams.get(intent.channelId);

    try {
      const request = await allowed(intent, signal);

      // Another address, or other headers for it: the rest of the list may be out of date too.
      if (
        list &&
        stream &&
        JSON.stringify(request) !== JSON.stringify(requestOf(intent.sourceId, stream))
      )
        list.streams = new Map();

      return request;
    } catch (cause) {
      if (list && cause instanceof AppFailure && cause.error.kind === "incomplete-login")
        list.streams = new Map();
      throw cause;
    }
  };

  return {
    resolve: Object.assign(checked, resolve, {
      refuses: (intent: PlayIntent) => refused(intent) !== null,
    }),

    listed(intent, signal) {
      if (intent.kind !== "live") return null;
      const { sourceId, channelId } = intent;
      const list = platform.playlist(sourceId);
      const stream = list?.streams.get(channelId);

      if (!list || !stream) return null;

      return platform.credentials.read(sourceId).then((authority) => {
        signal.throwIfAborted();

        // Not once it is signed in anew, removed or listed anew.
        return authority?.kind === "m3u" &&
          authority.link === list.link &&
          platform.playlist(sourceId) === list &&
          refused(intent) === null
          ? { ...requestOf(sourceId, stream), listed: true }
          : null;
      });
    },
  };
}
