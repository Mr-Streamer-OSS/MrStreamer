import { describe, expect, it } from "vitest";
import { ownedKey } from "@mrstreamer/contracts/subscription";
import type { TitleFilters } from "@mrstreamer/contracts/title-filters";
import { indexCatalogue, searchPage } from "../src/ondemand/catalogue.ts";
import {
  filterCounts,
  filterOptions,
  filterTitles,
  type FilterFiles,
} from "../src/ondemand/filters.ts";
import { languageHints, suitability, versionHint } from "../src/ondemand/languages.ts";
import type { OnDemandCatalogue, ProviderTitle } from "../src/provider.ts";

function row(id: string, name: string, tmdbId: string | null): ProviderTitle {
  return {
    id,
    name,
    tmdbId,
    posterUrl: null,
    backdropUrl: null,
    rating: null,
    addedAt: null,
    releaseDate: null,
    categoryIds: [],
    adult: false,
    container: "mp4",
  };
}

const catalogue: OnDemandCatalogue = {
  movieCategories: [],
  seriesCategories: [],
  movies: [
    row("en", "Harbour FHD (EN)", "1"),
    row("nl", "Harbour 4K (NL)", "1"),
    row("unknown", "Fog", null),
    row("sd", "Quay SD (MULTI)", null),
  ],
  series: [row("series", "Harbour HD (EN)", "2")],
};

const index = indexCatalogue([{ subscriptionId: "provider", catalogue }], "en");
const key = (id: string) => ownedKey({ subscriptionId: "provider", id });

const tracks = (audio: readonly (string | null)[], subtitles: readonly (string | null)[]) => ({
  audio,
  subtitles,
});

describe("current-kind library filters", () => {
  it("applies every ranked-search filter to one real file while retaining the title's choices", () => {
    const files: FilterFiles = new Map([
      [key("en"), [{ tags: ["FHD", "EN"], tracks: tracks(["en"], ["nl"]) }]],
      [key("nl"), [{ tags: ["4K", "NL"], tracks: tracks(["nl"], ["en"]) }]],
    ]);

    expect(
      searchPage(index, "movie", "harbour", undefined, 1, {
        filters: { quality: "4k", language: "nl", verified: { kind: "subtitles", language: "nl" } },
        files,
      }),
    ).toEqual({ titles: [], total: 0, unfiltered: 1 });

    const page = searchPage(index, "movie", "harbour", undefined, 1, {
      filters: { quality: "4k", language: "nl", verified: { kind: "audio", language: "nl" } },
      files,
    });

    expect(page).toMatchObject({
      total: 1,
      unfiltered: 1,
      titles: [{ id: "nl", subscriptionId: "provider", tags: ["NL", "4K"] }],
    });
    expect(page.titles[0]?.versions).toEqual(index.movies.titles[0]?.versions);
  });

  it("keeps original sound and multiple subtitle marks out of generic multiple-language hints", () => {
    expect(languageHints(["VO"])).toEqual(["unknown"]);
    expect(languageHints(["MULTISUB"])).toEqual(["unknown"]);
    expect(languageHints(["MULTI SUB"])).toEqual(["unknown"]);
    expect(languageHints(["MULTI AUDIO"])).toEqual(["multi"]);
    expect(suitability(["VO"], "en")).toBe(3);
    expect(suitability(["MULTISUB"], "en")).toBe(3);
    expect([versionHint(["VO"], "en").label, versionHint(["MULTISUB"], "en").label]).toEqual([
      "Original sound",
      "Several subtitle languages",
    ]);
  });
  it("requires quality, name language and verified tracks on the same real movie version", () => {
    const files: FilterFiles = new Map([
      [key("en"), [{ tags: ["FHD", "EN"], tracks: tracks(["en"], ["nl"]) }]],
      [key("nl"), [{ tags: ["4K", "NL"], tracks: tracks(["nl"], ["en"]) }]],
    ]);

    expect(
      filterTitles(
        index.movies.titles,
        { quality: "4k", language: "nl", verified: { kind: "subtitles", language: "nl" } },
        files,
      ),
    ).toEqual([]);

    const matches = filterTitles(
      index.movies.titles,
      { quality: "4k", language: "nl", verified: { kind: "audio", language: "nl" } },
      files,
    );

    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ subscriptionId: "provider", id: "nl", tags: ["NL", "4K"] });
    expect(matches[0]?.versions).toEqual(index.movies.titles[0]?.versions);
    expect(index.movies.titles[0]?.id).toBe("en");
  });

  it("keeps unread files and unknown language tracks honest, without inferring audio from a name", () => {
    const files: FilterFiles = new Map([
      [key("nl"), [{ tags: ["4K", "NL"], tracks: tracks([null], []) }]],
    ]);

    expect(
      filterTitles(index.movies.titles, { verified: { kind: "audio", language: "nl" } }, files),
    ).toEqual([]);
    expect(
      filterTitles(index.movies.titles, { quality: "unknown", language: "unknown" }, files).map(
        (t) => t.id,
      ),
    ).toEqual(["unknown"]);
    expect(
      filterTitles(
        index.movies.titles,
        { quality: "4k", verified: { kind: "audio", language: "unknown" } },
        files,
      ).map((t) => t.id),
    ).toEqual(["nl"]);
    expect(
      filterTitles(
        index.movies.titles,
        { verified: { kind: "audio", language: "unknown" } },
        files,
      ).map((t) => t.id),
    ).toEqual(["nl"]);
    expect(
      filterTitles(
        index.movies.titles,
        { verified: { kind: "subtitles", language: "unknown" } },
        files,
      ),
    ).toEqual([]);
    expect(filterOptions(index.movies.titles, files).verified).toEqual([
      { kind: "audio", language: "unknown" },
    ]);
  });

  it("does not combine one episode's hints with another episode's tracks", () => {
    const files: FilterFiles = new Map([
      [
        key("series"),
        [{ tags: ["4K", "NL"] }, { tags: ["FHD", "EN"], tracks: tracks(["nl"], ["nl"]) }],
      ],
    ]);

    expect(
      filterTitles(
        index.series.titles,
        { quality: "4k", verified: { kind: "audio", language: "nl" } },
        files,
      ),
    ).toEqual([]);
    expect(
      filterTitles(
        index.series.titles,
        { quality: "full-hd", verified: { kind: "audio", language: "nl" } },
        files,
      ).map((t) => t.id),
    ).toEqual(["series"]);
  });

  it("offers only current-kind hints and keeps verified words hidden until a file has facts", () => {
    expect(filterOptions(index.movies.titles, new Map())).toMatchObject({
      qualities: ["4k", "full-hd", "sd", "unknown"],
      languages: ["en", "multi", "nl", "unknown"],
      verified: [],
      files: 0,
    });

    const files: FilterFiles = new Map([
      [key("en"), [{ tags: ["FHD", "EN"], tracks: tracks(["en"], ["nl", null]) }]],
    ]);

    expect(filterOptions(index.movies.titles, files)).toMatchObject({
      files: 1,
      verified: expect.arrayContaining([
        { kind: "audio", language: "en" },
        { kind: "subtitles", language: "nl" },
        { kind: "subtitles", language: "unknown" },
      ]),
    });
    expect(filterOptions(index.series.titles, files)).toEqual({
      genres: [],
      unknownRuntime: 1,
      qualities: ["hd"],
      languages: ["en"],
      verified: [],
      files: 0,
    });
  });
});

it("keeps source, year, rating and loaded runtime on one exact version and excludes unknown ranges", () => {
  const current = indexCatalogue(
    [
      {
        subscriptionId: "provider",
        catalogue: {
          ...catalogue,
          movies: [
            { ...row("en", "Harbour (2020) FHD (EN)", "1"), rating: 9, releaseDate: "2020-01-01" },
            { ...row("nl", "Harbour (2024) 4K (NL)", "1"), rating: 5, releaseDate: "2024-01-01" },
            row("unknown", "Fog", null),
          ],
        },
      },
    ],
    "en",
  );

  const titles = current.movies.titles;
  const files: FilterFiles = new Map([[key("nl"), [{ tags: ["4K", "NL"], runtime: 5400 }]]]);
  expect(filterTitles(titles, { quality: "4k", rating: { min: 8 } }, files)).toEqual([]);
  expect(filterTitles(titles, { year: { min: 2023 }, rating: { min: 8 } }, files)).toEqual([]);
  expect(filterTitles(titles, { runtime: { min: 1 } }, new Map())).toEqual([]);
  expect(filterTitles(titles, { sourceIds: ["other"], runtime: { min: 1 } }, files)).toEqual([]);
  expect(
    filterTitles(titles, { year: { min: 2023 }, runtime: { min: 5400, max: 5400 } }, files).map(
      (title) => title.id,
    ),
  ).toEqual(["nl"]);
});

it("requires the chosen source, genre and viewer watch state on the version that meets quality", () => {
  const files: FilterFiles = new Map([
    [key("en"), [{ tags: ["FHD", "EN"], genres: ["Drama"], watched: "watched" }]],
    [key("nl"), [{ tags: ["4K", "NL"], genres: ["Comedy"], watched: "in-progress" }]],
  ]);

  expect(filterTitles(index.movies.titles, { quality: "4k", watched: "watched" }, files)).toEqual(
    [],
  );
  expect(filterTitles(index.movies.titles, { quality: "4k", genres: ["Drama"] }, files)).toEqual(
    [],
  );
  expect(
    filterTitles(
      index.movies.titles,
      {
        quality: "4k",
        genres: ["Drama", "Comedy"],
        sourceIds: ["provider"],
        watched: "in-progress",
      },
      files,
    ).map((title) => title.id),
  ).toEqual(["nl"]);
});

describe("choices with how many titles each would show", () => {
  // Two subscriptions share Harbour: English in FHD and 4K, and Dutch in 4K.
  const counted = indexCatalogue(
    [
      {
        subscriptionId: "a",
        catalogue: {
          ...catalogue,
          movies: [
            { ...row("1", "Harbour (2020) FHD (EN)", "1"), rating: 9 },
            { ...row("2", "Harbour (2024) 4K (NL)", "1"), rating: 5 },
            { ...row("3", "Quay (2024) SD (MULTI)", "2"), rating: 9 },
            row("4", "Fog", null),
          ],
        },
      },
      {
        subscriptionId: "b",
        catalogue: {
          ...catalogue,
          movies: [
            { ...row("1", "Harbour (2020) 4K (EN)", "1"), rating: 7 },
            { ...row("2", "Lantern (2024) HD (NL) (EN)", "3"), rating: 6 },
          ],
        },
      },
    ],
    "en",
  ).movies.titles;

  const files: FilterFiles = new Map([
    [
      "a:1",
      [
        {
          tags: ["FHD", "EN"],
          tracks: tracks(["en", "en"], ["nl", "zh"]),
          genres: ["Drama"],
          runtime: 5400,
          watched: "watched",
        },
      ],
    ],
    ["b:1", [{ tags: ["4K", "EN"], tracks: tracks(["en", null], []), watched: "in-progress" }]],
    [
      "a:3",
      [
        { tags: ["SD", "MULTI"], tracks: tracks(["nl"], ["en", null]), genres: ["Drama"] },
        { tags: ["HD", "EN"], tracks: tracks([null], ["nl"]), genres: ["Comedy"], runtime: 2700 },
      ],
    ],
    ["b:2", []],
  ]);

  const count = (value: string, count: number) => ({ value, count });

  const heard = (kind: "audio" | "subtitles", language: string, count: number) => ({
    value: { kind, language },
    count,
  });

  it("counts a title once per choice, however many versions, files and tracks have it", () => {
    expect(filterCounts(counted, {}, files)).toEqual({
      qualities: [
        count("4k", 1),
        count("full-hd", 1),
        count("hd", 1),
        count("sd", 1),
        count("unknown", 1),
      ],
      languages: [count("en", 2), count("multi", 1), count("nl", 1), count("unknown", 1)],
      verified: [
        heard("audio", "en", 1),
        heard("audio", "nl", 1),
        heard("audio", "unknown", 2),
        heard("subtitles", "en", 1),
        heard("subtitles", "nl", 2),
        heard("subtitles", "zh", 1),
        heard("subtitles", "unknown", 1),
      ],
      files: 4,
    });
  });

  it("keeps the other active filters on the same file and offers choices that match nothing", () => {
    // Harbour has Dutch 4K and Dutch subtitles, but in different files.
    const found = filterCounts(
      counted,
      { language: "nl", verified: { kind: "subtitles", language: "nl" } },
      files,
    );

    expect(found.qualities.map((each) => each.count)).toEqual([0, 0, 0, 0, 0]);
    expect(found.languages).toEqual([
      count("en", 2),
      count("multi", 0),
      count("nl", 0),
      count("unknown", 0),
    ]);
    expect(found.verified.every((each) => each.count === 0)).toBe(true);
    expect(found.files).toBe(4);
  });

  it("offers and counts only versions that may open", () => {
    const only4K = filterCounts(counted, {}, files, ({ tags }) => tags.includes("4K"));
    expect(only4K).toEqual({
      qualities: [count("4k", 1)],
      languages: [count("en", 1), count("nl", 1)],
      verified: [heard("audio", "en", 1), heard("audio", "unknown", 1)],
      files: 1,
    });
  });

  it("counts what filtering by each choice returns, with every other filter active or not", () => {
    const filters: { readonly [Key in keyof TitleFilters]-?: readonly TitleFilters[Key][] } = {
      quality: ["4k", "unknown"],
      language: ["en", "nl"],
      verified: [
        { kind: "audio", language: "en" },
        { kind: "subtitles", language: "unknown" },
      ],
      genres: [["Drama"]],
      year: [{ min: 2021 }],
      runtime: [{ min: 3600 }],
      rating: [{ min: 6, max: 8 }],
      watched: ["in-progress"],
      sourceIds: [["b"]],
    };

    const combinations = Object.entries(filters).reduce<TitleFilters[]>(
      (made, [name, values]) =>
        made.flatMap((each) => [each, ...values.map((value) => ({ ...each, [name]: value }))]),
      [{}],
    );

    let shown = 0;

    for (const facts of [files, new Map()])
      for (const each of combinations) {
        const found = filterCounts(counted, each, facts);
        const offered = filterOptions(counted, facts);

        const kept = (more: TitleFilters) =>
          filterTitles(counted, { ...each, ...more }, facts).length;

        shown += kept({});
        expect(found, JSON.stringify(each)).toEqual({
          qualities: offered.qualities.map((value) => ({ value, count: kept({ quality: value }) })),
          languages: offered.languages.map((value) => ({
            value,
            count: kept({ language: value }),
          })),
          verified: offered.verified.map((value) => ({ value, count: kept({ verified: value }) })),
          files: offered.files,
        });
      }

    expect(combinations).toHaveLength(27 * 64);
    expect(shown).toBeGreaterThan(100);
  });
});
