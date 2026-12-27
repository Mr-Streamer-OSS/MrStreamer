import { AppFailure } from "@mrstreamer/contracts/errors";
import type { AccountStatus } from "@mrstreamer/contracts/subscription";
import {
  providerFetch,
  type LiveCatalogue,
  type OnDemandCatalogue,
  type Provider,
  type ProviderDetails,
} from "@mrstreamer/core/provider";

// Existing demo subscriptions use this provider without a login. Its movie and its
// series are original generated samples kept in this repository (apps/ios/demo-media). They are
// listed here, and play and download from GitHub at the commit that added them, through the app's
// usual title, player and download owners. Nothing here has a TMDB id, a year, a cast, a rating
// or a language: the samples have none, and their audio is a generated tone.
//
// Live is off: the demo lists no channels, has no guide and no catch-up, and asks nothing for
// them.

/** The demo's subscription id: no colon (`ownedKey`), never made for an account. */
export const DEMO_ID = "demo";

/** The media commit must remain an ancestor of main when these pinned assets are delivered. */
const MEDIA_COMMIT = "9791b09908e03742cee981c97e37d47829fc7a18";
const MEDIA = `https://raw.githubusercontent.com/Mr-Streamer-OSS/MrStreamer/${MEDIA_COMMIT}/apps/ios/demo-media/`;

/** The demo as the roster will list it. It is never saved with the accounts and has no login. */
export const demoEntry = {
  id: DEMO_ID,
  kind: "demo",
  name: "Demo",
  /** Where its lists and files come from, for failure copy that names a host. */
  server: new URL(MEDIA).origin,
  username: "",
} as const;

export type DemoEntry = typeof demoEntry;

/** The account line Settings and the login check see. Nothing is asked. */
const STATUS: AccountStatus = {
  state: "active",
  expiresAt: null,
  maxConnections: null,
  activeConnections: null,
};

const NO_CHANNELS: LiveCatalogue = { categories: [], channels: [] };

const MOVIE_ID = "movie";
const SERIES_ID = "series";
const MOVIE_CATEGORY = "sample-movies";
const SERIES_CATEGORY = "sample-series";

/** Seconds, measured from the files (apps/ios/demo-media/catalogue.tsv). */
const MOVIE_SECONDS = 150;
const EPISODE_SECONDS = 90;

const CATALOGUE: OnDemandCatalogue = {
  movieCategories: [{ id: MOVIE_CATEGORY, name: "Sample movies" }],
  movies: [
    {
      id: MOVIE_ID,
      name: "Generated sample movie",
      posterUrl: `${MEDIA}movie-cover.png`,
      backdropUrl: `${MEDIA}movie-backdrop.png`,
      rating: null,
      addedAt: null,
      releaseDate: null,
      categoryIds: [MOVIE_CATEGORY],
      adult: false,
      container: "mp4",
      tmdbId: null,
    },
  ],
  seriesCategories: [{ id: SERIES_CATEGORY, name: "Sample series" }],
  series: [
    {
      id: SERIES_ID,
      name: "Generated sample series",
      posterUrl: `${MEDIA}series-cover.png`,
      backdropUrl: `${MEDIA}series-backdrop.png`,
      rating: null,
      addedAt: null,
      releaseDate: null,
      categoryIds: [SERIES_CATEGORY],
      adult: false,
      container: null,
      tmdbId: null,
    },
  ],
};

const MOVIE: ProviderDetails = {
  originalName: null,
  plot: "An original sample made for Mr. Streamer: generated shapes and a quiet tone, no speech.",
  genres: [],
  cast: [],
  directors: [],
  releaseDate: null,
  duration: MOVIE_SECONDS,
  posterUrl: `${MEDIA}movie-cover.png`,
  backdropUrl: `${MEDIA}movie-backdrop.png`,
  seasons: [],
  episodes: [],
  container: "mp4",
};

const episode = (number: number) => ({
  id: `episode-${number}`,
  season: 1,
  number,
  name: `Episode ${number}`,
  plot: null,
  duration: EPISODE_SECONDS,
  stillUrl: null,
  airDate: null,
  addedAt: null,
  container: "mp4",
});

const SERIES: ProviderDetails = {
  originalName: null,
  plot: "Two original samples made for Mr. Streamer: generated shapes and a quiet tone, no speech.",
  genres: [],
  cast: [],
  directors: [],
  releaseDate: null,
  duration: EPISODE_SECONDS,
  posterUrl: `${MEDIA}series-cover.png`,
  backdropUrl: `${MEDIA}series-backdrop.png`,
  seasons: [{ number: 1, name: null, posterUrl: null }],
  episodes: [episode(1), episode(2)],
  container: null,
};

/** Each playable file's name in apps/ios/demo-media, by the kind and id `titleFile` is asked. */
const FILES = {
  movie: new Map([[MOVIE_ID, "movie.mp4"]]),
  episode: new Map(SERIES.episodes.map(({ id }): [string, string] => [id, `${id}.mp4`])),
} as const;

const notFound = (titleId: string) => new AppFailure({ kind: "title-not-found", titleId });

/**
 * The built-in demo. `fetch` is for tests: the app passes none, and Live stays off so nothing is
 * fetched for it.
 */
export function demoProvider(options: { readonly fetch?: typeof fetch } = {}): Provider {
  const get = providerFetch(options.fetch ?? fetch, { secrets: [] });

  return {
    authenticate: async () => STATUS,
    liveCatalogue: async () => NO_CHANNELS,
    liveStream: async (channelId) => {
      throw new AppFailure({ kind: "channel-not-found", channelId });
    },
    archiveStream: async () => {
      throw new AppFailure({ kind: "catch-up", reason: "none" });
    },
    request: (url, init) => get(url, init),
    liveGuide: async () => ({ kind: "none" }),
    liveGuideRequest: async () => ({ kind: "none" }),
    onDemandCatalogue: async () => CATALOGUE,
    async movieDetails(id) {
      if (id !== MOVIE_ID) throw notFound(id);

      return MOVIE;
    },
    async seriesDetails(id) {
      if (id !== SERIES_ID) throw notFound(id);

      return SERIES;
    },
    async titleFile(kind, id) {
      const file = FILES[kind].get(id);

      if (!file) throw notFound(id);

      return { url: `${MEDIA}${file}`, container: "mp4" };
    },
  };
}
