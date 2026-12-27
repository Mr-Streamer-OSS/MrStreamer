import { createServer } from "node:http";
import { type } from "arktype";
import { Window, type HTMLElement } from "happy-dom";
import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Json } from "@mrstreamer/contracts/json";
import { setLanguage } from "@mrstreamer/core/i18n";
import type { OnDemandCatalogue, ProviderDetails } from "@mrstreamer/core/provider";
import type { Sources } from "../src/connect/sources.ts";
import { store } from "../src/platform/store.ts";

// End-to-end Android Home recommendations tests: real library runtime, real androidMetadata port,
// core metadataStore + tmdb client against a local fake TMDB server, real homeModel and HomeScreen.

type Href = string | { pathname: string; params?: Record<string, string> };

const files = vi.hoisted(() => new Map<string, string>());
const bootstrap = vi.hoisted(() => ({ sources: {} }));
const opened = vi.hoisted(() => [] as Href[]);

vi.mock("expo-file-system", () => {
  class MockFile {
    readonly key: string;
    constructor(dir: string, name: string) {
      this.key = `${dir}/${name}`;
    }
    get exists() {
      return files.has(this.key);
    }
    create() {
      if (!files.has(this.key)) files.set(this.key, "");
    }
    async text() {
      const value = files.get(this.key);

      if (value === undefined) throw new Error("missing");

      return value;
    }
    textSync() {
      const value = files.get(this.key);

      if (value === undefined) throw new Error("missing");

      return value;
    }
    async write(content: string) {
      files.set(this.key, content);
    }
    writeSync(content: string) {
      files.set(this.key, content);
    }
    async move(target: MockFile) {
      const value = files.get(this.key);

      if (value === undefined) throw new Error("missing");
      files.set(target.key, value);
      files.delete(this.key);
    }
    moveSync(target: MockFile) {
      const value = files.get(this.key);

      if (value === undefined) throw new Error("missing");
      files.set(target.key, value);
      files.delete(this.key);
    }
  }

  return {
    File: MockFile,
    Paths: { cache: "cache", document: "document" },
  };
});

vi.mock("expo-router", () => ({
  useRootNavigationState: () => undefined,
  useIsFocused: () => true,
  useSegments: () => ["(tabs)", "home"],
  useLocalSearchParams: () => ({}),
  router: {
    push: (href: Href) => opened.push(href),
    navigate: (href: Href) => opened.push(href),
    setParams: () => {},
    back: () => {},
  },
}));

vi.mock("../src/bootstrap/sources.ts", () => bootstrap);

vi.mock("../src/live/runtime.ts", async () => {
  const { store: makeStore } = await import("../src/platform/store.ts");

  return {
    lists: {
      state: makeStore({
        kind: "ready",
        lists: [{ id: "favourites", name: "Favourites", entries: [] }],
      }),
      member: () => {},
      read: () => {},
    },
  };
});

vi.mock("../src/home/storage.ts", () => ({ readViewing: () => null }));

vi.mock("../src/platform/storage.ts", () => ({
  readJson: () => null,
  readJsonStrict: () => null,
  writeJson: () => {},
}));

vi.mock("../src/player/instance.ts", async () => {
  const { store: makeStore } = await import("../src/platform/store.ts");

  return {
    player: {
      state: makeStore({ kind: "idle" }),
      previewState: makeStore({ kind: "idle" }),
      preview: () => null,
      play: () => "attempt",
      onSettled: () => () => {},
    },
  };
});

vi.mock("../src/player/surface.ts", () => ({ PlayerSurface: () => null }));

vi.mock("../src/guide/hooks.ts", () => ({ useGuideStart: () => {}, useListingRevision: () => 0 }));

vi.mock("../src/guide/guide.ts", () => ({ guide: { listings: async () => new Map() } }));

vi.mock("../src/navigation/screen.tsx", async () => {
  const { createElement: h } = await import("react");
  const { store: makeStore } = await import("../src/platform/store.ts");

  return {
    footOverlay: makeStore(0),
    Screen: (p: { title: string; children?: ReactNode }) =>
      h("main", { title: p.title }, p.children),
  };
});

vi.mock("@expo/vector-icons/MaterialIcons", () => ({ default: () => null }));

vi.mock("react-native-safe-area-context", async () => {
  const { createContext } = await import("react");
  const insets = { top: 0, left: 0, right: 0, bottom: 0 };

  return {
    SafeAreaInsetsContext: createContext(insets),
    useSafeAreaInsets: () => insets,
    SafeAreaProvider: ({ children }: { children: ReactNode }) => children,
  };
});

vi.mock("react-native", async () => {
  const { createElement: h } = await import("react");

  interface Props {
    style?: object;
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    onPress?(): void;
    onLongPress?(): void;
    visible?: boolean;
  }

  const view = (tag: string) => (p: Props) =>
    h(
      tag,
      {
        style: p.style,
        "aria-label": p.accessibilityLabel,
        role: p.accessibilityRole,
        onClick: p.onPress,
        onContextMenu: p.onLongPress,
      },
      p.children,
    );

  return {
    View: view("div"),
    Text: view("span"),
    ScrollView: view("div"),
    KeyboardAvoidingView: view("div"),
    Pressable: view("button"),
    Modal: (p: Props) => (p.visible ? h("dialog", { open: true }, p.children) : null),
    Image: () => null,
    FlatList: () => null,
    TextInput: () => null,
    Alert: { alert: () => {} },
    useWindowDimensions: () => ({ width: 412, height: 900, fontScale: 1 }),
    AccessibilityInfo: { sendAccessibilityEvent: () => {} },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
  };
});

interface MovieSpec {
  readonly id: string;
  readonly name: string;
  readonly nlName?: string;
  readonly popularity: number;
  readonly rating?: number;
  readonly votes?: number;
}

/** Local fake TMDB HTTP server with configurable popularity, failure mode and request log. */
async function startTestTmdb(movies: readonly MovieSpec[]) {
  const byId = new Map(movies.map((m) => [m.id, m]));
  const requested: { kind: string; id: string; language: string; credits: boolean }[] = [];
  let mode: "ok" | "fail" | "refused" = "ok";

  const send = (res: import("node:http").ServerResponse, body: Json, status = 200) =>
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://tmdb");

    if (mode === "refused") return send(res, { status_code: 7 }, 401);

    if (mode === "fail") return send(res, { status_code: 11 }, 500);

    if (url.pathname.startsWith("/3/watch/providers/")) return send(res, { results: [] });

    const match = /^\/3\/(movie|tv)\/([^/]+)$/.exec(url.pathname);

    if (!match) return send(res, { status_code: 34 }, 404);
    const kind = match[1]!;
    const id = match[2]!;
    const language = url.searchParams.get("language") ?? "en";
    const credits = url.searchParams.get("append_to_response") === "credits";
    requested.push({ kind, id, language, credits });

    const spec = byId.get(id);

    if (!spec) return send(res, { status_code: 34 }, 404);
    const localized = language === "nl" && spec.nlName ? spec.nlName : spec.name;

    return send(res, {
      id: Number(id),
      title: localized,
      original_title: spec.name,
      original_language: "en",
      popularity: spec.popularity,
      vote_average: spec.rating ?? 8.2,
      vote_count: spec.votes ?? 450,
      genres: [{ id: 18 }],
      overview: `TMDB overview for ${spec.name}`,
      runtime: 112,
      backdrop_path: `/backdrop-${id}.jpg`,
      poster_path: `/poster-${id}.jpg`,
      credits: credits
        ? {
            cast: [{ id: 1, name: "Lead Actor", character: "Hero", profile_path: null }],
            crew: [{ id: 2, name: "Film Director", job: "Director" }],
          }
        : undefined,
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  if (!address || type.keywords.string.root.allows(address)) throw new Error("No port");

  return {
    url: `http://127.0.0.1:${address.port}/3`,
    requested,
    setMode(next: "ok" | "fail" | "refused") {
      mode = next;
    },
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function makeCatalogue(
  movies: readonly {
    id: string;
    name: string;
    tmdbId: string | null;
    addedAt: number;
    adult?: boolean;
    categoryIds?: readonly string[];
    rating?: number | null;
  }[],
): OnDemandCatalogue {
  return {
    movieCategories: [
      { id: "1", name: "Movies" },
      { id: "99", name: "Adults Only" },
    ],
    seriesCategories: [],
    movies: movies.map((m) => ({
      id: m.id,
      name: m.name,
      categoryIds: m.categoryIds ?? ["1"],
      posterUrl: null,
      addedAt: m.addedAt,
      rating: m.rating ?? 7.5,
      container: "mp4",
      tmdbId: m.tmdbId,
      adult: m.adult ?? false,
    })),
    series: [],
  };
}

const emptyDetails: ProviderDetails = {
  originalName: null,
  plot: "Provider plot",
  genres: [],
  cast: [],
  directors: [],
  releaseDate: null,
  duration: null,
  posterUrl: null,
  backdropUrl: null,
  seasons: [],
  episodes: [],
  container: "mp4",
};

const { HomeScreen } = await import("../src/home/home-screen.tsx");
const { homeModel } = await import("../src/home/model.ts");
const { createAndroidMetadata } = await import("../src/library/metadata.ts");
const { libraryModel } = await import("../src/library/model.ts");

const { library, resetLibraryMetadata, setLibraryMetadata } =
  await import("../src/library/runtime.ts");

const { viewing } = await import("../src/home/index.ts");

const window = new Window();

Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const reactDom = "react-dom/client";

const { createRoot } = (await import(reactDom)) as {
  createRoot(container: HTMLElement): { render(node: ReactNode): void; unmount(): void };
};

let root: ReturnType<typeof createRoot> | undefined;

function renderHome() {
  const container = window.document.createElement("div");
  window.document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(createElement(HomeScreen)));

  return container;
}

const headers = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[role="header"]')).map((node) => node.textContent ?? "");

const buttonNamed = (container: HTMLElement, label: string) =>
  Array.from(container.querySelectorAll("button")).find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent ?? "") === label,
  );

function installSources(catalogue: () => Promise<OnDemandCatalogue>) {
  const reader = {
    onDemandCatalogue: catalogue,
    movieDetails: async () => emptyDetails,
    seriesDetails: async () => emptyDetails,
  };

  const state = store<Sources>({
    kind: "ready",
    sources: [
      {
        id: "source",
        label: "Test provider",
        kind: "xtream",
        channels: { kind: "ready", rows: [] },
      },
    ],
  });

  Object.assign(bootstrap.sources, {
    state,
    onDemand: (id: string) => (id === "source" ? reader : null),
    retry: () => {},
  });

  return state;
}

beforeEach(() => {
  files.clear();
  opened.length = 0;
  setLanguage({ locale: "en-US", formats: "en-US" });
  viewing.state.set({ kind: "ready", viewing: null, watchlist: [] });
  resetLibraryMetadata();
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  window.document.body.innerHTML = "";
  resetLibraryMetadata();
  vi.unstubAllEnvs();
  setLanguage({ locale: "en-US", formats: "en-US" });
});

describe("Android Home TMDB movie recommendations", () => {
  it("connects TMDB automatically through library(), ranks Movies for you by popularity, opens details and excludes unlisted/adult titles", async () => {
    // Popularity order (103 > 101 > 102) is deliberately opposite to addedAt order (102 > 101 > 103).
    const tmdb = await startTestTmdb([
      { id: "101", name: "Harbour Lights", nlName: "Havenlichten", popularity: 40 },
      { id: "102", name: "Quiet Pier", nlName: "Stille Pier", popularity: 15 },
      { id: "103", name: "Storm Ridge", nlName: "Stormrug", popularity: 95 },
      { id: "999", name: "Not In Library", popularity: 500 },
      { id: "666", name: "Adult Flagged", popularity: 900 },
      { id: "667", name: "Adult Category", popularity: 800 },
    ]);

    try {
      vi.stubEnv("EXPO_PUBLIC_TMDB_KEY", "test-key");
      vi.stubEnv("EXPO_PUBLIC_TMDB_API", tmdb.url);

      const sourcesState = installSources(async () =>
        makeCatalogue([
          { id: "m1", name: "Harbour Lights (MULTI)", tmdbId: "101", addedAt: 2000 },
          { id: "m2", name: "Quiet Pier (MULTI)", tmdbId: "102", addedAt: 3000 },
          { id: "m3", name: "Storm Ridge (MULTI)", tmdbId: "103", addedAt: 1000 },
          { id: "m4", name: "Adult Flagged (MULTI)", tmdbId: "666", addedAt: 4000, adult: true },
          {
            id: "m5",
            name: "Adult Category (MULTI)",
            tmdbId: "667",
            addedAt: 5000,
            categoryIds: ["99"],
          },
        ]),
      );

      const shown = renderHome();
      const model = library();
      expect(model.metadata).toBeDefined();

      // Wait until TMDB facts arrive and Home switches from fallback "Movies" to "Movies for you".
      await vi.waitFor(
        () => {
          expect(headers(shown)).toContain("Movies for you");
          const h = homeModel(viewing.state.get(), sourcesState.get(), model, undefined);
          expect(h.moviesTab).toBe("popular");
          expect(h.movies.map((m) => m.tmdbId)).toEqual(["103", "101", "102"]);
        },
        { timeout: 5000 },
      );

      // Neither adult movie was ever requested from TMDB or shown on Home.
      expect(tmdb.requested.map((r) => r.id)).not.toContain("666");
      expect(tmdb.requested.map((r) => r.id)).not.toContain("667");
      expect(shown.textContent).not.toContain("Not In Library");
      expect(shown.textContent).not.toContain("Adult Flagged");
      expect(shown.textContent).not.toContain("Adult Category");

      // Tapping the top recommended movie opens its Details route, and Details gets TMDB about.
      const topButton = buttonNamed(shown, "Storm Ridge");
      expect(topButton).toBeDefined();
      act(() => topButton!.click());
      expect(opened.at(-1)).toEqual({
        pathname: "/home/library/details",
        params: { kind: "movie", title: "movie:tmdb:103", requested: "" },
      });

      const topTitle = model.title("movie", "movie:tmdb:103");
      expect(topTitle).toBeDefined();
      const detail = await model.details(topTitle!);
      expect(detail.metadataFailed).toBe(false);
      expect(detail.value?.plot).toBe("TMDB overview for Storm Ridge");
      expect(detail.value?.directors).toEqual(["Film Director"]);

      // Language change requests Dutch names and updates displayed recommendations.
      await act(async () => {
        setLanguage({ locale: "nl-NL", formats: "nl-NL" });
      });
      await vi.waitFor(
        () => {
          const h = homeModel(viewing.state.get(), sourcesState.get(), model, undefined);
          expect(h.movies[0]?.title).toBe("Stormrug");
        },
        { timeout: 5000 },
      );
    } finally {
      resetLibraryMetadata();
      await tmdb.close();
    }
  });

  it("falls back to recently added movies without ratings and makes no TMDB calls when no key is set", async () => {
    const tmdb = await startTestTmdb([{ id: "101", name: "Harbour Lights", popularity: 90 }]);

    try {
      vi.stubEnv("EXPO_PUBLIC_TMDB_KEY", "");
      vi.stubEnv("EXPO_PUBLIC_TMDB_API", tmdb.url);

      const sourcesState = installSources(async () =>
        makeCatalogue([
          { id: "m1", name: "Older Movie (EN)", tmdbId: "101", addedAt: 1000, rating: 8.5 },
          { id: "m2", name: "Newer Movie (EN)", tmdbId: "102", addedAt: 3000, rating: 7.0 },
        ]),
      );

      const shown = renderHome();
      const model = library();
      expect(model.metadata).toBeUndefined();
      await vi.waitFor(() => expect(model.state.get().loading).toBe(false));
      await new Promise((r) => setTimeout(r, 50));

      const home = homeModel(viewing.state.get(), sourcesState.get(), model, undefined);
      expect(tmdb.requested).toEqual([]);
      expect(home.moviesTab).toBe("all");
      expect(home.metadataStatus).toBe("idle");
      expect(home.movies.map((m) => m.id)).toEqual(["m2", "m1"]);
      expect(home.movies.every((m) => m.rating === null)).toBe(true);
      expect(headers(shown)).toContain("Movies");
      expect(headers(shown)).not.toContain("Movies for you");
      expect(shown.textContent).not.toContain("TMDB isn't answering.");
    } finally {
      await tmdb.close();
    }
  });

  it("falls back honestly on TMDB failure, offers Try again, and recovers to Movies for you on retry", async () => {
    const tmdb = await startTestTmdb([
      { id: "201", name: "First Popular", popularity: 99 },
      { id: "202", name: "Newest Added", popularity: 10 },
    ]);

    tmdb.setMode("fail");

    try {
      let now = 1_793_700_100_000;

      const failFetch: typeof fetch = async (input, init) => {
        if (String(input).includes("127.0.0.1")) return fetch(input, init);
        throw new Error("Unexpected host");
      };

      const port = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
        fetch: failFetch,
        read: async () => null,
        write: async () => {},
        now: () => now,
      })!;

      setLibraryMetadata(port);

      const sourcesState = installSources(async () =>
        makeCatalogue([
          { id: "m1", name: "First Popular (EN)", tmdbId: "201", addedAt: 1000, rating: 8 },
          { id: "m2", name: "Newest Added (EN)", tmdbId: "202", addedAt: 5000, rating: 9 },
        ]),
      );

      const shown = renderHome();
      const model = library();
      await vi.waitFor(() => expect(model.state.get().loading).toBe(false));

      // Wait for metadataStore's retries to settle into failed state.
      await vi.waitFor(
        () => {
          expect(port.lookupState?.()).toBe("failed");
          expect(shown.textContent).toContain("TMDB isn't answering.");
        },
        { timeout: 10_000 },
      );

      // Home fell back to recently added without ratings, and didn't invalidate collections for status-only changes.
      const before = model.made("movie");
      const failedHome = homeModel(viewing.state.get(), sourcesState.get(), model, undefined);
      expect(failedHome.moviesTab).toBe("all");
      expect(failedHome.movies.map((m) => m.id)).toEqual(["m2", "m1"]);
      expect(failedHome.movies.every((m) => m.rating === null)).toBe(true);
      expect(model.made("movie")).toBe(before);

      // Recover TMDB and tap Try again on Home.
      tmdb.setMode("ok");
      const retry = buttonNamed(shown, "Try again");
      expect(retry).toBeDefined();
      act(() => retry!.click());

      await vi.waitFor(
        () => {
          expect(headers(shown)).toContain("Movies for you");
          expect(shown.textContent).not.toContain("TMDB isn't answering.");
          const h = homeModel(viewing.state.get(), sourcesState.get(), model, undefined);
          expect(h.moviesTab).toBe("popular");
          expect(h.movies.map((m) => m.tmdbId)).toEqual(["201", "202"]);
        },
        { timeout: 5000 },
      );
      now += 1;
    } finally {
      setLibraryMetadata(undefined);
      await tmdb.close();
    }
  }, 15_000);

  it("keeps cached recommendations when a later TMDB lookup fails and lets the viewer retry for new titles", async () => {
    const tmdb = await startTestTmdb([
      { id: "301", name: "Cached Hit", popularity: 80 },
      { id: "302", name: "New Arrival", popularity: 120 },
    ]);

    try {
      let cachedFile: Json = null;
      const now = 1_793_700_100_000;

      // First session populates and persists the cache for movie 301.
      const firstPort = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
        read: async () => structuredClone(cachedFile),
        write: async (data) => {
          cachedFile = structuredClone(data);
        },
        now: () => now,
      })!;

      firstPort.want?.([{ kind: "movie", tmdbId: "301", addedAt: 1000 }], "en");
      await vi.waitFor(() => expect(firstPort.lookupState?.()).toBe("ready"), { timeout: 5000 });
      await firstPort.close?.();
      expect(cachedFile).not.toBeNull();

      // Second session starts with TMDB failing, with both cached 301 and new 302 in the library.
      tmdb.setMode("fail");

      const secondPort = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
        read: async () => structuredClone(cachedFile),
        write: async (data) => {
          cachedFile = structuredClone(data);
        },
        now: () => now,
      })!;

      setLibraryMetadata(secondPort);

      const sourcesState = installSources(async () =>
        makeCatalogue([
          { id: "m1", name: "Cached Hit (EN)", tmdbId: "301", addedAt: 1000 },
          { id: "m2", name: "New Arrival (EN)", tmdbId: "302", addedAt: 2000 },
        ]),
      );

      const shown = renderHome();
      const model = library();
      await vi.waitFor(() => expect(model.state.get().loading).toBe(false));

      await vi.waitFor(
        () => {
          expect(secondPort.lookupState?.()).toBe("failed");
          expect(shown.textContent).toContain("TMDB isn't answering.");
        },
        { timeout: 10_000 },
      );

      // Cached recommendation 301 is preserved while 302 failed; Home does NOT drop to empty.
      expect(headers(shown)).toContain("Movies for you");
      const keptHome = homeModel(viewing.state.get(), sourcesState.get(), model, undefined);
      expect(keptHome.moviesTab).toBe("popular");
      expect(keptHome.movies.map((m) => m.tmdbId)).toEqual(["301"]);

      // Once TMDB recovers, Try again fetches 302 and promotes it to the top by popularity.
      tmdb.setMode("ok");
      const retry = buttonNamed(shown, "Try again");
      expect(retry).toBeDefined();
      act(() => retry!.click());

      await vi.waitFor(
        () => {
          const updated = homeModel(viewing.state.get(), sourcesState.get(), model, undefined);
          expect(updated.movies.map((m) => m.tmdbId)).toEqual(["302", "301"]);
          expect(shown.textContent).not.toContain("TMDB isn't answering.");
        },
        { timeout: 5000 },
      );
    } finally {
      setLibraryMetadata(undefined);
      await tmdb.close();
    }
  });

  it("reports a refused TMDB key without losing fallback movies", async () => {
    const tmdb = await startTestTmdb([{ id: "401", name: "Refused Movie", popularity: 50 }]);
    tmdb.setMode("refused");

    try {
      const port = createAndroidMetadata({
        key: "bad-key",
        api: tmdb.url,
        read: async () => null,
        write: async () => {},
      })!;

      setLibraryMetadata(port);

      installSources(async () =>
        makeCatalogue([{ id: "m1", name: "Refused Movie (EN)", tmdbId: "401", addedAt: 1000 }]),
      );

      const shown = renderHome();
      await vi.waitFor(
        () => {
          expect(port.lookupState?.()).toBe("refused");
          expect(shown.textContent).toContain("TMDB refused the key.");
        },
        { timeout: 5000 },
      );
      expect(headers(shown)).toContain("Movies");
      expect(shown.textContent).toContain("Refused Movie");
    } finally {
      setLibraryMetadata(undefined);
      await tmdb.close();
    }
  });

  it("skips adult titles in libraryModel.details() TMDB lookups", async () => {
    const about = vi.fn(async () => null);

    const model = libraryModel({
      language: () => "en",
      metadata: {
        revision: () => 0,
        subscribe: () => () => {},
        about,
      },
      sources: () => [
        {
          id: "source",
          label: "Test",
          reader: {},
          catalogue: async () =>
            makeCatalogue([
              { id: "a1", name: "Adult Title", tmdbId: "777", addedAt: 1000, adult: true },
            ]),
          details: async () => emptyDetails,
        },
      ],
    });

    await model.refresh();
    const adultTitle = model.made("movie").list("adult")[0]!;
    await model.details(adultTitle);
    expect(about).not.toHaveBeenCalled();
  });
});
