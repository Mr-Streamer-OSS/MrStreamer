import type { Json } from "@mrstreamer/contracts/json";
import type { Decode, FileRead } from "@mrstreamer/contracts/persisted-file";
import { describe, expect, it, vi } from "vitest";
import { ownedKey } from "@mrstreamer/contracts/subscription";
import { indexCatalogue } from "@mrstreamer/core/ondemand/catalogue";
import { collections } from "@mrstreamer/core/ondemand/collections";
import type { TitleMetadata } from "@mrstreamer/core/metadata/tmdb";
import type { OnDemandCatalogue, ProviderTitle } from "@mrstreamer/core/provider";
import { browseCollection } from "../src/library/browse.ts";
import { libraryModel, type LibrarySource, type MetadataPort } from "../src/library/model.ts";
import { chosenVersion, versionMemory } from "../src/library/versions.ts";
import { about, fixture } from "./library-fixture.ts";

function fakeVersionReader(read: () => Json | undefined) {
  return <A, E>(
    _name: string,
    decode: Decode<A, E>,
    unreadable: (cause: unknown) => E,
  ): FileRead<A, E> => {
    try {
      const value = read();

      if (value === undefined) return { kind: "missing" };

      return decode(value);
    } catch (cause) {
      return { kind: "unreadable", error: unreadable(cause) };
    }
  };
}

function versions() {
  const row = (id: string, name: string): ProviderTitle => ({
    id,
    name,
    tmdbId: "1",
    posterUrl: null,
    backdropUrl: null,
    adult: false,
    rating: 8,
    addedAt: 1,
    releaseDate: null,
    categoryIds: [],
    container: "mp4",
  });

  const index = indexCatalogue(
    [
      {
        subscriptionId: "source",
        catalogue: {
          movies: [row("en", "Alpha HD (EN)"), row("nl", "Alpha 4K (NL)")],
          series: [],
          movieCategories: [],
          seriesCategories: [],
        },
      },
    ],
    "en",
  );

  const made = collections({
    kind: "movie",
    titles: index.movies.titles,
    language: "en",
    metadata: () => null,
    names: () => null,
    services: [],
    now: 1,
  });

  return { made, title: index.movies.titles[0]! };
}

/** A provider's lists of `count` films, each with an English and a Dutch version. */
function films(prefix: string, count: number): OnDemandCatalogue {
  const row = (at: number, language: string): ProviderTitle => ({
    id: `${prefix}-${at}-${language}`,
    name: `${prefix} ${at} (${language.toUpperCase()})`,
    tmdbId: `${prefix}-${at}`,
    posterUrl: null,
    backdropUrl: null,
    adult: false,
    rating: 8,
    addedAt: 1,
    releaseDate: null,
    categoryIds: [],
    container: "mp4",
  });

  return {
    movies: Array.from({ length: count }, (_, at) => [row(at, "en"), row(at, "nl")]).flat(),
    series: [],
    movieCategories: [],
    seriesCategories: [],
  };
}

const listing = (id: string, catalogue: () => Promise<OnDemandCatalogue>): LibrarySource => ({
  id,
  label: id,
  catalogue,
  details: async () => {
    throw new Error("Not asked");
  },
});

/** Has every slice of work take a task of its own, however fast this machine is. */
function slowly() {
  let at = 0;

  return vi.spyOn(Date, "now").mockImplementation(() => (at += 1000));
}

const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const facts = (genres: readonly number[]): TitleMetadata => ({
  genres,
  language: "en",
  popularity: 1,
  rating: 8,
  votes: 200,
  collection: null,
  backdrop: null,
});

/** A metadata port that answers for every title with `get`. */
const metadataOf = (port: {
  revision(): number;
  get(): TitleMetadata | null;
  services?(): void;
}): MetadataPort => ({
  revision: port.revision,
  subscribe: () => () => {},
  about: async () => null,
  facts: {
    get: port.get,
    name: () => null,
    services: () => {
      port.services?.();

      return [];
    },
  },
});

describe("Android library lists worked out in tasks", () => {
  it("keeps the last lists while newer ones are worked out between other tasks", async () => {
    const clock = slowly();

    try {
      let lists = films("Old", 500);
      const source = listing("a", async () => lists);
      const model = libraryModel({ sources: () => [source], language: () => "en", now: () => 9 });

      const names = () =>
        new Set(
          model
            .made("movie")
            .list("all", "title")
            .map((t) => t.title),
        );

      await model.refresh();
      const old = names();
      expect(old.size).toBe(500);
      lists = films("New", 600);
      const done = model.refresh();
      let turns = 0;

      while (model.state.get().loading) {
        expect(names()).toEqual(old);
        await turn();
        turns++;
      }

      // 600 films are at least six slices to index and as many to rank.
      expect(turns).toBeGreaterThan(12);
      expect(names().size).toBe(600);
      expect(names().has("New 0")).toBe(true);
      await done;
    } finally {
      clock.mockRestore();
    }
  });

  it("stops for a newer language and never shows the older one's titles", async () => {
    const clock = slowly();

    try {
      let language = "en";
      let reads = 0;
      const source = listing("a", async () => films("Film", 1000));

      const model = libraryModel({
        sources: () => [source],
        language: () => language,
        now: () => 9,
        metadata: {
          revision: () => 0,
          subscribe: () => () => {},
          about: async () => null,
          facts: {
            get: () => {
              if (++reads === 150) language = "nl";

              return null;
            },
            name: () => null,
            services: () => [],
          },
        },
      });

      const opened: (string | undefined)[] = [];
      model.state.subscribe(() => opened.push(model.made("movie").list("all")[0]?.id));
      await model.refresh();
      expect(reads).toBeLessThan(1300);
      expect(opened.filter(Boolean)).toEqual(["Film-0-nl"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("finishes what newer metadata interrupts, shows it, then makes the newest a moment later", async () => {
    vi.useFakeTimers();
    slowly();

    try {
      let revision = 0;
      let reads = 0;
      const source = listing("a", async () => films("Film", 1000));

      const model = libraryModel({
        sources: () => [source],
        language: () => "en",
        now: () => 9,
        metadata: metadataOf({
          revision: () => revision,
          get: () => {
            if (revision > 0 && ++reads === 500) revision = 2;

            return facts([[18], [35], [27]][revision] ?? []);
          },
        }),
      });

      const seen: string[] = [];

      const read = () => {
        // Made while the metadata changed, a list can hold both; the older never comes back.
        const genre = model.made("movie").genres().at(-1)?.name;

        if (genre && genre !== seen.at(-1)) seen.push(genre);
      };

      model.state.subscribe(read);
      const done = model.refresh();
      await vi.advanceTimersByTimeAsync(200);
      await done;
      expect(seen).toEqual(["Drama"]);

      revision = 1;
      read();
      await vi.advanceTimersByTimeAsync(200);
      expect(seen).toHaveLength(2);
      expect(reads).toBe(1000);
      await vi.advanceTimersByTimeAsync(2500);
      expect(reads).toBe(1000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(model.made("movie").genres()).toMatchObject([{ name: "Horror", count: 1000 }]);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("ends a refresh, and tells what failed, however much metadata keeps arriving", async () => {
    vi.useFakeTimers();
    slowly();

    try {
      let revision = 0;
      let arriving = false;
      let offline = false;

      const source = listing("a", async () => {
        if (offline) throw new Error("Offline");

        return films("Film", 400);
      });

      const model = libraryModel({
        sources: () => [source],
        language: () => "en",
        now: () => 9,
        metadata: metadataOf({
          revision: () => revision,
          get: () => {
            if (arriving) revision++;

            return null;
          },
        }),
      });

      model.state.subscribe(() => model.made("movie"));
      const first = model.refresh();
      await vi.advanceTimersByTimeAsync(200);
      await first;
      arriving = true;
      revision++;
      offline = true;
      const second = model.refresh();
      await vi.advanceTimersByTimeAsync(200);
      await second;
      expect(model.state.get()).toMatchObject({ loading: false, failures: ["a"] });
      expect(model.made("movie").size("all")).toBe(400);
      model.dispose();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("makes New again at intervals, not for each title that leaves it", async () => {
    vi.useFakeTimers({ now: 1793700000000 });

    try {
      const week = 7 * 86_400_000;
      const lists = films("Film", 2000);

      // Added 10 ms apart, so each leaves New this week 10 ms after the one before.
      const movies = lists.movies.map((row, at) => ({
        ...row,
        addedAt: Date.now() - week + 1000 + Math.floor(at / 2) * 10,
      }));

      const source = listing("a", async () => ({ ...lists, movies }));
      const model = libraryModel({ sources: () => [source], language: () => "en" });
      let told = 0;
      const left = () => model.made("movie").size("new-week");
      model.state.subscribe(() => (told++, left()));
      const done = model.refresh();
      await vi.advanceTimersByTimeAsync(100);
      await done;
      expect(left()).toBe(2000);
      told = 0;
      await vi.advanceTimersByTimeAsync(1000);
      left();
      await vi.advanceTimersByTimeAsync(100);
      expect(told).toBe(1);
      expect(left()).toBeLessThan(2000);

      // A screen that is drawn every tenth of a second while they leave.
      for (let at = 0; at < 250; at++) {
        left();
        await vi.advanceTimersByTimeAsync(100);
      }

      expect(told).toBeLessThan(10);
      expect(left()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows no title that newer lists keep for adults, from the moment they are in", async () => {
    const lists = films("Film", 300);
    let adult = false;

    const source = listing("a", async () => ({
      ...lists,
      movies: lists.movies.map((row, at) => (at < 2 ? { ...row, adult } : row)),
    }));

    const model = libraryModel({ sources: () => [source], language: () => "en" });
    await model.refresh();
    const key = "movie:tmdb:Film-0";
    expect(model.title("movie", key)?.title).toBe("Film 0");
    adult = true;
    const told: (readonly [boolean, number])[] = [];

    model.state.subscribe(() =>
      told.push([model.title("movie", key) !== undefined, model.made("movie").size("all")]),
    );

    await model.refresh();
    // Loading over the last lists, then nothing until the newer ones are worked out.
    expect(told).toEqual([
      [true, 300],
      [false, 0],
      [false, 299],
    ]);
  });

  it("drops a login's titles once another replaces it, but not once it goes missing", async () => {
    const asked: number[] = [];
    let reader: object | undefined = { login: 1 };
    let lists = Promise.resolve(films("First", 200));

    const model = libraryModel({
      sources: () => {
        const source = listing("a", () => lists);

        return [reader ? { ...source, reader } : source];
      },
      language: () => "en",
      metadata: {
        ...metadataOf({ revision: () => 0, get: () => null }),
        want: (titles) => asked.push(titles.length),
      },
    });

    await model.refresh();
    await vi.waitFor(() => expect(asked).toEqual([200]));
    const title = model.made("movie").list("all")[0]!;
    reader = undefined;
    expect(model.made("movie").size("all")).toBe(200);

    let answer!: (lists: OnDemandCatalogue) => void;
    lists = new Promise((resolve) => (answer = resolve));
    reader = { login: 2 };
    expect(model.made("movie").size("all")).toBe(0);
    expect(model.title("movie", title.key)).toBeUndefined();
    const done = model.refresh();
    expect(asked).toEqual([200, 0]);
    answer(films("Second", 100));
    await done;
    expect(model.made("movie").list("all")[0]?.title).toContain("Second");
  });

  it("asks TMDB in a new language only with that language's dates", async () => {
    let language = "en";
    const asked: string[] = [];
    const lists = films("Film", 1);

    const source = listing("a", async () => ({
      ...lists,
      // The Dutch version counts for both viewers, the English one only for the English.
      movies: lists.movies.map((row, at) => ({ ...row, addedAt: at ? 100 : 200 })),
    }));

    const model = libraryModel({
      sources: () => [source],
      language: () => language,
      metadata: {
        ...metadataOf({ revision: () => 0, get: () => null }),
        want: (titles, spoken) =>
          asked.push(`${spoken} ${titles.map((title) => title.addedAt).join()}`),
      },
    });

    await model.refresh();
    await vi.waitFor(() => expect(asked).toEqual(["en 200"]));
    language = "nl";
    model.syncMetadata();
    await vi.waitFor(() => expect(asked).toEqual(["en 200", "nl 100"]));
  });

  it("tells nobody anything once it is replaced", async () => {
    let sources = [listing("a", async () => films("Film", 5))];
    const model = libraryModel({ sources: () => sources, language: () => "en" });
    await model.refresh();
    let told = 0;
    model.state.subscribe(() => told++);
    sources = [];
    model.made("movie");
    model.dispose();
    await turn();
    expect(told).toBe(0);
  });

  it("makes what shows of no lists once, however often screens read it", async () => {
    let reads = 0;
    let sources = ["gone", "stays"].map((id) => listing(id, async () => films(id, 5)));

    const model = libraryModel({
      sources: () => sources,
      language: () => "en",
      metadata: metadataOf({ revision: () => 0, get: () => null, services: () => reads++ }),
    });

    await model.refresh();
    sources = sources.slice(1);
    const before = reads;

    for (let at = 0; at < 20; at++) expect(model.made("movie").size("all")).toBe(0);
    expect(reads).toBe(before);
    await vi.waitFor(() => expect(model.made("movie").size("all")).toBe(5));
  });

  it("shows new lists although metadata keeps arriving while they are ranked", async () => {
    const clock = slowly();

    try {
      let revision = 0;
      const source = listing("a", async () => films("Film", 300));

      const model = libraryModel({
        sources: () => [source],
        language: () => "en",
        now: () => 9,
        metadata: {
          revision: () => revision,
          subscribe: () => () => {},
          about: async () => null,
          facts: {
            get: () => {
              revision++;

              return null;
            },
            name: () => null,
            services: () => [],
          },
        },
      });

      await model.refresh();
      expect(model.made("movie").size("all")).toBe(300);
    } finally {
      clock.mockRestore();
    }
  });

  it("asks TMDB for the listed titles without reading the lists again", async () => {
    let reads = 0;
    const asked: string[][] = [];
    const lists = films("Film", 300);

    // Indexing reads every row's name.
    const counted = {
      ...lists,
      movies: lists.movies.map(({ name, ...row }) => ({
        ...row,
        get name() {
          reads++;

          return name;
        },
      })),
    };

    let sources = [listing("a", async () => counted)];

    const model = libraryModel({
      sources: () => sources,
      language: () => "en",
      metadata: {
        revision: () => 0,
        subscribe: () => () => {},
        about: async () => null,
        want: (titles) => asked.push(titles.map((title) => title.tmdbId)),
      },
    });

    await model.refresh();
    const indexed = reads;
    expect(indexed).toBeGreaterThan(0);
    await vi.waitFor(() => expect(asked.at(-1)).toHaveLength(300));
    expect(new Set(asked.at(-1)).size).toBe(300);
    model.syncMetadata();
    expect(asked).toHaveLength(2);
    expect(reads).toBe(indexed);

    // Without its last provider nothing is asked for, before the refresh ends.
    sources = [];
    const done = model.refresh();
    expect(asked.at(-1)).toEqual([]);
    await done;
  });

  it("stops working once the library is replaced", async () => {
    const clock = slowly();

    try {
      let reads = 0;
      const source = listing("a", async () => films("Film", 1000));

      const model = libraryModel({
        sources: () => [source],
        language: () => "en",
        now: () => 9,
        metadata: {
          revision: () => 0,
          subscribe: () => () => {},
          about: async () => null,
          facts: {
            get: () => {
              if (++reads === 150) model.dispose();

              return null;
            },
            name: () => null,
            services: () => [],
          },
        },
      });

      await model.refresh();
      expect(reads).toBeLessThan(300);
      expect(model.made("movie").size("all")).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("makes collections again without metadata that has expired", async () => {
    let now = 9;
    const expires = 1000;
    const source = listing("a", async () => films("Film", 5));

    const model = libraryModel({
      sources: () => [source],
      language: () => "en",
      now: () => now,
      metadata: {
        revision: () => 0,
        subscribe: () => () => {},
        about: async () => null,
        facts: {
          get: () =>
            now < expires
              ? {
                  genres: [18],
                  language: "en",
                  popularity: 1,
                  rating: 8,
                  votes: 200,
                  collection: null,
                  backdrop: null,
                }
              : null,
          name: () => null,
          services: () => [],
          expiresAt: () => (now < expires ? expires : Infinity),
        },
      },
    });

    await model.refresh();
    expect(model.tabs("movie")).toContain("genres");
    now = expires;
    await vi.waitFor(() => expect(model.tabs("movie")).not.toContain("genres"));
    expect(model.made("movie").size("all")).toBe(5);
  });

  it("drops a removed source's titles at once and brings back the others'", async () => {
    let active = [
      listing("gone", async () => films("Gone", 200)),
      listing("stays", async () => films("Stays", 200)),
    ];

    const model = libraryModel({ sources: () => active, language: () => "en" });
    await model.refresh();
    expect(model.made("movie").size("all")).toBe(400);
    const title = model.made("movie").list("all")[0]!;
    active = active.slice(1);
    expect(model.made("movie").size("all")).toBe(0);
    expect(model.title("movie", title.key)).toBeUndefined();
    expect(model.search("movie", "Gone").total).toBe(0);
    await vi.waitFor(() => expect(model.made("movie").size("all")).toBe(200));
    expect(model.search("movie", "Stays").total).toBe(200);
  });

  it("shows one provider's titles to a reader while another still loads", async () => {
    let answer!: (lists: OnDemandCatalogue) => void;
    const slow = new Promise<OnDemandCatalogue>((resolve) => (answer = resolve));

    const active = [listing("quick", async () => films("Quick", 200)), listing("slow", () => slow)];

    const model = libraryModel({ sources: () => active, language: () => "en" });
    const done = model.refresh();
    await vi.waitFor(() => expect(model.made("movie").size("all")).toBe(200));
    expect(model.state.get().loading).toBe(true);
    answer(films("Slow", 100));
    await done;
    expect(model.made("movie").size("all")).toBe(300);
    expect(model.state.get().loading).toBe(false);
  });
});

describe("Android library public behavior", () => {
  it("pages searches, preserves stale lists on failure, retries, and removes revoked sources", async () => {
    const f = fixture();
    await f.model.refresh();
    expect(f.model.tabs("movie")).toEqual(expect.arrayContaining(["for-you", "new", "4k", "all"]));
    expect(f.model.tabs("movie")).not.toContain("genres");
    expect(
      browseCollection(f.model.made("movie"), "all", { sort: "title", filters: {} }).sort,
    ).toBe("title");
    expect(f.model.search("movie", "Movie", 1).total).toBe(43);
    expect(f.model.search("movie", "Movie", 1).titles).toHaveLength(20);
    expect(f.model.search("movie", "Movie", 2).titles).toHaveLength(40);
    expect(f.model.search("movie", "Movie", 3).titles).toHaveLength(43);
    f.fail(true);
    await f.model.refresh();
    expect(f.model.state.get().failures).toEqual(["Test provider"]);
    expect(f.model.made("movie").size("all")).toBe(43);
    f.fail(false);
    await f.model.refresh();
    expect(f.model.state.get().failures).toEqual([]);
    f.remove();
    await f.model.refresh();
    expect(f.model.made("movie").size("all")).toBe(0);
  });

  it("shows metadata genres and services only when those collections contain listed titles", async () => {
    const f = fixture({
      revision: () => 0,
      subscribe: () => () => {},
      about: async () => about,
      facts: {
        get: () => ({
          genres: [18],
          language: "en",
          popularity: 20,
          rating: 8,
          votes: 200,
          collection: null,
          backdrop: null,
        }),
        name: () => null,
        services: () => [{ id: 1, name: "Test service", priority: 1, ids: new Set(["10"]) }],
      },
    });

    await f.model.refresh();
    expect(f.model.tabs("movie")).toEqual(expect.arrayContaining(["genres", "services"]));
    expect(f.model.made("movie").list("genre:Drama")).toHaveLength(43);
    expect(f.model.made("movie").list("service:1")).toHaveLength(1);
  });

  it("requires one eligible file for combined hints and never invents known tracks", () => {
    const { made, title } = versions();
    expect(
      browseCollection(made, "all", { filters: { quality: "4k", language: "en" } }).titles,
    ).toHaveLength(0);
    const matching = browseCollection(made, "all", { filters: { quality: "4k", language: "nl" } });
    expect(matching.titles[0]?.id).toBe("nl");
    expect(matching.total).toBe(1);
    expect(matching.qualities).toEqual([
      { value: "4k", count: 1 },
      { value: "hd", count: 0 },
    ]);
    expect(matching.languages).toEqual([
      { value: "en", count: 0 },
      { value: "nl", count: 1 },
    ]);
    const only4K = browseCollection(made, "4k", { filters: { language: "en" } });
    expect(only4K.titles).toHaveLength(0);
    expect(only4K.qualities).toEqual([{ value: "4k", count: 0 }]);
    expect(only4K.languages).toEqual([{ value: "nl", count: 1 }]);

    const files = new Map([
      [
        ownedKey(title.versions[0]!),
        [{ tags: ["HD", "EN"], tracks: { audio: ["en"], subtitles: [] } }],
      ],
    ]);

    const known = browseCollection(made, "all", { filters: {} }, files);
    expect(known.verified).toEqual([{ value: { kind: "audio", language: "en" }, count: 1 }]);
    expect(
      browseCollection(
        made,
        "all",
        { filters: { quality: "4k", verified: { kind: "audio", language: "en" } } },
        files,
      ).titles,
    ).toHaveLength(0);
    expect(browseCollection(made, "all", { filters: {} }).titles).toHaveLength(1);
  });

  it("uses manual, requested, remembered and automatic choices in iOS order, with honest save failures", () => {
    const { title } = versions();
    const en = ownedKey(title.versions.find((v) => v.id === "en")!);
    const nl = ownedKey(title.versions.find((v) => v.id === "nl")!);
    expect(chosenVersion(title, { manual: en, requested: nl, remembered: nl }).id).toBe("en");
    expect(chosenVersion(title, { requested: nl, remembered: en }).id).toBe("nl");
    expect(chosenVersion(title, { remembered: nl }).id).toBe("nl");
    expect(chosenVersion(title, { manual: null, requested: nl }).id).toBe(title.id);
    expect(chosenVersion(title, { manual: "removed", remembered: nl }).id).toBe("nl");
    let refused = false;
    let saved: Json = {};

    const storage = {
      readJson: fakeVersionReader(() => saved),
      writeJson: (_: string, value: Json) => {
        if (refused) throw new Error("Read only");
        saved = value;
      },
    };

    const memory = versionMemory(storage);
    expect(memory.set(title.key, nl)).toEqual({ kind: "written" });
    expect(versionMemory(storage).get(title.key)).toBe(nl);
    refused = true;
    expect(memory.set(title.key, en)).toEqual({ kind: "refused", error: "save-failed" });
    expect(memory.get(title.key)).toBe(nl);
  });

  it("keeps provider and saved TMDB facts on failure and orders Specials last", async () => {
    let failed = false;

    const f = fixture({
      revision: () => 0,
      subscribe: () => () => {},
      about: async () => {
        if (failed) throw new Error("Offline");

        return about;
      },
    });

    await f.model.refresh();
    const title = f.model.made("series").list("all")[0]!;
    const first = await f.model.details(title);
    expect(first.value?.plot).toBe("Saved TMDB story");
    expect(first.value?.kind === "series" && first.value.seasons.map((s) => s.number)).toEqual([
      1, 2, 0,
    ]);
    failed = true;
    f.failDetails(true);
    const stale = await f.model.details(title);
    expect(stale).toMatchObject({
      metadataFailed: true,
      providerFailed: true,
      value: { plot: "Saved TMDB story" },
    });
    failed = false;
    f.failDetails(false);
    expect(await f.model.details(title)).toMatchObject({
      metadataFailed: false,
      providerFailed: false,
    });
    const without = fixture();
    await without.model.refresh();
    expect(await without.model.details(without.model.made("movie").list("all")[0]!)).toMatchObject({
      metadataFailed: false,
      value: { plot: "Provider story" },
    });
  });
});

it("protects ambiguous or invalid preference reads", () => {
  for (const raw of [null, [], "broken"]) {
    let writes = 0;

    const memory = versionMemory({
      readJson: fakeVersionReader(() => raw),
      writeJson: () => {
        writes++;
      },
    });

    expect(memory.state.get().kind).toBe("failed");
    expect(memory.set("title", "version")).toEqual({ kind: "refused", error: "unreadable" });
    expect(writes).toBe(0);
  }
});

it("shows TMDB facts even when the first provider details read fails", async () => {
  const f = fixture({ revision: () => 0, subscribe: () => () => {}, about: async () => about });
  await f.model.refresh();
  f.failDetails(true);
  const title = f.model.made("series").list("all")[0]!;
  expect(await f.model.details(title)).toMatchObject({
    providerFailed: true,
    value: { plot: "Saved TMDB story", seasons: [] },
  });
});

it("reuses collection metadata across searches until its revision or language changes", async () => {
  let reads = 0;
  let revision = 0;
  let language = "en";
  const { source } = fixture();
  const { libraryModel } = await import("../src/library/model.ts");

  const model = libraryModel({
    language: () => language,
    sources: () => [source],
    metadata: {
      subscribe: () => () => {},
      about: async () => about,
      revision: () => revision,
      facts: {
        get: () => {
          reads++;

          return null;
        },
        name: () => null,
        services: () => [],
      },
    },
  });

  await model.refresh();
  model.made("movie").list("all");
  const first = reads;
  expect(first).toBeGreaterThan(0);

  for (const query of ["M", "Mo", "Mov"]) {
    model.search("movie", query);
    model.made("movie").list("all");
  }

  expect(reads).toBe(first);
  revision++;
  await vi.waitFor(() => {
    model.made("movie").list("all");
    expect(reads).toBe(first * 2);
  });
  language = "nl";
  await vi.waitFor(() => {
    model.made("movie").list("all");
    expect(reads).toBe(first * 3);
  });
});

it("ignores unknown preference values without blocking valid choices or erasing them", () => {
  let saved: Json | undefined;

  const memory = versionMemory({
    readJson: fakeVersionReader(() => ({ valid: "version", future: 42 })),
    writeJson: (_, value) => {
      saved = value;
    },
  });

  expect(memory.get("valid")).toBe("version");
  expect(memory.get("future")).toBeUndefined();
  expect(memory.set("next", "choice")).toEqual({ kind: "written" });
  expect(saved).toEqual({ valid: "version", future: 42, next: "choice" });
});

it("persists and restores the first version choice on a fresh install", () => {
  let saved: Json | undefined;

  const storage = {
    readJson: fakeVersionReader(() => saved),
    writeJson: (_name: string, value: Json) => {
      saved = value;
    },
  };

  const memory = versionMemory(storage);
  expect(memory.state.get().kind).toBe("ready");
  expect(memory.get("title")).toBeUndefined();
  expect(memory.set("title", "version")).toEqual({ kind: "written" });
  expect(saved).toEqual({ title: "version" });
  expect(versionMemory(storage).get("title")).toBe("version");
});

it("expires rolling New collections as the clock advances", async () => {
  const { source } = fixture();
  let now = 1793700100000;
  const { libraryModel } = await import("../src/library/model.ts");
  const model = libraryModel({ sources: () => [source], language: () => "en", now: () => now });
  await model.refresh();
  expect(model.made("movie").list("new-week")).toHaveLength(43);
  now += 8 * 86400000;
  await vi.waitFor(() => expect(model.made("movie").list("new-week")).toHaveLength(0));
  expect(model.made("movie").list("new-month")).toHaveLength(43);
  now += 31 * 86400000;
  await vi.waitFor(() => expect(model.made("movie").list("new-month")).toHaveLength(0), {
    timeout: 5000,
  });
});

it("lets two open details calls finish with their provider and TMDB facts", async () => {
  let release!: () => void;

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const { source } = fixture();
  const { libraryModel } = await import("../src/library/model.ts");
  let reads = 0;

  const model = libraryModel({
    sources: () => [
      {
        ...source,
        details: async (...args) => {
          if (++reads > 1) throw new Error("Read superseded");
          await held;

          return source.details(...args);
        },
      },
    ],
    language: () => "en",
    metadata: { revision: () => 0, subscribe: () => () => {}, about: async () => about },
  });

  await model.refresh();
  const title = model.made("series").list("all")[0]!;
  const first = model.details(title);
  const second = model.details(title);
  release();

  for (const answer of await Promise.all([first, second])) {
    expect(answer.providerFailed).toBe(false);
    expect(answer.value?.plot).toBe("Saved TMDB story");
    expect(answer.value?.kind === "series" && answer.value.seasons.length).toBe(3);
  }
});

it("keeps loaded episodes after a failed provider retry", async () => {
  const f = fixture();
  await f.model.refresh();
  const title = f.model.made("series").list("all")[0]!;
  const first = await f.model.details(title);
  f.failDetails(true);
  const retry = await f.model.details(title);
  expect(retry.providerFailed).toBe(true);
  expect(retry.value).toEqual(first.value);
});

it.each(["throws", "invalid"])(
  "can save after a preferences read %s and then recovers",
  (failure) => {
    let state: { kind: "throws" } | { kind: "missing" } | { kind: "json"; value: Json } =
      failure === "invalid" ? { kind: "json", value: [] } : { kind: "throws" };

    let writes = 0;

    const memory = versionMemory({
      readJson: fakeVersionReader(() => {
        if (state.kind === "throws") throw new Error("Unavailable");

        if (state.kind === "missing") return undefined;

        return state.value;
      }),
      writeJson: (_, next) => {
        writes++;
        state = { kind: "json", value: next };
      },
    });

    expect(memory.state.get().kind).toBe("failed");
    expect(memory.set("title", "first")).toEqual({ kind: "refused", error: "unreadable" });
    expect(writes).toBe(0);
    state = { kind: "json", value: { future: { kept: true } } };
    expect(memory.set("title", "second")).toEqual({ kind: "written" });
    expect(state).toEqual({ kind: "json", value: { future: { kept: true }, title: "second" } });
    expect(memory.state.get().kind).toBe("ready");
    // A subsequent read failure keeps already-known picks in memory while reporting failure.
    state = { kind: "throws" };
    expect(memory.read()).toEqual({ kind: "unreadable", error: "unreadable" });
    expect(memory.state.get().kind).toBe("failed");
    expect(memory.get("title")).toBe("second");
    state = { kind: "missing" };
    expect(memory.set("title", null)).toEqual({ kind: "written" });
    expect(state).toEqual({ kind: "json", value: {} });
  },
);

it("hands the selected episode's exact identity to playback after opening series details", async () => {
  const f = fixture();
  await f.model.refresh();
  const title = f.model.made("series").list("all")[0]!;
  expect(f.model.playbackEpisode("source", "second", "mp4")).toBeNull();
  await f.model.details(title);
  expect(f.model.playbackEpisode("source", "second", "mp4")).toMatchObject({
    title: { title: title.title },
    episode: { season: 2, number: 1 },
  });
  expect(f.model.playbackEpisode("source", "second", "mkv")).toBeNull();
  f.remove();
  expect(f.model.playbackEpisode("source", "second", "mp4")).toBeNull();
});
