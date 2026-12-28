import type { Title } from "@mrstreamer/contracts/ondemand";
import { describe, expect, it } from "vitest";
import {
  indexCatalogue,
  narrowingPageSteps,
  searchPage,
  type IndexedCatalogue,
  type SearchMatches,
  type TitleSearchAliases,
} from "../src/ondemand/catalogue.ts";
import type { OnDemandCatalogue, ProviderTitle } from "../src/provider.ts";
import { finish } from "../src/steps.ts";

// A search that goes on from the matches of the one before it, as each phone's Search screen has
// it do, against the same search of every title.

const movie = (
  id: string,
  name: string,
  year: number | null = null,
  addedAt = 1,
): ProviderTitle => ({
  id,
  name,
  addedAt,
  releaseDate: year === null ? null : `${year}-06-01`,
  posterUrl: null,
  backdropUrl: null,
  rating: null,
  categoryIds: [],
  adult: false,
  container: "mkv",
  tmdbId: null,
});

const indexed = (movies: readonly ProviderTitle[], series: readonly ProviderTitle[] = []) =>
  indexCatalogue(
    [
      {
        subscriptionId: "one",
        catalogue: {
          movies,
          movieCategories: [],
          series,
          seriesCategories: [],
        } satisfies OnDemandCatalogue,
      },
    ],
    "en",
  );

type Aliases = (title: Title) => string | TitleSearchAliases;

/** One screen's searches, each going on from the last, and how many titles each looked at. */
function typing(index: IndexedCatalogue, names: Aliases = () => "", limit = 20) {
  let last: SearchMatches | undefined;

  return (query: string, on = index) => {
    let looked = 0;

    const found = finish(
      narrowingPageSteps(
        on,
        "movie",
        query,
        last,
        (title) => {
          looked++;

          return names(title);
        },
        limit,
      ),
    );

    last = found.matches;

    return { ids: found.titles.map((title) => title.id), total: found.total, looked };
  };
}

/** The same search of every title. */
const whole = (index: IndexedCatalogue, query: string, names?: Aliases, limit = 20) => {
  const page = searchPage(index, "movie", query, names, limit);

  return { ids: page.titles.map((title) => title.id), total: page.total };
};

describe("a search going on from the one before it", () => {
  const nights = indexed([
    movie("watch", "Night Watch", 2015),
    movie("nightingale", "The Nightingale", 2018, 9),
    movie("night", "Night", 1990),
    movie("2010", "Night 2010", 1999),
    movie("nil", "Nil by Mouth", 1997),
    movie("other", "Heat", 2015),
  ]);

  it("looks only through what the text before it matched as letters are typed on", () => {
    const search = typing(nights);
    expect(search("n").looked).toBe(6);
    expect(search("ni")).toMatchObject({ looked: 5, total: 5 });
    expect(search("nig")).toMatchObject({ looked: 5, total: 4 });
    expect(search("nigh")).toMatchObject({ looked: 4, total: 4 });
    expect(search("night w")).toEqual({ ids: ["watch"], total: 1, looked: 4 });
    // Shorter and other text can match what the last left out.
    expect(search("night")).toMatchObject({ looked: 6, total: 4 });
    expect(search("heat")).toEqual({ ids: ["other"], total: 1, looked: 6 });
  });

  it("goes on from every match, not the page that showed, and finds the next page in them", () => {
    const rows = Array.from({ length: 200 }, (_, n) =>
      movie(String(n), n % 2 ? `Story ${n}` : `Other ${n}`, null, n),
    );

    const index = indexed([...rows, movie("last", "Story zz", null, -1)]);
    const search = typing(index, undefined, 20);
    expect(search("story")).toMatchObject({ total: 101, looked: 201 });
    // The oldest match was on no page of the 101.
    expect(search("story z")).toEqual({ ids: ["last"], total: 1, looked: 101 });
    let matches: SearchMatches | undefined;

    for (const limit of [20, 40, 60]) {
      const page = finish(narrowingPageSteps(index, "movie", "story", matches, undefined, limit));

      expect({ ids: page.titles.map(({ id }) => id), total: page.total }).toEqual(
        whole(index, "story", undefined, limit),
      );
      matches = page.matches;
    }
  });

  it("finds a title by its year that its name alone kept out before", () => {
    const search = typing(nights);
    search("night");
    expect(search("night 201")).toMatchObject({ ids: ["2010"], total: 1 });
    // Night Watch says no 201: only its release year answers for 2015.
    expect(search("night 2015")).toEqual({ ids: ["watch"], total: 1, looked: 6 });
    // The same year on both sides narrows, by the words beside it.
    expect(search("night w 2015")).toEqual({ ids: ["watch"], total: 1, looked: 1 });
    // A year typed whole after words it holds, as pasted.
    search("night");
    expect(search("night 2015")).toEqual({ ids: ["watch"], total: 1, looked: 4 });
  });

  it.each([
    ["another year", "night 2018", "night 2015", ["watch"]],
    ["a year taken away", "night 2015", "night", ["nightingale", "night", "2010", "watch"]],
    ["an earlier year turned into a word", "2010 2015", "2010 2015 1999", []],
    ["a year another one follows", "night 2015", "night 2015 1990", []],
    ["a word joined on", "night w", "nightw", []],
    ["words the other way round", "watch night", "night watch", ["watch"]],
    ["no words before", " - ", "nil", ["nil"]],
  ])("finds the same after %s", (_, before, after, ids) => {
    const search = typing(nights);
    search(before);
    const found = search(after);
    expect(new Set(found.ids)).toEqual(new Set(ids));
    expect(found).toMatchObject(whole(nights, after));
  });

  it("searches every title of lists indexed again, and each kind apart", () => {
    const rows = [movie("a", "Night"), movie("b", "Nightfall"), movie("c", "Else")];
    const index = indexed(rows, [movie("s", "Night Shift")]);
    const search = typing(index);
    search("ni");
    const again = indexed([...rows, movie("d", "Nightmare")]);
    expect(search("nig", again)).toMatchObject({ total: 3, looked: 4 });

    const movies = finish(narrowingPageSteps(index, "movie", "ni", undefined));
    const series = finish(narrowingPageSteps(index, "series", "nig", movies.matches));
    expect(series.titles.map(({ id }) => id)).toEqual(["s"]);
  });

  it("matches nothing, and leaves nothing to go on from, without words", () => {
    const search = typing(nights);
    expect(search("")).toEqual({ ids: [], total: 0, looked: 0 });
    expect(search("n").total).toBe(5);
    expect(search("  ")).toEqual({ ids: [], total: 0, looked: 0 });
    expect(search("night").total).toBe(4);
  });

  it("gives its matches only once it is finished", () => {
    const index = indexed(Array.from({ length: 400 }, (_, n) => movie(String(n), `Story ${n}`)));
    finish(narrowingPageSteps(index, "movie", "s", undefined));
    const stopped = narrowingPageSteps(index, "movie", "st", undefined);

    for (let slice = 0; slice < 3; slice++)
      expect(stopped.next()).toEqual({ done: false, value: undefined });
  });
});

/** Repeatable numbers under `below`, the same each run. */
function numbers(seed: number) {
  let state = seed;

  return (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;

    return Math.floor((state / 2 ** 32) * below);
  };
}

describe("any text typed on", () => {
  const WORDS = [
    "Night",
    "Nightfall",
    "Knight",
    "Één",
    "Amélie",
    "Café",
    "Spider-Man",
    "Spiderman",
    "O'Brien",
    "Obrien",
    "The",
    "the",
    "2012",
    "1984",
    "2015",
    "20",
    "201",
    "Heat",
    "Heather",
    "X-Men",
    "Ωmega",
    "ΟΔΟΣ",
    "Straße",
    "ﬁlm",
    "１９９５",
    "Ni",
    "N",
    "(NL)",
    "FR",
    "HD",
    "Watch",
    "Ex\u0302tra",
  ];

  const YEARS = [1984, 1995, 2012, 2015, null];

  it.each([1, 2, 3, 4])("finds what a search of every title does, run %i", (seed) => {
    const pick = numbers(seed);
    const one = <T>(from: readonly T[]) => from[pick(from.length)] as T;

    const phrase = (most: number) =>
      Array.from({ length: 1 + pick(most) }, () => one(WORDS)).join(" ");

    const rows = Array.from({ length: 700 }, (_, n) => ({
      // Few dates, so ties are many and keep catalogue order.
      ...movie(String(n), phrase(3), one(YEARS), pick(3)),
      tmdbId: pick(2) ? String(n % 400) : null,
      adult: pick(20) === 0,
    }));

    const index = indexed(rows);

    const known = new Map(
      rows.flatMap(({ tmdbId }) =>
        tmdbId && pick(2)
          ? [[tmdbId, { title: phrase(2), original: one([null, phrase(2)]), names: [phrase(2)] }]]
          : [],
      ),
    );

    const names: Aliases = (title) => (title.tmdbId && known.get(title.tmdbId)) || "";
    const wrong: unknown[] = [];
    let steps = 0;
    let narrowed = 0;

    for (let session = 0; session < 40; session++) {
      const limit = one([1, 20, 21, 60, Infinity]);
      const aliased = pick(3) > 0 ? names : undefined;
      const search = typing(index, aliased, limit);
      // Typed a few characters at a time, now and then taken back, repeated or moved.
      const target = [phrase(3), one(["", " 2015", " 1995", " １９８４", " 2012 2015"])].join("");
      let typed = "";
      let at = 0;

      while (at < target.length) {
        const next = at + 1 + pick(3);
        typed += target.slice(at, next);
        at = next;

        const turn = pick(24);

        if (turn < 3) typed = typed.slice(0, -1 - pick(3));
        else if (turn < 5) typed = `${typed} ${one(typed.split(" "))}`;
        else if (turn < 7) typed = typed.split(" ").toReversed().join(" ");
        const { looked, ...found } = search(typed);
        const full = whole(index, typed, aliased, limit);
        steps++;

        if (looked < rows.length / 2) narrowed++;

        if (JSON.stringify(found) !== JSON.stringify(full)) wrong.push({ typed, found, full });
      }
    }

    expect(wrong).toEqual([]);
    expect(steps).toBeGreaterThan(150);
    expect(narrowed).toBeGreaterThan(steps / 4);
  });
});
