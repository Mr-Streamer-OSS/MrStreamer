import { startSubtitles, readSubtitleTextSize, subtitleTextSize } from "../subtitles/runtime.ts";
import { sources } from "../bootstrap/sources.ts";
import { nativeCredentials } from "../platform/credentials.ts";
import { safeFetch, USER_AGENT } from "../platform/fetch.ts";
import { listedFirst } from "./listed.ts";
import { nativePlayer } from "./native.ts";
import { playerOwner, type PlayerOwner } from "./player.ts";
import { mediaPersistence } from "./preferences.ts";
import { sourceStreams } from "./resolve.ts";

const streams = listedFirst(
  sourceStreams({
    credentials: nativeCredentials(),
    fetch: safeFetch,
    userAgent: USER_AGENT,
    now: Date.now,
  }),
  {
    credentials: nativeCredentials(),
    playlist: sources.playlist,
    adult: sources.adult,
    userAgent: USER_AGENT,
  },
);

/** The app's one player, for every screen. */
export const player: PlayerOwner = playerOwner(
  nativePlayer(),
  streams.resolve,
  mediaPersistence,
  streams.listed,
);

// A source that leaves the saved list (Remove) stops playing at once: no attempt goes on with a
// login the app no longer keeps.
sources.state.subscribe(() => {
  const now = sources.state.get();

  if (now.kind !== "ready") return;
  const saved = new Set(now.sources.map((source) => source.id));
  void player.release((hold) => hold.kind === "source" && !saved.has(hold.sourceId));
});

// Subtitle work follows playback even when Watch is closed or the offline route opens.
player.subtitles = startSubtitles(player);

if (readSubtitleTextSize()) void nativePlayer().setSubtitleSize?.(subtitleTextSize.get());
