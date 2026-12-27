import { indexCatalogue, kindOf } from "@mrstreamer/core/ondemand/catalogue";
import { collections } from "@mrstreamer/core/ondemand/collections";
import type { FilterFile } from "@mrstreamer/core/ondemand/filters";
import type { ProviderTitle } from "@mrstreamer/core/provider";
import { ownedKey } from "@mrstreamer/contracts/subscription";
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

it("filters the 4K collection by its 4K versions only", () => {
  const english = { filters: { language: "en" } } as const;

  expect(ids(browseCollection(made, "all", english))).toEqual(["zulu-hd", "bravo-4k"]);
  expect(ids(browseCollection(made, "4k", english))).toEqual(["bravo-4k"]);
});

it("counts found tracks only from the file facts it is given", () => {
  const sound = { kind: "audio", language: "en" } as const;
  const file: FilterFile = { tags: ["4K"], tracks: { audio: ["en"], subtitles: [] } };
  const files = new Map([[ownedKey({ subscriptionId: "a", id: "zulu-4k" }), [file]]]);

  const heard = browseCollection(made, "all", { filters: { verified: sound } }, files);

  expect(ids(heard)).toEqual(["zulu-4k"]);
  expect(heard.verified).toEqual([{ value: sound, count: 1 }]);
  expect(browseCollection(made, "all", { filters: {} }).verified).toEqual([]);
});
