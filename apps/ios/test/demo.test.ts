import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AppFailure, type AppError } from "@mrstreamer/contracts/errors";
import { indexCatalogue, kindOf } from "@mrstreamer/core/ondemand/catalogue";
import { describe, expect, it } from "vitest";
import { DEMO_ID, demoEntry, demoProvider } from "../src/demo.ts";

// The built-in demo's provider, through the Provider contract the app's owners call: its sample
// titles and files, which come from the media committed with the app, and Live, which is off. No
// network is used, and nothing here reads the media itself.

const COMMIT = "9791b09908e03742cee981c97e37d47829fc7a18";
const MEDIA = `https://raw.githubusercontent.com/Mr-Streamer-OSS/MrStreamer/${COMMIT}/apps/ios/demo-media/`;

/** What `work` was refused with; fails the test when it wasn't refused with an AppFailure. */
async function refusal(work: Promise<unknown>): Promise<AppError> {
  const cause = await work.then(
    () => null,
    (cause: unknown) => cause,
  );

  if (!(cause instanceof AppFailure)) throw new Error(`Expected an AppFailure: ${String(cause)}`);

  return cause.error;
}

/** A fetch that answers with `answer`, keeping each address it was asked and its headers. */
function fetching(answer: (url: string) => Response | Promise<Response>) {
  const asked: { readonly url: string; readonly headers: Headers }[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    asked.push({ url, headers: new Headers(init?.headers) });

    return answer(url);
  };

  return { fetch: fetchImpl, asked };
}

/** A fetch that answers each request with the next of `answers`, in the order asked. */
function answering(...answers: Array<() => Response | Promise<Response>>) {
  return fetching(() => {
    const next = answers.shift();

    if (!next) throw new Error("Asked once more than the test expects.");

    return next();
  });
}

const refuseAll = () => answering();

/** The asset commit's own catalogue.tsv, by id. */
function catalogueRows(): ReadonlyMap<string, Readonly<Record<string, string>>> {
  const text = readFileSync(join(import.meta.dirname, "../demo-media/catalogue.tsv"), "utf8");
  const [head = "", ...rows] = text.trim().split("\n");
  const names = head.split("\t");

  return new Map(
    rows.map((row): [string, Record<string, string>] => {
      const values = row.split("\t");
      const fields = Object.fromEntries(names.map((name, at) => [name, values[at] ?? ""]));

      return [fields["id"] ?? "", fields];
    }),
  );
}

describe("the demo provider as the app makes it", () => {
  it("signs in without a login and asks nothing", async () => {
    const { fetch, asked } = refuseAll();
    const provider = demoProvider({ fetch });
    expect(DEMO_ID).toBe("demo");
    expect(demoEntry).toEqual({
      id: "demo",
      kind: "demo",
      name: "Demo",
      server: "https://raw.githubusercontent.com",
      username: "",
    });
    expect(await provider.authenticate()).toEqual({
      state: "active",
      expiresAt: null,
      maxConnections: null,
      activeConnections: null,
    });
    expect(asked).toEqual([]);
  });

  it("lists no channels, plays none and has no guide while Live is off", async () => {
    const { fetch, asked } = refuseAll();
    const provider = demoProvider({ fetch });
    expect(await provider.liveCatalogue()).toEqual({ categories: [], channels: [] });
    expect(await refusal(provider.liveStream("DW.de@English"))).toEqual({
      kind: "channel-not-found",
      channelId: "DW.de@English",
    });
    expect(await refusal(provider.archiveStream("DW.de@English", { start: 0, end: 1 }))).toEqual({
      kind: "catch-up",
      reason: "none",
    });
    expect(await provider.liveGuide()).toEqual({ kind: "none" });
    expect(await provider.liveGuideRequest?.()).toEqual({ kind: "none" });
    expect(asked).toEqual([]);
  });

  it("lists one sample movie and one sample series with no invented facts", async () => {
    const facts = { rating: null, addedAt: null, releaseDate: null, adult: false, tmdbId: null };
    expect(await demoProvider().onDemandCatalogue()).toEqual({
      movieCategories: [{ id: "sample-movies", name: "Sample movies" }],
      movies: [
        {
          id: "movie",
          name: "Generated sample movie",
          posterUrl: `${MEDIA}movie-cover.png`,
          backdropUrl: `${MEDIA}movie-backdrop.png`,
          ...facts,
          categoryIds: ["sample-movies"],
          container: "mp4",
        },
      ],
      seriesCategories: [{ id: "sample-series", name: "Sample series" }],
      series: [
        {
          id: "series",
          name: "Generated sample series",
          posterUrl: `${MEDIA}series-cover.png`,
          backdropUrl: `${MEDIA}series-backdrop.png`,
          ...facts,
          categoryIds: ["sample-series"],
          container: null,
        },
      ],
    });
  });

  it("describes the movie, and the series' one season of two episodes in order", async () => {
    const provider = demoProvider();
    const none = { originalName: null, genres: [], cast: [], directors: [], releaseDate: null };
    expect(await provider.movieDetails("movie")).toMatchObject({
      ...none,
      duration: 150,
      posterUrl: `${MEDIA}movie-cover.png`,
      backdropUrl: `${MEDIA}movie-backdrop.png`,
      seasons: [],
      episodes: [],
      container: "mp4",
    });
    const series = await provider.seriesDetails("series");
    expect(series).toMatchObject({
      ...none,
      duration: 90,
      posterUrl: `${MEDIA}series-cover.png`,
      backdropUrl: `${MEDIA}series-backdrop.png`,
      seasons: [{ number: 1, name: null, posterUrl: null }],
      container: null,
    });
    expect(series.episodeOrder).toBeUndefined();
    expect(series.episodes).toEqual(
      [1, 2].map((number) => ({
        id: `episode-${number}`,
        season: 1,
        number,
        name: `Episode ${number}`,
        plot: null,
        duration: 90,
        stillUrl: null,
        airDate: null,
        addedAt: null,
        container: "mp4",
      })),
    );
  });

  it("gives each sample's file at the pinned commit without fetching it", async () => {
    const { fetch, asked } = refuseAll();
    const provider = demoProvider({ fetch });
    expect(await provider.titleFile("movie", "movie", "mp4")).toEqual({
      url: `${MEDIA}movie.mp4`,
      container: "mp4",
    });

    for (const id of ["episode-1", "episode-2"]) {
      expect(await provider.titleFile("episode", id, "mp4")).toEqual({
        url: `${MEDIA}${id}.mp4`,
        container: "mp4",
      });
    }

    expect(asked).toEqual([]);
  });

  it("refuses titles and files it doesn't list", async () => {
    const provider = demoProvider();
    const missing = (titleId: string) => ({ kind: "title-not-found", titleId });

    // Each is asked only when checked, so no refusal is left without a handler meanwhile.
    const asked: Array<
      [
        () => ReturnType<
          ReturnType<typeof demoProvider>["movieDetails" | "seriesDetails" | "titleFile"]
        >,
        string,
      ]
    > = [
      [() => provider.movieDetails("series"), "series"],
      [() => provider.seriesDetails("movie"), "movie"],
      [() => provider.titleFile("movie", "episode-1", "mp4"), "episode-1"],
      [() => provider.titleFile("episode", "movie", "mp4"), "movie"],
      [() => provider.titleFile("episode", "episode-3", "mp4"), "episode-3"],
    ];

    for (const [ask, id] of asked) expect(await refusal(ask())).toEqual(missing(id));
  });

  it("names only files committed with the media, at their measured lengths", async () => {
    const provider = demoProvider();
    const rows = catalogueRows();

    /** The file a URL names under the pinned media folder, checked to be in this checkout. */
    const file = (url: string | null) => {
      expect(url?.startsWith(MEDIA)).toBe(true);
      const name = url?.slice(MEDIA.length) ?? "";
      expect(existsSync(join(import.meta.dirname, "../demo-media", name))).toBe(true);

      return name;
    };

    const { movies, series } = await provider.onDemandCatalogue();
    const artwork = [...movies, ...series].flatMap((each) => [each.posterUrl, each.backdropUrl]);
    const listed = ["movie-cover", "movie-backdrop", "series-cover", "series-backdrop"];
    expect(artwork.map(file)).toEqual(listed.map((id) => rows.get(id)?.["path"]));
    const movie = rows.get("movie");
    expect(file((await provider.titleFile("movie", "movie", "mp4")).url)).toBe(movie?.["path"]);
    expect((await provider.movieDetails("movie")).duration).toBe(
      Number(movie?.["duration_seconds"]),
    );

    for (const each of (await provider.seriesDetails("series")).episodes) {
      const row = rows.get(each.id);
      expect(row).toMatchObject({
        kind: "episode",
        series_id: "series",
        season: String(each.season),
        episode: String(each.number),
        language: "und",
      });
      expect(each.duration).toBe(Number(row?.["duration_seconds"]));
      expect(file((await provider.titleFile("episode", each.id, "mp4")).url)).toBe(row?.["path"]);
    }
  });

  it("shows in the app's catalogue with no year, language, quality mark or TMDB id", async () => {
    const catalogue = await demoProvider().onDemandCatalogue();
    const index = indexCatalogue([{ subscriptionId: DEMO_ID, catalogue }], "en");
    const shown = [...kindOf(index, "movie").titles, ...kindOf(index, "series").titles];
    expect(shown).toHaveLength(2);
    expect(shown.map((title) => title.title)).toEqual([
      "Generated sample movie",
      "Generated sample series",
    ]);

    for (const title of shown) {
      expect(title).toMatchObject({
        subscriptionId: DEMO_ID,
        originalTitle: null,
        originalLanguage: null,
        tags: [],
        year: null,
        tmdbId: null,
        genres: [],
      });
      expect(title.versions).toHaveLength(1);
    }
  });
});
