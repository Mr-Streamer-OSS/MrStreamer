import { t } from "./playlist-copy.ts";
import { AppFailure } from "@mrstreamer/contracts/errors";
import type { PlaylistCatalogue } from "@mrstreamer/core/playlist/catalogue";
import { importPlaylist, unmappedEntry } from "@mrstreamer/core/playlist/import";
import { playlistLogin } from "@mrstreamer/core/playlist/login";
import { providerFetch, type LiveCatalogue } from "@mrstreamer/core/provider";
import {
  CHECK_TIMEOUT_MS,
  PLAYLIST_TIMEOUT_MS,
  playlistLink,
} from "@mrstreamer/mobile/accounts/playlist";
import type { CatalogueReader } from "./sources.ts";

// An M3U playlist link as a catalogue reader. Reading it under the phone's limits is shared with
// the iOS app (packages/mobile/accounts/playlist.ts); parsing and channel import are core's.

const copy = () => ({
  refused: t(
    "Your provider refused this playlist link. Check it, or get a new one from your provider.",
  ),
  notAPlaylist: t("The address answered, but not with a playlist."),
  tooLarge: t("This playlist is larger than 64 MB, more than the phone reads."),
  tooMany: t("This playlist has more than 100,000 entries, more than the phone reads."),
});

/** What signing in with a link that answers with no playlist fails with. */
const noPlaylist = () =>
  new AppFailure({
    kind: "incomplete-login",
    detail: t("This address isn't a playlist. A server address needs a username and password."),
  });

export function playlistReader(
  link: string,
  options: { readonly userAgent: string; readonly fetch: typeof fetch },
): CatalogueReader {
  const get = providerFetch(options.fetch, playlistLogin(link));
  const { open, read, entries, typed } = playlistLink(link, { userAgent: options.userAgent, copy });

  /** Every entry of the playlist, its link checked before. */
  async function listed(signal?: AbortSignal) {
    const answer = await open((init) => get(link, init), PLAYLIST_TIMEOUT_MS, signal);

    return typed(signal, () => entries(answer));
  }

  /**
   * Every entry of the playlist, its link checked by the same answer: held to what `authenticate`
   * holds its own to, the first line's time limit included.
   */
  function checked(signal?: AbortSignal) {
    const silent = new AbortController();

    const limit = setTimeout(() => {
      // Named as a timeout's reason is: Hermes has no DOMException.
      silent.abort(Object.assign(new Error("No first line in time"), { name: "TimeoutError" }));
    }, CHECK_TIMEOUT_MS);

    const passed = () => clearTimeout(limit);
    const either = signal ? AbortSignal.any([signal, silent.signal]) : silent.signal;

    // Typed by the caller's signal alone: running out of time is a failure, not a cancellation.
    return typed(signal, async () => {
      try {
        const answer = await open((init) => get(link, init), PLAYLIST_TIMEOUT_MS, either);

        return await entries(answer, either, { passed, failure: noPlaylist });
      } finally {
        passed();
      }
    });
  }

  /** The channels with their addresses, which can hold a login. */
  async function playlist(signal?: AbortSignal, check = false): Promise<PlaylistCatalogue> {
    const all = await (check ? checked(signal) : listed(signal));

    return importPlaylist(all.map(unmappedEntry)).live;
  }

  return {
    playlist,

    async authenticate(signal) {
      const { body } = await open((init) => get(link, init), CHECK_TIMEOUT_MS, signal);
      let playlist = false;
      const passed = () => void (playlist = true);

      // Only as far as the first line.
      await typed(signal, () =>
        read(body, () => playlist, undefined, { passed, failure: noPlaylist }),
      );
    },

    async liveCatalogue(signal): Promise<LiveCatalogue> {
      const { categories, channels } = await playlist(signal);

      return { categories, channels };
    },
  };
}
