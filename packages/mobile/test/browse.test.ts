import { indexCatalogue, kindOf } from "@mrstreamer/core/ondemand/catalogue";
import { collections } from "@mrstreamer/core/ondemand/collections";
import type { ProviderTitle } from "@mrstreamer/core/provider";
import { expect, it } from "vitest";
import { browseCollection } from "../library/browse.ts";

const movie = (id: string, name: string, tmdbId: string, addedAt: number): ProviderTitle => ({
  id,
  name,
  tmdbId,
  posterUrl: null,
  backdropUrl: null,
  adult: false,
  rating: 8,
  addedAt,
  releaseDate: null,
  categoryIds: [],
  container: "mp4",
});

const index = indexCatalogue(
  [
    {
      subscriptionId: "a",
      catalogue: {
        movieCategories: [],
        seriesCategories: [],
        movies: [
          movie("zulu-hd", "Zulu HD (EN)", "1", 3),
          movie("zulu-4k", "Zulu 4K (NL)", "1", 3),
          movie("bravo-4k", "Bravo 4K (EN)", "2", 2),
          movie("alpha", "Alpha", "3", 1),
        ],
        series: [],
      },
    },
  ],
  "en",
);

const made = collections({
  kind: "movie",
  titles: kindOf(index, "movie").titles,
  language: "en",
  metadata: () => null,
  names: () => null,
  services: [],
  now: 10,
});

const ids = (result: ReturnType<typeof browseCollection>) => result.titles.map((title) => title.id);

it("lists a collection in its own order until another is chosen", () => {
  const usual = browseCollection(made, "all", { filters: {} });

  expect(usual.sort).toBe("added");
  expect(ids(usual)).toEqual(["zulu-hd", "bravo-4k", "alpha"]);

  const byTitle = browseCollection(made, "all", { sort: "title", filters: {} });

  expect(byTitle.sort).toBe("title");
  expect(ids(byTitle)).toEqual(["alpha", "bravo-4k", "zulu-hd"]);
});

it("keeps the whole collection's total while filters narrow its titles", () => {
  const dutch = browseCollection(made, "all", { filters: { language: "nl" } });

  expect(ids(dutch)).toEqual(["zulu-4k"]);
  expect(dutch.total).toBe(3);
});
