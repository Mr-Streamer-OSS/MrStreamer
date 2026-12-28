import { t } from "./playlist-copy.ts";
import { AppFailure } from "@mrstreamer/contracts/errors";
import type { PlaylistCatalogue } from "@mrstreamer/core/playlist/catalogue";
import { importPlaylist, unmappedEntry } from "@mrstreamer/core/playlist/import";
import { playlistLogin } from "@mrstreamer/core/playlist/login";
import { m3uReader } from "@mrstreamer/core/playlist/m3u";
import { providerFetch, type LiveCatalogue } from "@mrstreamer/core/provider";
import {
  CHECK_TIMEOUT_MS,
  PLAYLIST_TIMEOUT_MS,
  playlistLink,
  readText,
} from "@mrstreamer/mobile/accounts/playlist";
import type { CatalogueReader } from "./sources.ts";

// An M3U playlist link as a catalogue reader. Reading it under the phone's limits is shared with
// the iOS app (packages/mobile/accounts/playlist.ts); parsing and channel import are core's.

/** A first line this long heads no playlist. */
const HEADER_BYTES = 65_536;

const copy = () => ({
  refused: t(
    "Your provider refused this playlist link. Check it, or get a new one from your provider.",
  ),
  notAPlaylist: t("The address answered, but not with a playlist."),
  tooLarge: t("This playlist is larger than 64 MB, more than the phone reads."),
  tooMany: t("This playlist has more than 100,000 entries, more than the phone reads."),
});

export function playlistReader(
  link: string,
  options: { readonly userAgent: string; readonly fetch: typeof fetch },
): CatalogueReader {
  const get = providerFetch(options.fetch, playlistLogin(link));
  const { open, entries, typed } = playlistLink(link, { userAgent: options.userAgent, copy });

  /** The channels with their addresses, which can hold a login. */
  async function playlist(signal?: AbortSignal): Promise<PlaylistCatalogue> {
    const answer = await open((init) => get(link, init), PLAYLIST_TIMEOUT_MS, signal);
    const all = await typed(signal, () => entries(answer));

    return importPlaylist(all.map(unmappedEntry)).live;
  }

  return {
    playlist,

    async authenticate(signal) {
      const { body } = await open((init) => get(link, init), CHECK_TIMEOUT_MS, signal);
      const reader = m3uReader();

      await typed(signal, () =>
        readText(body, (text, bytes, done) => {
          reader.push(text);

          if (done) reader.end();

          return reader.playlist !== null || bytes > HEADER_BYTES;
        }),
      );

      if (!reader.playlist)
        throw new AppFailure({
          kind: "incomplete-login",
          detail: t(
            "This address isn't a playlist. A server address needs a username and password.",
          ),
        });
    },

    async liveCatalogue(signal): Promise<LiveCatalogue> {
      const { categories, channels } = await playlist(signal);

      return { categories, channels };
    },
  };
}
