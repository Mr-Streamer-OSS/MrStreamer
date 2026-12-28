import { AppFailure } from "@mrstreamer/contracts/errors";
import { archiveHolds } from "@mrstreamer/core/catchup";
import type { PlaylistStream } from "@mrstreamer/core/playlist/catalogue";
import type { LoadedPlaylist } from "../connect/sources.ts";
import type { PlayIntent } from "./intent.ts";
import {
  playlistRequest,
  type Resolve,
  type ResolvePlatform,
  type StreamRequest,
} from "./resolve.ts";

// The address a playlist's loaded list has for a channel, live or recorded, where ./resolve.ts
// reads the playlist again for it. It is only a first try: the player (./player.ts) resolves the
// channel when it fails. A list the playlist turns out to have moved on from is not used until it
// is loaded anew.

/** `intent`'s request at its loaded list's address, or null when it has none to try. */
export type Listed = (
  intent: PlayIntent,
  signal: AbortSignal,
) => Promise<StreamRequest | null> | null;

/**
 * What a playlist's channel plays by, live and recorded: the archive's template, as an address made
 * of it can name the moment it is asked.
 */
const playsBy = ({ url, catchup, headers, format }: PlaylistStream) =>
  JSON.stringify([url, catchup?.template, headers, format]);

export function listedFirst(
  resolve: Resolve,
  platform: Pick<ResolvePlatform, "credentials" | "userAgent" | "now"> & {
    /** The playlist a source's rows show, from its present sign-in. */
    readonly playlist: (sourceId: string) => LoadedPlaylist | null;
    /** Whether the source's list has the channel for adults, as its provider last gave it. */
    readonly adult: (sourceId: string, channelId: string) => boolean;
  },
): { readonly resolve: Resolve; readonly listed: Listed } {
  /** The channel of `intent` when its source by now lists it for adults, which nothing plays. */
  const refused = (intent: PlayIntent) =>
    (intent.kind === "live" || intent.kind === "catch-up") &&
    platform.adult(intent.sourceId, intent.channelId)
      ? intent.channelId
      : null;

  // Every address the player gets comes through here or `listed`, whoever asks for it.
  const allowed: Resolve = async (intent, signal, read) => {
    const request = await resolve(intent, signal, read);
    // Only now, as the list may have come meanwhile.
    const channelId = refused(intent);

    if (channelId !== null) throw new AppFailure({ kind: "channel-not-found", channelId });

    return request;
  };

  const checked: Resolve = async (intent, signal) => {
    if (intent.kind !== "live" && intent.kind !== "catch-up") return allowed(intent, signal);
    const list = platform.playlist(intent.sourceId);
    const stream = list?.streams.get(intent.channelId);

    try {
      return await allowed(intent, signal, (read) => {
        // Another address, or other headers for it: the rest of the list may be out of date too.
        if (list && stream && playsBy(read) !== playsBy(stream)) list.streams = new Map();
      });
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
      if (intent.kind !== "live" && intent.kind !== "catch-up") return null;
      const { sourceId, channelId } = intent;
      const list = platform.playlist(sourceId);
      const stream = list?.streams.get(channelId);

      if (!list || !stream) return null;

      // `resolve` says that a recording is no longer kept, or that its channel keeps none.
      if (
        intent.kind === "catch-up" &&
        !(stream.catchup && archiveHolds(intent.days, intent.window.start, platform.now()))
      )
        return null;

      return platform.credentials.read(sourceId).then((authority) => {
        signal.throwIfAborted();

        // Not once it is signed in anew, removed or listed anew.
        const stands =
          authority?.kind === "m3u" &&
          authority.link === list.link &&
          platform.playlist(sourceId) === list &&
          refused(intent) === null;

        const request = stands ? playlistRequest(intent, stream, platform) : null;

        return request && { ...request, listed: true };
      });
    },
  };
}
