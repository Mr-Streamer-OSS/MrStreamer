import { expect, it, vi } from "vitest";
import type { OnDemandCatalogue, ProviderTitle } from "@mrstreamer/core/provider";
import type { Sources } from "../src/connect/sources.ts";
import { homeModel, watchlistRows } from "../src/home/model.ts";
import type { SavedTitle, ViewingState } from "../src/home/viewing.ts";
import { libraryModel, type MetadataPort } from "../src/library/model.ts";

// Which title Home shows for what the viewer saved and was watching, as the lists change.

const listed = (id: string, name: string, more: Partial<ProviderTitle> = {}): ProviderTitle => ({
  id,
  name,
  posterUrl: null,
  backdropUrl: null,
  rating: null,
  addedAt: 1000,
  releaseDate: null,
  categoryIds: [],
  adult: false,
  container: "mkv",
  tmdbId: null,
  ...more,
});

const saved = (sourceId: string, titleId: string, more: Partial<SavedTitle> = {}): SavedTitle => ({
  sourceId,
  titleId,
  titleKey: titleId,
  kind: "movie",
  name: "Saved name",
  year: null,
  savedAt: 1,
  tmdbId: null,
  adult: false,
  versionIds: [titleId],
  ...more,
});

/** Home over providers whose movies and language a test changes, as the app reads them. */
async function home(
  lists: Record<string, readonly ProviderTitle[]>,
  metadata?: MetadataPort,
  signedOut?: string,
) {
  let language = "en";
  const ids = Object.keys(lists);

  const library = libraryModel({
    sources: () =>
      ids.map((id) => ({
        id,
        label: id,
        ...(id === signedOut ? { needsLogin: true } : { reader: lists }),
        catalogue: async (): Promise<OnDemandCatalogue> => ({
          movieCategories: [],
          seriesCategories: [],
          movies: lists[id]!,
          series: [],
        }),
        details: () => Promise.reject(new Error("unused")),
      })),
    language: () => language,
    metadata,
  });

  const sources: Sources = {
    kind: "ready",
    sources: ids.map((id) => ({
      id,
      label: id,
      kind: "xtream",
      channels: { kind: "ready", rows: [] },
    })),
  };

  await library.refresh();

  return {
    lists,
    refresh: () => library.refresh(),
    speak: (next: string) => {
      language = next;
    },
    shown(watchlist: readonly SavedTitle[], played: readonly [string, string][] = []) {
      const state: ViewingState = {
        kind: "ready",
        watchlist,
        viewing: {
          sequence: 1,
          favourites: [],
          recent: [],
          marked: [],
          continueWatching: played.map(([subscriptionId, id], at) => ({
            title: { kind: "movie", subscriptionId, id },
            position: 60,
            duration: 600,
            finished: false,
            at,
            since: at,
          })),
        },
      };

      const model = homeModel(state, sources, library, undefined);

      return {
        watchlist: model.watchlist.map((row) => row.title?.title ?? row.why),
        opens: model.watchlist.map((row) => row.version?.id ?? null),
        continuing: model.continuing.map((entry) => entry.title.title),
        movies: model.movies.map((title) => [title.subscriptionId, title.id].join(" ")),
        byName: watchlistRows(state, sources, library, "title").map((row) => row.title?.title),
      };
    },
  };
}

it("keeps two providers that give the same ids to different movies apart", async () => {
  const f = await home({
    one: [listed("7", "Lantern"), listed("8", "Harbour")],
    two: [listed("7", "Harbour"), listed("9", "Grey Pier")],
  });

  const shown = f.shown(
    [saved("one", "7", { savedAt: 2 }), saved("two", "7"), saved("two", "8", { savedAt: 0 })],
    [
      ["one", "7"],
      ["two", "7"],
      ["one", "9"],
    ],
  );

  expect(shown.watchlist).toEqual(["Lantern", "Harbour", "not-listed"]);
  expect(shown.continuing).toEqual(["Harbour", "Lantern"]);
});

it("goes by the TMDB id a movie was saved with, not by a provider id given to another", async () => {
  const f = await home({
    one: [
      listed("7", "Another Film", { tmdbId: "200" }),
      listed("30", "Lantern", { tmdbId: "100" }),
      listed("8", "Nameless"),
      listed("9", "Harbour"),
    ],
  });

  const shown = f.shown([
    saved("one", "7", { tmdbId: "100", savedAt: 3 }),
    saved("one", "8", { tmdbId: "300", savedAt: 2 }),
    saved("one", "9", { tmdbId: "", savedAt: 1 }),
  ]);

  expect(shown.watchlist).toEqual(["Lantern", "not-listed", "Harbour"]);
  expect(shown.opens).toEqual(["30", null, "9"]);
});

it("shows no film for a saved adult title with the same TMDB id", async () => {
  const f = await home({ one: [listed("7", "Lantern", { tmdbId: "100" })] });

  const shown = f.shown([
    saved("one", "7", { tmdbId: "100", savedAt: 2 }),
    saved("one", "1", { tmdbId: "100", adult: true }),
  ]);

  expect(shown.watchlist).toEqual(["Lantern", "not-listed"]);
});

it("follows new lists, a removed movie, another language and newer metadata", async () => {
  let revision = 0;
  let name = "Lantern";

  const f = await home(
    {
      one: [
        listed("7", "Lantern (EN)", { tmdbId: "100" }),
        listed("8", "Lantern (NL)", { tmdbId: "100" }),
        listed("9", "Harbour"),
      ],
    },
    {
      facts: {
        get: () => ({
          language: "en",
          genres: [],
          popularity: 1,
          rating: 7,
          votes: 500,
          poster: null,
          backdrop: null,
          collection: null,
        }),
        name: () => ({ name, original: null }),
        services: () => [],
      },
      revision: () => revision,
      subscribe: () => () => {},
      about: async () => null,
    },
  );

  const shown = () =>
    f.shown([saved("one", "x", { tmdbId: "100", savedAt: 2 }), saved("one", "9")], [["one", "9"]]);

  expect(shown()).toMatchObject({
    watchlist: ["Lantern", "Harbour"],
    opens: ["7", "9"],
    continuing: ["Harbour"],
  });

  f.speak("nl");
  await vi.waitFor(() => expect(shown().opens).toEqual(["8", "9"]));

  name = "De lantaarn";
  revision++;
  await vi.waitFor(() => expect(shown().watchlist).toEqual(["De lantaarn", "Harbour"]));

  f.lists["one"] = [listed("9", "Harbour Lights")];
  await f.refresh();
  expect(shown()).toMatchObject({
    watchlist: ["not-listed", "Harbour Lights"],
    continuing: ["Harbour Lights"],
  });

  f.lists["one"] = [];
  await f.refresh();
  expect(shown()).toMatchObject({ watchlist: ["not-listed", "not-listed"], continuing: [] });
});

it("shows the first by name of the movies that were versions of one saved movie", async () => {
  const f = await home({
    one: [listed("7", "Zeta"), listed("8", "Harbour"), listed("9", "Lantern")],
  });

  const shown = f.shown([saved("one", "7", { versionIds: ["7", "9", "8"] })]);

  expect(shown.watchlist).toEqual(["Harbour"]);
  expect(shown.byName).toEqual(["Harbour"]);
});

it("fills the movie shelf with the newest that open, past a signed-out provider's", async () => {
  const many = (from: number, addedAt: number) =>
    Array.from({ length: 25 }, (_, i) =>
      listed(String(from + i), `Movie ${from + i}`, { addedAt: addedAt - i }),
    );

  const both = { tmdbId: "100", addedAt: 9000 };

  const f = await home(
    {
      out: [listed("1", "Lantern", both), ...many(100, 8000)],
      open: [listed("2", "Lantern", both), ...many(200, 5000)],
    },
    undefined,
    "out",
  );

  expect(f.shown([]).movies).toEqual([
    "open 2",
    ...Array.from({ length: 19 }, (_, i) => `open ${200 + i}`),
  ]);
});
