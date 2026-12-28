import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import type { CollectionId, Title, TitleKind } from "@mrstreamer/contracts/ondemand";
import { ownedKey } from "@mrstreamer/contracts/subscription";
import { TMDB_EXPIRE_MS, TMDB_REFRESH_MS } from "@mrstreamer/core/metadata/policy";
import { tmdb, TmdbError, type TitleMetadata, type TmdbKind } from "@mrstreamer/core/metadata/tmdb";
import { indexCatalogue, kindOf, type IndexedCatalogue } from "@mrstreamer/core/ondemand/catalogue";
import { finish } from "@mrstreamer/core/steps";
import {
  collectionRows,
  collections,
  type Collections,
  type ServiceTitles,
} from "@mrstreamer/core/ondemand/collections";
import type { OnDemandCatalogue, Provider } from "@mrstreamer/core/provider";
import { xtreamProvider } from "@mrstreamer/core/xtream";
import { Window, type Element } from "happy-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adultIn } from "@mrstreamer/core/adult";
import { browseFixture } from "./title-browse-fixture.ts";

// The titles owner publishes lists only once both kinds' collections are ready. It keeps the
// last usable collections through metadata work, drops replaced/removed sources, and rebuilds
// expired collections when a screen reads them. Native I/O and views stand in at its edges;
// the real indexing and collection tasks run between the tests' observations.

const edges = vi.hoisted(() => ({
  opened: [] as Array<{ title: Title; asked: boolean }>,
  presses: new Map<string, () => void>(),
  retries: 0,
  nativeGrid: false,
  members: [] as Array<{
    entry: { id: string };
    needsSecret: boolean;
    titles:
      | { kind: "ready"; value: OnDemandCatalogue; took: number }
      | { kind: "loading"; last: OnDemandCatalogue | null }
      | { kind: "failed"; error: unknown; last: OnDemandCatalogue | null; since: number };
  }>,
  roster: new Set<() => void>(),
  /** Each subscription's login, as sources.ts keeps it while it is signed in. */
  sources: new Map<string, { provider: Pick<Provider, "titleFile"> }>(),
  /** What the metadata store answers: TMDB's metadata of each title, by kind and TMDB id. */
  known: null as ((kind: string, id: string) => TitleMetadata) | null,
  services: [] as ServiceTitles[],
  /** When the metadata store says each title's metadata, or the services without an id, expires. */
  expiry: null as ((kind: string, id?: string) => number) | null,
  /** TMDB's name of a title in a language, as the metadata store has it at a time. */
  named: null as ((id: string, language: string, at: number) => string | null) | null,
  /** TMDB's names of a title in every language, as the metadata store has them at a time. */
  aliases: null as ((id: string, at: number) => string[]) | null,
  /** Core's own metadata store, answering for names in place of what is said here. */
  store: null as ReturnType<typeof import("@mrstreamer/core/metadata/store").metadataStore> | null,
  /** How often what the metadata store knows changed, told or not. */
  revision: 0,
  /** The owner's notices of what the metadata store learned. */
  notify: null as ((change: { content: boolean }) => void) | null,
  /** What viewing says was watched lately, and who listens. */
  viewing: null as unknown,
  watching: new Set<() => void>(),
}));

vi.mock("expo-file-system", () => import("./native-files.ts"));

const { native } = await import("./native-files.ts");

vi.mock("../src/account.ts", async () => {
  const { useSyncExternalStore } = await import("react");

  const subscribe = (listener: () => void) => {
    edges.roster.add(listener);

    return () => {
      edges.roster.delete(listener);
    };
  };

  return {
    members: () => edges.members,
    onRoster: (listener: () => void) => {
      edges.roster.add(listener);

      return () => edges.roster.delete(listener);
    },
    shownOf: (titles: { kind: string; value?: unknown; last?: unknown }) =>
      titles.kind === "ready" ? titles.value : (titles.last ?? null),
    retryTitles: () => {
      edges.retries++;
    },
    reloadTitles: () => undefined,
    useRoster: () => ({
      kind: "ready",
      members: useSyncExternalStore(subscribe, () => edges.members),
    }),
    // No launch is reading saved lists here, and no login stops keeping them.
    readingSaved: () => false,
    onReadingSaved: () => () => undefined,
    onSavable: () => () => undefined,
    savable: (id: string, source: { provider: Pick<Provider, "titleFile"> }) =>
      edges.sources.get(id) === source,
  };
});

vi.mock("../src/sources.ts", () => ({
  currentSource: (id: string) => edges.sources.get(id),
  sourceOf: (id: string) => {
    const found = edges.sources.get(id);

    if (!found) throw new Error(`${id} isn't signed in`);

    return found;
  },
}));

vi.mock("../src/viewing.ts", async () => {
  const { useSyncExternalStore } = await import("react");

  const subscribe = (listener: () => void) => {
    edges.watching.add(listener);

    return () => edges.watching.delete(listener);
  };

  return {
    serveViewing: () => undefined,
    useViewing: () => useSyncExternalStore(subscribe, () => edges.viewing),
  };
});

vi.mock("../src/secrets.ts", () => ({
  keychainSecrets: { read: async () => null, write: async () => undefined },
}));

vi.mock("expo-router", () => ({ router: { push: () => undefined } }));

vi.mock("../src/errors.ts", () => ({ describeError: () => "failed" }));

vi.mock("../src/tab-bar.ts", () => ({ useFixedTabBar: () => undefined }));

vi.mock("../src/resume.ts", () => ({
  detailsHref: () => "/",
  openDetails: (title: Title, asked = false) => edges.opened.push({ title, asked }),
  resume: () => undefined,
  useContinueWatching: () => [],
}));

vi.mock("react-native-safe-area-context", async () => {
  const { createElement } = await import("react");

  return {
    SafeAreaView: ({ children }: { children?: React.ReactNode }) =>
      createElement("div", null, children),
  };
});

vi.mock("react-native", async () => {
  const { createElement, Fragment, memo } = await import("react");
  const { reactNative } = await import("./react-native.ts");

  return {
    ...reactNative,
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    FlatList: memo(
      ({
        data,
        renderItem,
        ListHeaderComponent,
        ListEmptyComponent,
      }: {
        data: readonly Title[];
        renderItem: (info: { item: Title }) => React.ReactNode;
        ListHeaderComponent?: React.ReactNode;
        ListEmptyComponent?: React.ReactNode;
      }) =>
        createElement(
          "div",
          null,
          ListHeaderComponent,
          data.length
            ? data.map((item) => createElement(Fragment, { key: item.key }, renderItem({ item })))
            : ListEmptyComponent,
        ),
    ),
    Pressable: (props: Parameters<typeof reactNative.Pressable>[0]) => {
      const { onPress, accessibilityLabel, testID } = props;

      if (onPress && accessibilityLabel) edges.presses.set(accessibilityLabel, onPress);

      if (onPress && testID) edges.presses.set(`native:${testID}`, onPress);

      return reactNative.Pressable(props);
    },
  };
});

vi.mock("../src/ui.tsx", async () => {
  const { createElement } = await import("react");

  return {
    colors: {},
    Message: ({
      text,
      action,
    }: {
      text: string;
      action?: { label: string; onPress: () => void };
    }) =>
      createElement(
        "p",
        null,
        text,
        action ? createElement("button", { onClick: action.onPress }, action.label) : null,
      ),
  };
});

vi.mock("../src/artwork-cache.ts", () => ({ useArtwork: () => ({ kind: "none" }) }));

vi.mock("../src/titles-ui.tsx", async (importOriginal) => {
  const { createElement } = await import("react");
  const actual = await importOriginal<typeof import("../src/titles-ui.tsx")>();

  /** A row or a grid as the ids of its titles. */
  const shown = (name: string, titles: readonly Title[]) =>
    createElement("section", { "data-shown": name }, titles.map(ownedKey).join(","));

  return {
    Artwork: () => null,
    CollectionTileView: () => null,
    TextTabs: ({
      tabs,
      onChange,
    }: {
      tabs: readonly { value: string; label: string }[];
      onChange: (value: string) => void;
    }) =>
      createElement(
        "nav",
        null,
        tabs.map(({ value, label }) =>
          createElement("button", { key: value, onClick: () => onChange(value) }, label),
        ),
      ),
    PlaceholderShelf: () => null,
    PlaceholderGrid: ({ header }: { header?: React.ReactNode }) =>
      createElement("div", null, header, "Loading collection"),
    Shelf: ({ name, titles }: { name: string; titles: readonly Title[] }) => shown(name, titles),
    PosterGrid: ({
      titles,
      header,
      empty,
      onPress,
    }: {
      titles: readonly Title[];
      header?: React.ReactNode;
      empty?: React.ReactNode;
      onPress: (title: Title) => void;
    }) => {
      if (edges.nativeGrid)
        return createElement(actual.PosterGrid, { titles, header, empty, onPress });

      for (const title of titles) edges.presses.set(`tile:${title.id}`, () => onPress(title));

      return createElement(
        "div",
        null,
        header,
        shown("grid", titles),
        titles.length ? null : empty,
        titles.map((title) =>
          createElement("button", { key: title.key, onClick: () => onPress(title) }, title.title),
        ),
      );
    },
  };
});

vi.mock("../src/watchlist.ts", () => ({
  alignWatchlist: () => undefined,
  serveWatchlist: () => undefined,
}));

vi.mock("../src/header.tsx", () => ({ tabHref: () => "/" }));

vi.mock("../src/loading.tsx", async () => {
  const { createElement, Fragment } = await import("react");

  const pass = ({ children }: { children?: React.ReactNode }) =>
    createElement(Fragment, null, children);

  return {
    Docked: ({
      children,
      status,
    }: {
      children?: React.ReactNode;
      status?: { text: string } | null;
    }) =>
      createElement(
        Fragment,
        null,
        children,
        status ? createElement("span", { role: "status" }, status.text) : null,
      ),
    Placeholders: pass,
    Placeholder: () => null,
    libraryStatus: () => null,
    loadingStatus: (what: string) => ({ text: `Loading ${what}.` }),
    useDockInset: () => 0,
  };
});

vi.mock("@mrstreamer/core/metadata/store", () => ({
  metadataStore: (deps: { onChange: (change: { content: boolean }) => void }) => {
    edges.notify = deps.onChange;

    return {
      get: (kind: string, id: string) => edges.known?.(kind, id) ?? null,
      name: (kind: TmdbKind, id: string, language: string, at = Date.now()) => {
        if (edges.store) return edges.store.name(kind, id, language, at);
        const name = edges.named?.(id, language, at);

        return name ? { name, original: null } : null;
      },
      revision: () => edges.store?.revision() ?? edges.revision,
      close: async () => undefined,
      flush: async () => undefined,
      services: () => edges.services,
      expiresAt: (kind: string, id?: string) => edges.expiry?.(kind, id) ?? Infinity,
      searchAliases: (kind: TmdbKind, id: string, at = Date.now()) =>
        edges.store?.searchAliases(kind, id, at) ?? edges.aliases?.(id, at) ?? [],
      want: () => undefined,
      status: () => null,
    };
  },
}));

/** The panel is typed by Node's own lib, which the app's tsconfig leaves out: imported by name. */
const FAKE_PROVIDER = "../../desktop/test/fake-provider.ts";

interface FakeProvider {
  readonly url: string;
  readonly titles: import("../../desktop/test/fake-provider.ts").FakeTitles;
  serveTitles(
    select: (
      all: import("../../desktop/test/fake-provider.ts").FakeTitles,
    ) => import("../../desktop/test/fake-provider.ts").FakeTitles,
  ): void;
  close(): Promise<void>;
}

const { startFakeProvider, measurementTitles } = (await import(FAKE_PROVIDER)) as {
  startFakeProvider(options: {
    readonly username: string;
    readonly password: string;
    readonly titles: number;
  }): Promise<FakeProvider>;
  measurementTitles(
    all: import("../../desktop/test/fake-provider.ts").FakeTitles,
    anchor: number,
  ): { readonly titles: import("../../desktop/test/fake-provider.ts").FakeTitles };
};

/**
 * TMDB's metadata as the fake TMDB would give it: genres, popularity and a rating that follow
 * from the id, every third made in Dutch; `round` shifts popularity, as later answers change it.
 */
function tmdbOf(round: number) {
  return (_kind: string, id: string): TitleMetadata => {
    const n = Number(id);

    return {
      genres: [[28, 35], [35], [18, 80], [99]][n % 4] ?? [],
      language: n % 3 === 0 ? "nl" : "en",
      popularity: ((n * 7 + round * 13) % 100) + 1,
      rating: 5 + (n % 5),
      votes: n % 2 === 0 ? 200 : 10,
      collection: null,
      backdrop: null,
    };
  };
}

/** What screens read of collections: every list, its name and size, rows, genres and services. */
function shown(made: Collections, like: Title | undefined) {
  const liked = like ? (`like:${ownedKey(like)}` as const) : null;

  const ids: CollectionId[] = [
    "all",
    "4k",
    "adult",
    "new-week",
    "new-month",
    "recent",
    "popular",
    "top-rated",
    ...made.genres().map((genre) => `genre:${genre.name}` as const),
    ...made.services().map((service) => `service:${service.id}` as const),
    ...(liked ? [liked] : []),
  ];

  return {
    lists: ids.map((id) => ({
      id,
      name: made.name(id),
      size: made.size(id),
      titles: made.list(id).map((title) => `${ownedKey(title)} ${title.title}`),
    })),
    byTitle: made.list("all", "title").map(ownedKey),
    forYou: collectionRows(made, "for-you", like ?? null),
    fresh: collectionRows(made, "new", null),
    genres: made.genres(),
    services: made.services(),
  };
}

let provider: FakeProvider;
let catalogue: OnDemandCatalogue;

beforeAll(async () => {
  provider = await startFakeProvider({ username: "fixture", password: "pass", titles: 6000 });
  // Added in the last days, so New this week and this month hold titles by the clock now.
  const { titles } = measurementTitles(provider.titles, Math.floor(Date.now() / 1000) - 3600);
  provider.serveTitles(() => titles);
  catalogue = await xtreamProvider(
    { server: provider.url, username: "fixture", password: "pass" },
    { userAgent: "fixture" },
  ).onDemandCatalogue();
});

afterAll(() => provider.close());

/** A login whose provider is never asked for a file. */
const fileless = () => ({
  provider: {
    titleFile: async () => {
      throw new Error("No file expected");
    },
  },
});

describe("the collections Movies, Series, Home and details show", () => {
  type Owner = typeof import("../src/titles.ts");

  type KeptSearches = import("../src/titles.ts").KeptSearches;

  let titles: Owner;

  /** The app's owner as a launch starts it, with no subscriptions yet. */
  /** How far the clock is moved from the real one. */
  let shift = 0;
  beforeEach(async () => {
    vi.resetModules();
    rmSync(join(native.root, "documents"), { force: true, recursive: true });
    mkdirSync(join(native.root, "documents"));
    native.sync = null;
    edges.members = [];
    edges.opened = [];
    edges.presses.clear();
    edges.retries = 0;
    edges.nativeGrid = false;
    edges.roster.clear();
    edges.sources.clear();
    edges.known = null;
    edges.named = null;
    edges.aliases = null;
    edges.store = null;
    edges.revision = 0;
    edges.services = [];
    edges.expiry = null;
    edges.viewing = null;
    edges.watching.clear();
    shift = 0;
    const real = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => real() + shift);
    titles = await import("../src/titles.ts");
  });
  afterEach(() => vi.restoreAllMocks());

  it("keeps the prior complete view through sliced A-B-A language rebuilds while superseded lists come and go", async () => {
    const prefs = await import("../src/media-preferences.ts");
    prefs.updateMediaPreferences("titleLanguage", "en");
    subscribe("a", "b");
    await until(() => titles.titlesWorkedOut(), "initial English index");
    const before = indexed();
    const oldMovie = titles.collectionsOf("movie");
    const oldSeries = titles.collectionsOf("series");
    expect(before).not.toBeNull();
    const obsolete: Array<IndexedCatalogue | null> = [];
    const stop = titles.onTitleLists(() => obsolete.push(indexed()));
    subscribe("a", "b", "retired");
    prefs.updateMediaPreferences("titleLanguage", "nl");
    expect(indexed()).toBe(before);
    expect(titles.collectionsOf("movie")).toBe(oldMovie);
    expect(titles.collectionsOf("series")).toBe(oldSeries);
    // Let obsolete work actually start in its first bounded task before replacing it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    list([
      ["a", again()],
      ["b", catalogue],
    ]);
    prefs.updateMediaPreferences("titleLanguage", "en");

    const { views, bare } = await watch(
      () => indexed() !== before && titles.titlesWorkedOut(),
      "replacement English index",
    );

    stop();
    expect(
      obsolete.every(
        (index) =>
          !index ||
          (["movie", "series"] as const).every(
            (kind) => !holds(kindOf(index, kind).titles, "retired"),
          ),
      ),
    ).toBe(true);
    expect(bare).toBe(0);
    expect(views.length).toBeGreaterThan(0);

    const permitted = {
      ...catalogue,
      movies: catalogue.movies.filter((row) => !adultIn(catalogue.movieCategories)(row)),
      series: catalogue.series.filter((row) => !adultIn(catalogue.seriesCategories)(row)),
    };

    const expected = indexCatalogue(
      [
        { subscriptionId: "a", catalogue: permitted },
        { subscriptionId: "b", catalogue: permitted },
      ],
      "en",
    );

    for (const view of views) {
      expect(view.index).not.toBeNull();

      if (!view.index) throw new Error("Incomplete view");

      for (const kind of ["movie", "series"] as const) {
        expect(kindOf(view.index, kind).titles).toEqual(kindOf(expected, kind).titles);
        expect(holds(kindOf(view.index, kind).titles, "retired")).toBe(false);
        expect(madeOf(view[kind], kind, view.index)).toBe(true);
      }
    }
  });

  describe("a search going on from the one before it", () => {
    /** A title TMDB alone calls Zanzibar, first of the lists so a search passes it at once. */
    let hidden: { readonly id: string; readonly tmdbId: string };
    let index: IndexedCatalogue;
    /** The titles whose names a search read. */
    let looked: Set<string>;
    let kept: KeptSearches;

    beforeEach(async () => {
      subscribe("a");
      await until(() => titles.titlesWorkedOut(), "the lists");
      index = indexed()!;
      const first = kindOf(index, "movie").titles.find((title) => title.tmdbId && !title.adult)!;
      hidden = { id: first.id, tmdbId: first.tmdbId! };
      looked = new Set();
      kept = new Map();
    });

    /** Whether TMDB says Zanzibar now, and in which language. */
    const name = (says: (language: string, at: number) => boolean) => {
      edges.named = (id, language, at) => {
        looked.add(id);

        return id === hidden.tmdbId && says(language, at) ? "Zanzibar" : null;
      };
    };

    const search = (query: string) => {
      looked.clear();
      const page = finish(titles.searchTitlesSteps(index, "movie", query, 20, kept));

      return page.titles.map((title) => title.id);
    };

    it("looks only through the last one's matches while the names stand", () => {
      name(() => true);
      expect(search("zanz")).toEqual([hidden.id]);
      expect(looked.size).toBeGreaterThan(1000);
      expect(search("zanzi")).toEqual([hidden.id]);
      expect([...looked]).toEqual([hidden.tmdbId]);
    });

    it("searches every title once a name came that the screen isn't told of yet", () => {
      let known = false;
      name(() => known);
      expect(search("zanz")).toEqual([]);
      known = true;
      edges.revision++;
      expect(search("zanzi")).toEqual([hidden.id]);
    });

    it("keeps nothing of a search a name came during, which had passed its title", () => {
      let known = false;
      name(() => known);
      const steps = titles.searchTitlesSteps(index, "movie", "zanz", 20, kept);

      while (!looked.has(hidden.tmdbId)) steps.next();
      known = true;
      edges.revision++;
      expect(finish(steps).titles).toEqual([]);
      expect(search("zanzi")).toEqual([hidden.id]);
    });

    it("keeps nothing of a search stopped partway", () => {
      name(() => true);
      search("za");
      const before = kept.get("movie");
      const stopped = titles.searchTitlesSteps(index, "movie", "else", 20, kept);

      for (let slice = 0; slice < 5; slice++) expect(stopped.next().done).toBe(false);
      expect(kept.get("movie")).toBe(before);
      expect(search("zanz")).toEqual([hidden.id]);
    });

    it("keeps nothing of a search stopped while it names what it found", () => {
      let read = 0;

      edges.named = () => {
        read++;

        return "Zanzibar";
      };

      search("zanz");
      const before = kept.get("movie");
      const every = before!.matches.at.length;
      read = 0;
      const stopped = titles.searchTitlesSteps(index, "movie", "zanzi", 200, kept);

      // Each match is read once to search it, and those that show once more to name them.
      while (read <= every) expect(stopped.next().done).toBe(false);
      expect(kept.get("movie")).toBe(before);
      expect(finish(stopped).titles).toHaveLength(200);
      expect(kept.get("movie")?.matches.query).toBe("zanzi");
    });

    it("searches every title in another language, before its lists are ready", async () => {
      const prefs = await import("../src/media-preferences.ts");
      prefs.updateMediaPreferences("titleLanguage", "en");
      name((language) => language === "nl");
      expect(search("zanz")).toEqual([]);
      prefs.updateMediaPreferences("titleLanguage", "nl");
      expect(search("zanzi")).toEqual([hidden.id]);
    });

    it("searches every title once the clock is set back to before a name grew too old", () => {
      const expires = Date.now() + 60_000;
      name(() => Date.now() < expires);
      shift = 120_000;
      expect(search("zanz")).toEqual([]);
      shift = 0;
      expect(search("zanzi")).toEqual([hidden.id]);
    });

    it.each(["name", "names in other languages"])(
      "finds a title whose %s grew too old during a search, before the clock was set back",
      (which) => {
        // Far enough in that the search pauses both before and after it.
        const listed = kindOf(index, "movie").titles.filter(
          ({ tmdbId, adult }) => tmdbId && !adult,
        );

        const middle = listed[listed.length >> 1]!;
        const expires = Date.now() + 60_000;

        const says = (id: string, at: number) => {
          looked.add(id);

          return id === middle.tmdbId && at < expires;
        };

        if (which === "name") edges.named = (id, _, at) => (says(id, at) ? "Zanzibar" : null);
        else edges.aliases = (id, at) => (says(id, at) ? ["Zanzibar"] : []);
        const steps = titles.searchTitlesSteps(index, "movie", "zanz", 20, kept);

        while (looked.size === 0) steps.next();
        expect(looked).not.toContain(middle.tmdbId);
        // Past its age as the search reaches it, then back to later than the search began.
        shift = 120_000;

        while (!looked.has(middle.tmdbId!)) steps.next();
        shift = 30_000;
        expect(steps.next().done).toBe(false);
        finish(steps);
        expect(search("zanzi")).toEqual([middle.id]);
      },
    );

    it.each([
      ["once it is too old", TMDB_EXPIRE_MS + 90_000],
      ["with the clock set back to before it was", TMDB_REFRESH_MS + 90_000],
    ])("finds a title whose name TMDB gave again unchanged, %s", async (_, renewed) => {
      const { metadataStore } = await vi.importActual<
        typeof import("@mrstreamer/core/metadata/store")
      >("@mrstreamer/core/metadata/store");

      const store = metadataStore({
        read: async () => null,
        write: async () => undefined,
        client: {
          ...tmdb({ key: "test" }),
          details: async () => ({ ...tmdbOf(0)("movie", "1"), name: "Zanzibar", original: null }),
          services: async () => {
            throw new TmdbError({ kind: "missing" });
          },
        },
        region: "NL",
        onChange: () => undefined,
      });

      const ask = async () => {
        store.want([{ kind: "movie", tmdbId: hidden.tmdbId, addedAt: 0 }], "en");
        await vi.waitFor(() => expect(store.status().fetching).toBe(false));
      };

      edges.store = store;
      await ask();
      expect(search("zanz")).toEqual([hidden.id]);
      // Too old, so a search doesn't find it and keeps nothing of it.
      shift = TMDB_EXPIRE_MS + 60_000;
      expect(search("zanz")).toEqual([]);
      shift = renewed;
      await ask();
      shift = TMDB_EXPIRE_MS + 120_000;
      expect(search("zanzi")).toEqual([hidden.id]);
      await store.close();
    });

    it("searches every title once another TMDB key starts the names over", async () => {
      let known = false;
      name(() => known);
      await titles.saveTmdbKey("first");
      expect(search("zanz")).toEqual([]);
      await titles.saveTmdbKey("second");
      known = true;
      expect(search("zanzi")).toEqual([hidden.id]);
    });
  });

  const subscribe = (...ids: string[]) => list(ids.map((id) => [id, catalogue]));

  /** Subscriptions with these lists, as their provider gave them, in this order. */
  const list = (lists: ReadonlyArray<readonly [string, OnDemandCatalogue]>) => {
    edges.members = lists.map(([id, value]) => ({
      entry: { id },
      needsSecret: false,
      titles: { kind: "ready", value, took: 1 },
    }));

    for (const listener of edges.roster) listener();
  };

  /** The same lists as a provider gives them again: other objects, as a reload brings. */
  const again = (): OnDemandCatalogue => ({ ...catalogue, movies: [...catalogue.movies] });

  /** Whether `titles` holds a title of subscription `id`. */
  const holds = (titles: readonly Title[], id: string) =>
    titles.some((title) => title.versions.some((each) => each.subscriptionId === id));

  const listsFrom = (made: Collections, id: string) => holds(made.list("all"), id);

  /** Whether `made` holds the titles `index` lists of `kind`, whatever metadata ranked them. */
  const madeOf = (made: Collections | null, kind: TitleKind, index: IndexedCatalogue | null) => {
    if (!made || !index) return false;
    const keys = (list: readonly Title[]) => list.map(ownedKey).toSorted().join(",");

    return keys(made.list("all")) === keys(kindOf(index, kind).titles);
  };

  /** What a screen reads each time the lists change, while `ready` doesn't hold yet. */
  async function watch(ready: () => boolean, what: string) {
    const views: Array<{
      index: IndexedCatalogue | null;
      movie: Collections | null;
      series: Collections | null;
    }> = [];

    const stop = titles.onTitleLists(() =>
      views.push({
        index: indexed(),
        movie: titles.collectionsOf("movie"),
        series: titles.collectionsOf("series"),
      }),
    );

    /** Tasks in which lists showed without both kinds' collections. */
    let bare = 0;
    await until(() => {
      if (indexed() && (!titles.collectionsOf("movie") || !titles.collectionsOf("series"))) bare++;

      return ready();
    }, what);
    stop();

    return { views, bare };
  }

  const indexed = () => {
    const lists = titles.titleLists();

    return lists.kind === "ready" ? lists.index : null;
  };

  /** Resolves once `ready` holds, checking after each task; fails after a few seconds. */
  async function until(ready: () => boolean, what: string) {
    for (let waited = 0; !ready(); waited += 1) {
      if (waited > 4000) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((done) => setTimeout(done, 1));
    }
  }

  /** What making `kind`'s collections at once gives for the lists that show and metadata now. */
  const atOnce = (kind: TitleKind, index: IndexedCatalogue) =>
    collections({
      kind,
      titles: kindOf(index, kind).titles,
      language: titles.language,
      metadata: (id) => edges.known?.(kind === "movie" ? "movie" : "tv", id) ?? null,
      names: () => null,
      services: edges.services,
      expiresAt: (id) => edges.expiry?.(kind === "movie" ? "movie" : "tv", id) ?? Infinity,
      now: Date.now(),
    });

  const seedOf = (index: IndexedCatalogue) =>
    kindOf(index, "movie").titles.find((title) => title.tmdbId && !title.adult);

  /**
   * Resolves once `kind`'s collections show what making them at once now gives, comparing each
   * collections the owner holds once.
   */
  async function latest(kind: TitleKind, index: IndexedCatalogue, like?: Title) {
    const expected = JSON.stringify(shown(atOnce(kind, index), like));
    let checked: Collections | null = null;
    await until(() => {
      const made = titles.collectionsOf(kind);

      if (!made || made === checked) return false;
      checked = made;

      return JSON.stringify(shown(made, like)) === expected;
    }, "the latest collections");
  }

  /** The metadata store learned something lists show, and says so. */
  const learn = (round: number) => {
    edges.known = tmdbOf(round);
    edges.notify?.({ content: true });
  };

  it("publishes refreshed lists and late metadata while keeping both prior views usable", async () => {
    const fresh = {
      ...catalogue,
      movies: [...catalogue.movies, ...browseFixture("movie").catalogue.movies],
      series: [...catalogue.series, ...browseFixture("series").catalogue.series],
    };

    expect(titles.collectionsOf("movie")).toBeNull();
    list([["a", fresh]]);
    const initial = await watch(() => titles.titlesWorkedOut(), "initial collections");
    expect(initial.bare).toBe(0);
    expect(initial.views.length).toBeGreaterThan(0);

    for (const view of initial.views) {
      for (const kind of ["movie", "series"] as const)
        expect(madeOf(view[kind], kind, view.index)).toBe(true);
    }

    const before = indexed();
    const prior = [titles.collectionsOf("movie"), titles.collectionsOf("series")];
    const snapshot = JSON.stringify(prior.map((made) => made?.list("all")));
    list([
      ["a", { ...fresh }],
      ["b", fresh],
    ]);
    learn(1);
    learn(2);
    expect([titles.collectionsOf("movie"), titles.collectionsOf("series")]).toEqual(prior);

    const { views, bare } = await watch(
      () => indexed() !== before && titles.titlesWorkedOut(),
      "refresh",
    );

    expect(bare).toBe(0);
    expect(views.length).toBeGreaterThan(0);

    for (const view of views) {
      for (const kind of ["movie", "series"] as const) {
        expect(madeOf(view[kind], kind, view.index)).toBe(true);
        expect(view[kind] && listsFrom(view[kind], "b")).toBe(true);
      }
    }

    // Metadata-only work must publish the late answer without another catalogue refresh.
    const sameIndex = indexed();
    learn(3);
    await new Promise((done) => setTimeout(done, 0));
    edges.known = (_kind, id) => ({
      ...tmdbOf(0)("movie", "2"),
      language: "en",
      popularity: id === "2" ? 99 : id === "1" ? 98 : 1,
    });
    edges.services = [{ id: 8, name: "Netflix", ids: new Set(["1"]) }];
    edges.notify?.({ content: true });
    await until(
      () =>
        (["movie", "series"] as const).every(
          (kind) =>
            titles.collectionsOf(kind)?.list("popular")[0]?.tmdbId === "2" &&
            titles.collectionsOf(kind)?.services().length === 1,
        ),
      "latest metadata",
    );
    expect(indexed()).toBe(sameIndex);

    for (const kind of ["movie", "series"] as const) {
      const made = titles.collectionsOf(kind);

      if (!made) throw new Error("No collections");
      expect(made.services()).toMatchObject([{ id: 8, name: "Netflix" }]);
      expect(made.list("service:8").map(ownedKey)).toEqual(["a:en-hd"]);
      expect(made.list("popular").slice(0, 2).map(ownedKey)).toEqual(["a:en-4k", "a:en-hd"]);
      expect(made.list("popular").length).toBeGreaterThan(0);
      expect(made.list("popular").every((title) => title.originalLanguage === "en")).toBe(true);
      expect(made.list("popular")[0]?.genres).toEqual(["Drama", "Crime"]);
      const seed = made.list("service:8")[0];

      if (!seed) throw new Error("No seed");
      expect(made.list(`like:${ownedKey(seed)}`).length).toBeGreaterThan(0);
    }

    // Previously published collections must never be mutated by later work.
    expect(JSON.stringify(prior.map((made) => made?.list("all")))).toBe(snapshot);

    const stable = [titles.collectionsOf("movie"), titles.collectionsOf("series")].map((made) =>
      made?.list("all").map(ownedKey),
    );

    const notices: unknown[] = [];
    const stop = titles.onTitleLists(() => notices.push(titles.titleLists()));
    edges.members = edges.members.map((member) => ({
      ...member,
      titles: {
        kind: "failed",
        error: null,
        last: member.titles.kind === "ready" ? member.titles.value : member.titles.last,
        since: 0,
      },
    }));

    for (const listener of edges.roster) listener();

    try {
      for (let task = 0; task < 100; task++) await new Promise((done) => setTimeout(done, 1));
      expect(notices).toEqual([]);
    } finally {
      stop();
    }

    expect(
      [titles.collectionsOf("movie"), titles.collectionsOf("series")].map((made) =>
        made?.list("all").map(ownedKey),
      ),
    ).toEqual(stable);
  });

  it.each([false, true])(
    "removes subscriptions immediately without late resurrection (all: %s)",
    async (all) => {
      subscribe("a", "b");
      await until(() => titles.titlesWorkedOut(), "initial collections");
      learn(1);
      await new Promise((done) => setTimeout(done, 0));
      const retired: string[] = [];

      const stop = titles.onTitleLists(() => {
        for (const kind of ["movie", "series"] as const) {
          const made = titles.collectionsOf(kind);

          if (made && listsFrom(made, "b")) retired.push(kind);
        }
      });

      try {
        subscribe(...(all ? [] : ["a"]));
        expect(titles.collectionsOf("movie")).toBeNull();
        expect(titles.collectionsOf("series")).toBeNull();

        for (let task = 0; task < 200; task++) {
          await new Promise((done) => setTimeout(done, 1));

          for (const kind of ["movie", "series"] as const) {
            const index = indexed();
            expect(index && holds(kindOf(index, kind).titles, "b")).toBeFalsy();
            const made = titles.collectionsOf(kind);

            if (all) expect(made).toBeNull();
            else if (made) expect(listsFrom(made, "b")).toBe(false);
          }
        }

        expect(retired).toEqual([]);

        if (!all) {
          await until(() => titles.titlesWorkedOut(), "remaining subscription");

          for (const kind of ["movie", "series"] as const) {
            expect(madeOf(titles.collectionsOf(kind), kind, indexed())).toBe(true);
            expect(listsFrom(titles.collectionsOf(kind)!, "a")).toBe(true);
          }
        }
      } finally {
        stop();
      }
    },
  );

  describe("a title's file asked for while the lists are made again without a removed subscription", () => {
    /** A login whose provider names each file by it. */
    const loginOf = (login: string) => ({
      provider: {
        titleFile: async (kind: string, id: string, container: string) => ({
          url: `${login}/${kind}/${id}`,
          container,
        }),
      },
    });

    /** Both subscriptions' lists showing, then b removed: a film of a's, and how many listen. */
    async function removedB() {
      edges.sources.set("a", loginOf("first"));
      edges.sources.set("b", loginOf("other"));
      subscribe("a", "b");
      await until(() => titles.collectionsOf("movie") !== null, "the first collections");
      const index = indexed();

      const film =
        index &&
        kindOf(index, "movie")
          .titles.flatMap((title) => title.versions)
          .find((version) => version.subscriptionId === "a" && version.container);

      if (!film) throw new Error("No film of a's");
      const listening = edges.roster.size;
      edges.sources.delete("b");
      subscribe("a");
      expect(titles.titleLists().kind).toBe("loading");

      return { ref: { kind: "movie", subscriptionId: "a", id: film.id } as const, listening };
    }

    it("answers once they show, under the login that stands then", async () => {
      const { ref, listening } = await removedB();
      const asked = titles.titleFile(ref, new AbortController().signal);
      // a signs in again, with a new password, while the request waits.
      edges.sources.set("a", loginOf("second"));

      for (const listener of edges.roster) listener();
      expect(await asked).toMatchObject({ url: `second/movie/${ref.id}` });
      expect(edges.roster.size).toBe(listening);
    });

    it("settles at once when it stops waiting or its subscription goes, leaving nothing behind", async () => {
      const { ref, listening } = await removedB();
      const controller = new AbortController();
      const stopped = titles.titleFile(ref, controller.signal);
      const removed = titles.titleFile(ref, new AbortController().signal);
      controller.abort(new Error("Another title was chosen"));
      await expect(stopped).rejects.toThrow("Another title was chosen");
      edges.sources.delete("a");
      edges.members = [];

      for (const listener of edges.roster) listener();
      await expect(removed).rejects.toMatchObject({ error: { kind: "no-subscription" } });
      expect(edges.roster.size).toBe(listening);
    });
  });

  it("are made again once metadata expires or time passes what they hold, the last made showing meanwhile", async () => {
    const start = Date.now();
    edges.known = tmdbOf(0);
    edges.expiry = () => start + 5_000;
    edges.sources.set("a", fileless());
    subscribe("a");
    await until(() => titles.collectionsOf("movie") !== null, "the first collections");
    const index = indexed();
    const first = titles.collectionsOf("movie");

    if (!index || !first) throw new Error("No collections");
    const firstSelection = titles.collectionSelection("movie", first);
    expect(first.validAt(start + 4_000)).toBe(true);
    expect(first.validAt(start + 6_000)).toBe(false);
    expect(first.size("new-week")).toBeGreaterThan(0);
    // Metadata expiry rebuilds a valid view; its public output then stays stable.
    shift = 6_000;
    expect(titles.collectionsOf("movie")?.list("all")).toEqual(first.list("all"));
    expect(firstSelection(first.list("all")[0]!)).toBe(true);
    await until(
      () => titles.collectionsOf("movie")?.validAt(Date.now()) === true,
      "collections made again",
    );
    const remade = titles.collectionsOf("movie")?.list("all");

    for (let task = 0; task < 100; task++) await new Promise((done) => setTimeout(done, 1));
    expect(titles.collectionsOf("movie")?.list("all")).toEqual(remade);
    // Six days on, what was new this week no longer is.
    shift = 6 * 86_400_000;
    expect(titles.collectionsOf("movie")?.list("all")).toEqual(remade);
    await latest("movie", index);
    expect(titles.collectionsOf("movie")?.size("new-week")).toBe(0);
    // The clock goes back a day: what was made for later is made again for now.
    const laterView = titles.collectionsOf("movie");

    if (!laterView) throw new Error("No collections");
    const later = laterView.list("all");
    const laterSelection = titles.collectionSelection("movie", laterView);
    shift = -86_400_000;
    expect(titles.collectionsOf("movie")?.list("all")).toEqual(later);
    expect(laterSelection(later[0]!)).toBe(true);
    await until(
      () => titles.collectionsOf("movie")?.validAt(Date.now()) === true,
      "collections for now",
    );
    await latest("movie", index);
    expect(titles.collectionsOf("movie")?.size("new-week")).toBeGreaterThan(0);
  });

  describe("on screen", () => {
    const window = new Window();
    const REACT_DOM = "react-dom/client";

    type Root = { render(node: import("react").ReactNode): void; unmount(): void };

    let root: Root;
    let container: ReturnType<typeof window.document.createElement>;
    beforeEach(async () => {
      Object.assign(globalThis, { window, document: window.document });
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

      const { createRoot } = (await import(REACT_DOM)) as {
        createRoot(container: Element): Root;
      };

      container = window.document.createElement("div");
      window.document.body.append(container);
      root = createRoot(container);
    });
    afterEach(async () => {
      await React.act(async () => root.unmount());
      container.remove();
    });

    const draw = (node: React.ReactNode) => React.act(async () => root.render(node));

    /** What a row or grid shows, as its titles' ids; null when it isn't there. */
    const showing = (name: string) =>
      container.querySelector(`[data-shown="${name}"]`)?.textContent ?? null;

    /** Runs tasks inside act until `ready`, as the app's tasks run between draws. */
    async function settled(ready: () => boolean, what: string) {
      for (let task = 0; !ready(); task++) {
        if (task > 1000) throw new Error(`Timed out waiting for ${what}`);
        await React.act(async () => {
          await new Promise((done) => setTimeout(done, 1));
        });
      }
    }

    const ids = (titles: readonly Title[]) => titles.map(ownedKey).join(",");

    const click = async (label: string) => {
      const button = [...container.querySelectorAll("button")].find(
        (button) => button.getAttribute("aria-label") === label || button.textContent === label,
      );

      if (!button) throw new Error(`No button ${label}. ${container.textContent}`);
      await React.act(async () => button.click());
    };

    const press = async (label: string) => {
      const action = edges.presses.get(label);

      if (!action) throw new Error(`No press ${label}`);
      await React.act(async () => action());
    };

    it.each(["movie", "series"] as const)(
      "fences absent-source %s native callbacks and recovers fresh taps without remounting",
      async (kind) => {
        const { CollectionScreen } = await import("../src/titles-screen.tsx");
        const fixture = browseFixture(kind);
        edges.nativeGrid = true;
        edges.sources.set("a", fileless());
        list([["a", fixture.catalogue]]);
        await until(() => titles.collectionsOf(kind) !== null, "collections");
        await draw(React.createElement(CollectionScreen, { kind, id: "all" }));
        const oldTap = edges.presses.get("native:title-en-hd");
        expect(oldTap).toBeTypeOf("function");
        const retained = titles.collectionsOf(kind);
        const count = `4 of 4 ${kind === "movie" ? "movies" : "series"}`;

        const loseSource = async () =>
          React.act(async () => {
            edges.sources.delete("a");
            edges.members = edges.members.map((member) => ({
              ...member,
              needsSecret: true,
              titles: {
                kind: "failed",
                error: { kind: "needs-secret" },
                last: fixture.catalogue,
                since: 1,
              },
            }));

            for (const listener of edges.roster) listener();
          });

        const recoverSource = async () =>
          React.act(async () => {
            edges.sources.set("a", fileless());
            edges.members = edges.members.map((member) => ({
              ...member,
              needsSecret: false,
              titles: {
                kind: "failed",
                error: { kind: "network" },
                last: fixture.catalogue,
                since: 2,
              },
            }));

            for (const listener of edges.roster) listener();
          });

        await loseSource();
        expect(titles.collectionsOf(kind)).toBe(retained);
        expect(container.textContent).toContain(count);
        expect(container.textContent).not.toContain("Catalogue unavailable");
        await React.act(async () => oldTap?.());
        expect(edges.opened).toEqual([]);
        // This comes from the real memoized PosterTile's new native Pressable callback.
        const missingTap = edges.presses.get("native:title-en-hd");
        expect(missingTap).toBeTypeOf("function");
        expect(missingTap).not.toBe(oldTap);
        await press("native:title-en-hd");
        expect(edges.opened).toEqual([]);
        await click("Sort & filter");
        expect(container.textContent).toContain(count);
        await click("Reset");
        await click(`Show 4 ${kind === "movie" ? "movies" : "series"}`);
        await recoverSource();
        expect(titles.collectionsOf(kind)).toBe(retained);
        await press("native:title-en-hd");
        expect(edges.opened).toHaveLength(1);
        expect(edges.opened[0]).toMatchObject({
          title: { kind, subscriptionId: "a", id: "en-hd" },
          asked: false,
        });
        await React.act(async () => {
          oldTap?.();
          missingTap?.();
        });
        expect(edges.opened).toHaveLength(1);

        // An initially absent source is fenced too; later recovery needs no route remount.
        await draw(React.createElement("div"));
        await loseSource();
        edges.opened = [];
        await draw(React.createElement(CollectionScreen, { kind, id: "all" }));
        const initiallyMissingTap = edges.presses.get("native:title-en-hd");
        expect(container.textContent).toContain(count);
        await press("native:title-en-hd");
        expect(edges.opened).toEqual([]);
        await recoverSource();
        await press("native:title-en-hd");
        expect(edges.opened).toHaveLength(1);
        await React.act(async () => initiallyMissingTap?.());
        expect(edges.opened).toHaveLength(1);
      },
    );

    it.each(["movie", "series"] as const)(
      "shows %s collection controls, counts, matching activation and reset",
      async (kind) => {
        const { CollectionScreen } = await import("../src/titles-screen.tsx");
        edges.sources.set("a", fileless());
        list([["a", browseFixture(kind).catalogue]]);
        await until(() => titles.collectionsOf(kind) !== null, "fixture collections");
        await draw(React.createElement(CollectionScreen, { kind, id: "all" }));
        expect(container.textContent).toContain(`4 of 4 ${kind === "movie" ? "movies" : "series"}`);
        await click("Sort & filter");
        expect(container.textContent).not.toContain("Known audio/subtitles");
        expect(container.textContent).toContain("provider name hints, not verified tracks");
        await click("4K · 2");
        await click("English · 1");
        expect(showing("grid")).toBe("a:en-4k");
        expect(container.textContent).toContain("Show 1");
        await click(`Show 1 ${kind === "movie" ? "movie" : "series"}`);
        await press("tile:en-4k");
        expect(edges.opened.at(-1)).toMatchObject({ title: { id: "en-4k" }, asked: true });
        await click("Sort & filter");
        await click("Nederlands · 1");
        expect(showing("grid")).toBe("a:nl-4k");
        await press("tile:nl-4k");
        expect(edges.opened.at(-1)).toMatchObject({ title: { id: "nl-4k" }, asked: true });
        await click("HD · 0");
        expect(container.textContent).toContain("No titles match these filters.");
        await click("Reset");
        expect(showing("grid")).toBe("a:en-hd,a:en-4k,a:unknown,a:tie");
        expect(container.textContent).toContain("Show 4");
      },
    );

    it("opens a fresh 4K tab tap after replacement login and fences obsolete selections", async () => {
      const kind = "movie";
      const { TitlesHome } = await import("../src/titles-screen.tsx");
      const fixture = browseFixture(kind);
      edges.sources.set("a", fileless());
      list([["a", fixture.catalogue]]);
      await until(() => titles.collectionsOf(kind) !== null, "collections");
      await draw(React.createElement(TitlesHome, { kind }));
      await click("4K");
      const id = "nl-4k";
      const oldTap = edges.presses.get(`tile:${id}`)!;
      const oldMade = titles.collectionsOf(kind);
      const replacement = fileless();
      await React.act(async () => {
        edges.sources.set("a", replacement);
        edges.members = edges.members.map((member) => ({
          ...member,
          titles: {
            kind: "failed",
            error: { kind: "network" },
            last: fixture.catalogue,
            since: 1,
          },
        }));

        for (const listener of edges.roster) listener();
      });
      // The roster rerenders this same mounted route. Collections deliberately stay retained.
      expect(titles.collectionsOf(kind)).toBe(oldMade);
      await React.act(async () => oldTap());
      expect(edges.opened).toEqual([]);
      await press(`tile:${id}`);
      expect(edges.opened).toHaveLength(1);
      expect(edges.opened[0]).toMatchObject({
        title: { subscriptionId: "a", id },
        asked: true,
      });
      await React.act(async () => oldTap());
      expect(edges.opened).toHaveLength(1);
      edges.opened = [];
      const freshTap = edges.presses.get(`tile:${id}`)!;
      edges.sources.delete("a");
      await React.act(async () => freshTap());
      expect(edges.opened).toEqual([]);
      edges.sources.set("a", replacement);
      await click("Sort & filter");
      await click("English · 1");
      await React.act(async () => freshTap());
      expect(edges.opened).toEqual([]);
      const filteredTap = edges.presses.get("tile:en-4k")!;
      await React.act(async () => list([["a", { ...fixture.catalogue }]]));
      await React.act(async () => filteredTap());
      expect(edges.opened).toEqual([]);
      await settled(() => titles.titlesWorkedOut(), "refresh");
      const leaving = edges.presses.get("tile:en-4k")!;
      expect(leaving).not.toBe(filteredTap);
      await draw(React.createElement("div"));
      await React.act(async () => leaving());
      expect(edges.opened).toEqual([]);
      await draw(React.createElement(TitlesHome, { kind }));
      const removed = edges.presses.get("tile:en-4k")!;
      expect(removed).not.toBe(leaving);
      await React.act(async () => removed());
      expect(edges.opened.at(-1)).toMatchObject({ title: { id: "en-4k" }, asked: true });
      edges.opened = [];
      await React.act(async () => list([]));
      await React.act(async () => removed());
      expect(edges.opened).toEqual([]);
    });

    it.each(["pushed collection", "All tab", "4K tab"] as const)(
      "keeps truthful pending feedback and controls on a %s",
      async (place) => {
        const { CollectionScreen, TitlesHome } = await import("../src/titles-screen.tsx");

        const pending = () => {
          edges.members = [
            { entry: { id: "a" }, needsSecret: false, titles: { kind: "loading", last: null } },
          ];

          for (const listener of edges.roster) listener();
        };

        if (place === "pushed collection") {
          pending();
          await draw(React.createElement(CollectionScreen, { kind: "movie", id: "all" }));
        } else {
          list([["a", browseFixture("movie").catalogue]]);
          await until(() => titles.collectionsOf("movie") !== null, "collections");
          await draw(React.createElement(TitlesHome, { kind: "movie" }));
          await click(place === "All tab" ? "All" : "4K");
          await React.act(async () => pending());
        }

        expect(titles.titleLists().kind).toBe("loading");
        expect(container.querySelector('[role="status"]')?.textContent).toBe("Loading movies.");
        expect(container.textContent).not.toContain("Catalogue unavailable");
        expect(container.textContent).not.toContain(" of ");
        await click("Sort & filter");
        expect(container.textContent).not.toContain("Catalogue unavailable");
        expect(container.textContent).not.toContain(" of ");
        await click("Reset");
        await click("Done");
      },
    );

    it("retains session choices across tabs, collection routes and Back, with core sorting", async () => {
      const { CollectionScreen, TitlesHome } = await import("../src/titles-screen.tsx");
      list([
        [
          "a",
          { ...browseFixture("movie").catalogue, series: browseFixture("series").catalogue.series },
        ],
      ]);
      await until(() => titles.collectionsOf("movie") !== null, "collections");
      await draw(React.createElement(TitlesHome, { kind: "movie" }));
      await click("All");
      await click("Sort & filter");
      await click("Title");
      expect(showing("grid")).toBe("a:en-hd,a:en-4k,a:tie,a:unknown");
      await click("4K · 2");
      await click("Show 2 movies");
      expect(showing("grid")).toBe("a:nl-4k,a:en-4k");
      await draw(React.createElement(CollectionScreen, { kind: "series", id: "all" }));
      expect(showing("grid")).toBe("a:en-hd,a:en-4k,a:unknown,a:tie");
      await draw(React.createElement(CollectionScreen, { kind: "movie", id: "4k" }));
      await click("Sort & filter");
      await click("English · 1");
      expect(showing("grid")).toBe("a:en-4k");
      await draw(React.createElement(CollectionScreen, { kind: "movie", id: "all" }));
      expect(showing("grid")).toBe("a:nl-4k,a:en-4k");
      await draw(React.createElement(TitlesHome, { kind: "movie" }));
      expect(showing("grid")).toBe("a:nl-4k,a:en-4k");
    });

    it("updates metadata and removed options without dropping controls or confusing empty results with an empty catalogue", async () => {
      const { CollectionScreen } = await import("../src/titles-screen.tsx");
      const fixture = browseFixture("movie");
      list([["a", fixture.catalogue]]);
      await until(() => titles.collectionsOf("movie") !== null, "collections");
      await draw(React.createElement(CollectionScreen, { kind: "movie", id: "all" }));
      await click("Sort & filter");
      await click("4K · 2");
      const before = titles.collectionsOf("movie");
      await React.act(async () => learn(2));
      await settled(() => titles.collectionsOf("movie") !== before, "metadata refresh");
      expect(container.textContent).toContain("2 of 4 movies");
      await React.act(async () =>
        list([
          [
            "a",
            {
              ...fixture.catalogue,
              movies: fixture.catalogue.movies.filter((row) => !row.name.includes("4K")),
            },
          ],
        ]),
      );
      await settled(() => titles.titlesWorkedOut(), "new declarations");
      expect(container.textContent).toContain("0 of 3 movies");
      expect(container.textContent).toContain("Selected quality: 4K. No matching files listed.");
      expect(container.textContent).toContain("No titles match these filters.");
      await click("Reset");
      expect(container.textContent).toContain("3 of 3 movies");
      await React.act(async () => list([["a", { ...fixture.catalogue, movies: [] }]]));
      await settled(() => titles.titlesWorkedOut(), "empty catalogue");
      expect(container.textContent).toContain("No movies in this collection.");
      expect(container.textContent).not.toContain("No titles match");
      expect(container.textContent).toContain("Reset");
    });

    it("keeps the selected 4K tab and its controls when its catalogue empties or disappears", async () => {
      const { TitlesHome } = await import("../src/titles-screen.tsx");
      const fixture = browseFixture("movie");
      list([["a", fixture.catalogue]]);
      await until(() => titles.collectionsOf("movie") !== null, "collections");
      await draw(React.createElement(TitlesHome, { kind: "movie" }));
      await click("4K");
      await click("Sort & filter");
      await click("Nederlands · 1");
      await click("Show 1 movie");
      const stale = edges.presses.get("tile:nl-4k")!;
      await React.act(async () => list([["a", { ...fixture.catalogue, movies: [] }]]));
      await settled(() => titles.titlesWorkedOut(), "empty 4K catalogue");
      expect(container.textContent).toContain("No movies in this collection.");
      expect(container.textContent).toContain("Sort & filter");
      await click("Sort & filter");
      expect(container.textContent).toContain("Selected file language: Nederlands");
      await click("Reset");
      await React.act(async () => stale());
      expect(edges.opened).toEqual([]);
      await React.act(async () => list([]));
      expect(container.textContent).toContain("Sort & filter");
      expect(container.textContent).toContain("No movies in this collection.");
      await click("Sort & filter");
      await click("Reset");
      await React.act(async () => list([["a", fixture.catalogue]]));
      await settled(() => titles.titlesWorkedOut(), "returning 4K catalogue");
      expect(showing("grid")).toBe("a:nl-4k,a:en-4k");
    });

    it("recovers an initial persistent collection failure through Try again with controls present", async () => {
      const { CollectionScreen } = await import("../src/titles-screen.tsx");
      edges.members = [
        {
          entry: { id: "a" },
          needsSecret: false,
          titles: { kind: "failed", error: { kind: "network" }, last: null, since: 1 },
        },
      ];

      for (const listener of edges.roster) listener();
      await draw(React.createElement(CollectionScreen, { kind: "movie", id: "all" }));
      expect(container.textContent).toContain("failed");
      expect(container.textContent).not.toContain("Loading collection");
      await click("Sort & filter");
      await click("Reset");
      await click("Try again");
      expect(edges.retries).toBe(1);
      await React.act(async () => list([["a", browseFixture("movie").catalogue]]));
      await settled(() => titles.titlesWorkedOut(), "retry");
      expect(container.textContent).toContain("4 of 4 movies");
    });

    it("shows For you as it stands now once what was watched changes, after the clock passed New's days", async () => {
      const { TitlesHome } = await import("../src/titles-screen.tsx");
      edges.known = tmdbOf(0);
      subscribe("a");
      await until(() => titles.collectionsOf("movie") !== null, "the first collections");
      const index = indexed();
      const seed = index && seedOf(index);

      if (!index || !seed) throw new Error("No lists");
      await draw(React.createElement(TitlesHome, { kind: "movie" }));
      expect(showing("New this week")).not.toBeNull();
      // Six days on, nothing is new this week any more; then a film is watched.
      shift = 6 * 86_400_000;
      expect(atOnce("movie", index).list("new-week")).toEqual([]);
      await React.act(async () => {
        edges.viewing = { recentTitles: [{ title: seed }] };

        for (const listener of edges.watching) listener();
      });
      await settled(() => showing("New this week") === null, "For you as it stands now");
      const now = atOnce("movie", index);
      expect(showing("Popular")).toBe(ids(now.list("popular").slice(0, 24)));
    }, 20_000);

    it("shows a collection as it stands now when the screen turns to another, after the clock passed", async () => {
      const { CollectionScreen } = await import("../src/titles-screen.tsx");
      subscribe("a");
      await until(() => titles.collectionsOf("movie") !== null, "the first collections");
      const index = indexed();

      if (!index) throw new Error("No lists");
      await draw(React.createElement(CollectionScreen, { kind: "movie", id: "all" }));
      expect(showing("grid")).toBe(ids(atOnce("movie", index).list("all")));
      shift = 6 * 86_400_000;
      // The same screen turns to New this week, which has emptied by now.
      await draw(React.createElement(CollectionScreen, { kind: "movie", id: "new-week" }));
      await settled(() => showing("grid") === "", "the collection as it stands now");
      expect(atOnce("movie", index).list("new-week")).toEqual([]);
    }, 20_000);
  });
});
