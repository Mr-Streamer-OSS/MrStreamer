import { createServer } from "node:http";
import { type } from "arktype";
import { Window, type HTMLElement } from "happy-dom";
import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Json } from "@mrstreamer/contracts/json";
import { setLanguage } from "@mrstreamer/core/i18n";
import type { MetadataFile } from "@mrstreamer/core/metadata/store";
import type { OnDemandCatalogue, ProviderDetails } from "@mrstreamer/core/provider";
import type { Sources } from "../src/connect/sources.ts";
import type { MetadataPort } from "../src/library/model.ts";
import type { NativePlayer } from "../src/player/native.ts";
import { store } from "../src/platform/store.ts";

// End-to-end Android Home recommendations tests: real library runtime, real androidMetadata port,
// core metadataStore + tmdb client against a local fake TMDB server, real homeModel and HomeScreen.

type Href = string | { pathname: string; params?: Record<string, string> };

const files = vi.hoisted(() => new Map<string, string>());
const bootstrap = vi.hoisted(() => ({ sources: {} }));
const opened = vi.hoisted(() => [] as Href[]);
const savedVersionsJson = vi.hoisted(() => ({ value: null as Json }));
const routeParams = vi.hoisted(() => ({ value: {} as Record<string, string> }));

vi.mock("expo", () => ({
  requireNativeModule: () => {
    throw new Error("native unavailable");
  },
}));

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
  useLocalSearchParams: () => routeParams.value,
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

vi.mock("../src/platform/storage.ts", () => ({
  readJson: (name: string) =>
    name === "library-versions.json" ? structuredClone(savedVersionsJson.value) : null,
  readJsonResult: <A, E>(
    name: string,
    decode: (raw: Json) => { readonly kind: string; readonly value?: A; readonly error?: E },
  ) => {
    if (name !== "library-versions.json" || savedVersionsJson.value === null)
      return { kind: "missing" };

    return decode(structuredClone(savedVersionsJson.value));
  },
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

vi.mock("../src/guide/hooks.ts", () => ({
  useAwake: () => true,
  useGuideStart: () => {},
  useListingRevision: () => 0,
}));

vi.mock("../src/guide/guide.ts", () => ({
  guide: { awake: { get: () => true }, listings: async () => new Map() },
}));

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
    FlatList: <Item>(p: {
      data?: readonly Item[];
      renderItem?: (info: { item: Item; index: number }) => ReactNode;
    }) =>
      h(
        "div",
        null,
        ...(p.data ?? []).map((item, index) => p.renderItem?.({ item, index }) ?? null),
      ),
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
      backdropUrl: null,
      releaseDate: null,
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

const { BrowseScreen } = await import("../src/library/screens.tsx");
const { intentRegistry } = await import("../src/library/intents.ts");
const { startEntries } = await import("../src/play-entry/entries.ts");
const { playerOwner } = await import("../src/player/player.ts");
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
  // The pauses between TMDB requests, retries and notices end as soon as nothing else is due.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.setTimerTickMode("nextTimerAsync");
  files.clear();
  opened.length = 0;
  savedVersionsJson.value = null;
  setLanguage({ locale: "en-US", formats: "en-US" });
  viewing.state.set({ kind: "ready", viewing: null, watchlist: [] });
  resetLibraryMetadata();
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  window.document.body.innerHTML = "";
  resetLibraryMetadata();
  vi.useRealTimers();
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
  }, 15_000);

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
      await vi.waitFor(() => {
        expect(model.state.get().loading).toBe(false);
        expect(headers(shown)).toContain("Movies");
      });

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

      const asked = Promise.withResolvers<void>();

      // Held until Home was seen asking.
      const failFetch: typeof fetch = async (input, init) => {
        await asked.promise;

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
      await vi.waitFor(() => {
        expect(model.state.get().loading).toBe(false);
        expect(port.lookupState?.()).toBe("fetching");
      });
      const before = model.made("movie");
      asked.resolve();

      // Wait for metadataStore's retries to settle into failed state.
      await vi.waitFor(
        () => {
          expect(port.lookupState?.()).toBe("failed");
          expect(shown.textContent).toContain("TMDB isn't answering.");
        },
        { timeout: 10_000 },
      );

      // Home fell back to recently added without ratings, and didn't invalidate collections for status-only changes.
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
    const reader = {};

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
          reader,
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

  it("opens an eligible readable version when the default or remembered provider lost its login", async () => {
    const tmdb = await startTestTmdb([{ id: "501", name: "Shared Film", popularity: 88 }]);

    try {
      const port = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
        read: async () => null,
        write: async () => {},
      })!;

      setLibraryMetadata(port);

      let firstSignedIn = true;

      const readerA = {
        onDemandCatalogue: async () =>
          makeCatalogue([{ id: "a-1", name: "Shared Film (EN)", tmdbId: "501", addedAt: 2000 }]),
        movieDetails: async () => emptyDetails,
        seriesDetails: async () => emptyDetails,
      };

      const readerB = {
        onDemandCatalogue: async () =>
          makeCatalogue([{ id: "b-1", name: "Shared Film (EN)", tmdbId: "501", addedAt: 1000 }]),
        movieDetails: async () => emptyDetails,
        seriesDetails: async () => emptyDetails,
      };

      const state = store<Sources>({
        kind: "ready",
        sources: [
          {
            id: "alpha",
            label: "Alpha",
            kind: "xtream",
            channels: { kind: "ready", rows: [] },
          },
          {
            id: "beta",
            label: "Beta",
            kind: "xtream",
            channels: { kind: "ready", rows: [] },
          },
        ],
      });

      Object.assign(bootstrap.sources, {
        state,
        onDemand: (id: string) =>
          id === "alpha" ? (firstSignedIn ? readerA : null) : id === "beta" ? readerB : null,
        retry: () => {},
      });

      const shown = renderHome();
      const model = library();

      await vi.waitFor(
        () => {
          expect(model.state.get().loading).toBe(false);
          expect(headers(shown)).toContain("Movies for you");
          expect(buttonNamed(shown, "Shared Film")).toBeDefined();
        },
        { timeout: 5000 },
      );

      // Both signed in, remembered beta is preserved (requested stays empty).
      savedVersionsJson.value = { "movie:tmdb:501": "beta:b-1" };
      act(() => buttonNamed(shown, "Shared Film")!.click());
      expect(opened.at(-1)).toEqual({
        pathname: "/home/library/details",
        params: { kind: "movie", title: "movie:tmdb:501", requested: "" },
      });

      // Alpha (default and now remembered) loses its login; tapping opens readable beta instead.
      firstSignedIn = false;
      savedVersionsJson.value = { "movie:tmdb:501": "alpha:a-1" };
      await act(async () => {
        await model.refresh();
      });
      act(() => buttonNamed(shown, "Shared Film")!.click());
      expect(opened.at(-1)).toEqual({
        pathname: "/home/library/details",
        params: { kind: "movie", title: "movie:tmdb:501", requested: "beta:b-1" },
      });
    } finally {
      setLibraryMetadata(undefined);
      await tmdb.close();
    }
  });

  it("reports failed renewal of a 160-day cached movie while keeping its recommendation retryable", async () => {
    const tmdb = await startTestTmdb([{ id: "601", name: "Aged Hit", popularity: 77 }]);
    tmdb.setMode("fail");

    try {
      const now = 1_793_700_100_000;
      const aged = now - 160 * 24 * 60 * 60_000;

      const staleCache: Json = {
        version: 1,
        entries: {
          "movie:601": {
            at: aged,
            genres: [18],
            language: "en",
            popularity: 77,
            rating: 8.1,
            votes: 300,
            collection: null,
            backdrop: null,
            names: { en: "Aged Hit" },
            original: "Aged Hit",
          },
        },
        services: null,
      };

      const port = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
        read: async () => structuredClone(staleCache),
        write: async () => {},
        now: () => now,
      })!;

      setLibraryMetadata(port);

      installSources(async () =>
        makeCatalogue([{ id: "m1", name: "Aged Hit (EN)", tmdbId: "601", addedAt: 1000 }]),
      );

      const shown = renderHome();
      await vi.waitFor(
        () => {
          expect(port.lookupState?.()).toBe("failed");
          expect(headers(shown)).toContain("Movies for you");
          expect(shown.textContent).toContain("TMDB isn't answering.");
        },
        { timeout: 10_000 },
      );

      tmdb.setMode("ok");
      act(() => buttonNamed(shown, "Try again")!.click());

      await vi.waitFor(
        () => {
          expect(port.lookupState?.()).toBe("ready");
          expect(shown.textContent).not.toContain("TMDB isn't answering.");
        },
        { timeout: 5000 },
      );
    } finally {
      setLibraryMetadata(undefined);
      await tmdb.close();
    }
  }, 15_000);

  it("does not block production Play admission on a stalled TMDB about lookup", async () => {
    const stalled = new Promise<null>(() => {});
    const about = vi.fn(() => stalled);
    const reader = {};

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
          reader,
          catalogue: async () =>
            makeCatalogue([{ id: "m1", name: "Fast Play", tmdbId: "801", addedAt: 1000 }]),
          details: async () => emptyDetails,
        },
      ],
    });

    await model.refresh();
    const title = model.made("movie").list("all")[0]!;
    const version = title.versions[0]!;
    const intents = intentRegistry();
    const admit = vi.fn(async () => true);

    const native: NativePlayer = {
      admit,
      pause: async () => true,
      resume: async () => true,
      seek: async () => true,
      setSpeed: async () => true,
      setQuality: async () => true,
      stop: async () => true,
      addListener: () => ({ remove() {} }),
    };

    const player = playerOwner(native, async () => ({
      url: "https://fixture.invalid/file",
      headers: {},
      format: "progressive",
      mode: "title",
      startMs: 0,
    }));

    const open = vi.fn();
    const refused = vi.fn();

    const stop = startEntries({
      starts: () => {},
      intents,
      player,
      library: () => model,
      open,
      refused,
      progress: async () => [],
      subscribe: () => () => {},
    });

    try {
      intents.state.get().play?.(
        {
          kind: "title",
          sourceId: "source",
          media: "movie",
          id: "m1",
          container: "mp4",
          title: title.title,
        },
        {
          kind: "movie",
          sourceId: "source",
          titleKey: title.key,
          titleId: title.id,
          version,
        },
      );

      await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1), { timeout: 2000 });
      expect(open).toHaveBeenCalledTimes(1);
      expect(refused).not.toHaveBeenCalled();
      expect(about).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("preserves recovered cached entries on retry after a transient read failure, keeps cached 404s ready on relaunch, and settles movie failures while series requests are held", async () => {
    const tmdb = await startTestTmdb([
      { id: "101", name: "Fresh Film", popularity: 90 },
      { id: "202", name: "Earlier Saved Film", popularity: 50 },
    ]);

    try {
      const now = 1_793_700_100_000;

      // 1) Transient cache read failure followed by recovery + retry must preserve movie 202.
      let diskFile: Json = {
        version: 1,
        entries: {
          "movie:202": {
            at: now - 10_000,
            genres: [18],
            language: "en",
            popularity: 50,
            rating: 7.9,
            votes: 250,
            collection: null,
            backdrop: null,
            names: { en: "Earlier Saved Film" },
            original: "Earlier Saved Film",
          },
        },
        services: null,
      };

      let failRead = true;

      const recoveringPort = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
        now: () => now,
        read: async () => {
          if (failRead) throw new Error("EIO transient");

          return structuredClone(diskFile);
        },
        write: async (next) => {
          diskFile = structuredClone(next);
        },
      })!;

      recoveringPort.want?.([{ kind: "movie", tmdbId: "101", addedAt: 2000 }], "en");
      await vi.waitFor(() => expect(recoveringPort.lookupState?.()).toBe("ready"), {
        timeout: 5000,
      });

      // Now TMDB goes down while storage recovers: retry must merge in-memory 101 with disk 202
      // without needing to refetch 101 from TMDB.
      tmdb.setMode("fail");
      failRead = false;
      recoveringPort.retry?.();
      await vi.waitFor(
        () => {
          expect(recoveringPort.facts?.get("movie", "202")).not.toBeNull();
          expect(recoveringPort.facts?.get("movie", "101")).not.toBeNull();
          expect(recoveringPort.lookupState?.()).toBe("ready");
        },
        { timeout: 5000 },
      );
      await recoveringPort.close?.();
      tmdb.setMode("ok");

      const parsedDisk = type({ entries: type({ "[string]": "unknown" }) })(diskFile);

      if (parsedDisk instanceof type.errors) throw new Error("Expected saved metadata file");
      expect(parsedDisk.entries["movie:202"]).toBeDefined();
      expect(parsedDisk.entries["movie:101"]).toBeDefined();

      // 2) A cached 404 (missing: true) stays ready across relaunch and remove/re-add.
      let missingDisk: Json = null;

      const firstMissing = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
        now: () => now,
        read: async () => structuredClone(missingDisk),
        write: async (next) => {
          missingDisk = structuredClone(next);
        },
      })!;

      firstMissing.want?.([{ kind: "movie", tmdbId: "40404", addedAt: 1000 }], "en");
      await vi.waitFor(() => expect(firstMissing.lookupState?.()).toBe("ready"), { timeout: 5000 });
      await firstMissing.close?.();

      let relaunchCalls = 0;

      const relaunched = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
        now: () => now,
        fetch: async (input, init) => {
          if (String(input).includes("/movie/40404")) relaunchCalls += 1;

          return fetch(input, init);
        },
        read: async () => structuredClone(missingDisk),
        write: async () => {},
      })!;

      relaunched.want?.([{ kind: "movie", tmdbId: "40404", addedAt: 1000 }], "en");
      await vi.waitFor(() => expect(relaunched.lookupState?.()).toBe("ready"), { timeout: 5000 });
      // Remove and re-add the same 404 movie: still stays ready without false failure.
      relaunched.want?.([], "en");
      relaunched.want?.([{ kind: "movie", tmdbId: "40404", addedAt: 1000 }], "en");
      await vi.waitFor(() => expect(relaunched.lookupState?.()).toBe("ready"), { timeout: 5000 });
      expect(relaunchCalls).toBe(0);
      await relaunched.close?.();

      // 3) Movie failure settles into "failed" even while a series lookup is held indefinitely.
      let releaseSeries!: () => void;

      const mixedPort = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
        now: () => now,
        fetch: async (input, init) => {
          const url = String(input);

          if (url.includes("/tv/")) {
            return new Promise<Response>((resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
                once: true,
              });
              releaseSeries = () => resolve(Response.json({ status_code: 34 }, { status: 404 }));
            });
          }

          return Response.json({ status_code: 11 }, { status: 500 });
        },
        read: async () => null,
        write: async () => {},
      })!;

      mixedPort.want?.(
        [
          { kind: "movie", tmdbId: "101", addedAt: 2000 },
          { kind: "tv", tmdbId: "700", addedAt: 3000 },
        ],
        "en",
      );

      await vi.waitFor(() => expect(mixedPort.lookupState?.()).toBe("failed"), { timeout: 8000 });
      // Identical demand while the series is still held preserves failed state.
      mixedPort.want?.(
        [
          { kind: "movie", tmdbId: "101", addedAt: 2000 },
          { kind: "tv", tmdbId: "700", addedAt: 3000 },
        ],
        "en",
      );
      expect(mixedPort.lookupState?.()).toBe("failed");
      releaseSeries?.();
      await mixedPort.close?.();

      // 3b) Non-TmdbError failures abandoned by core on try 1 also settle immediately while a
      // series request is held (malformed JSON is wrapped by tmdb() as retryable TmdbError).
      let releaseUnexpectedSeries!: () => void;
      let unexpectedMovieCalls = 0;

      const unexpectedPort = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
        now: () => now,
        fetch: async (input, init) => {
          const url = String(input);

          if (url.includes("/tv/")) {
            return new Promise<Response>((resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
                once: true,
              });
              releaseUnexpectedSeries = () =>
                resolve(Response.json({ status_code: 34 }, { status: 404 }));
            });
          }

          unexpectedMovieCalls += 1;

          return Object.defineProperty(new Response("", { status: 200 }), "status", {
            get() {
              throw new Error("unexpected response error");
            },
          });
        },
        read: async () => null,
        write: async () => {},
      })!;

      unexpectedPort.want?.(
        [
          { kind: "movie", tmdbId: "101", addedAt: 2000 },
          { kind: "tv", tmdbId: "701", addedAt: 3000 },
        ],
        "en",
      );

      await vi.waitFor(() => expect(unexpectedPort.lookupState?.()).toBe("failed"), {
        timeout: 2000,
      });
      expect(unexpectedMovieCalls).toBe(1);
      releaseUnexpectedSeries?.();
      await unexpectedPort.close?.();

      // 4) Switching back to a cached language clears failures from an earlier failed language.
      const langPort = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
        now: () => now,
        read: async () => null,
        write: async () => {},
      })!;

      langPort.want?.([{ kind: "movie", tmdbId: "101", addedAt: 2000 }], "en");
      await vi.waitFor(() => expect(langPort.lookupState?.()).toBe("ready"), { timeout: 5000 });

      tmdb.setMode("fail");
      langPort.want?.([{ kind: "movie", tmdbId: "101", addedAt: 2000 }], "nl");
      await vi.waitFor(() => expect(langPort.lookupState?.()).toBe("failed"), { timeout: 8000 });

      // Back to English: already cached, so lookupState must recover to ready without refetching.
      langPort.want?.([{ kind: "movie", tmdbId: "101", addedAt: 2000 }], "en");
      await vi.waitFor(() => expect(langPort.lookupState?.()).toBe("ready"), { timeout: 2000 });
      await langPort.close?.();
      tmdb.setMode("ok");
    } finally {
      await tmdb.close();
    }
  }, 20_000);

  it.each([
    { when: "the next run", again: (port: MetadataPort) => port.retry?.() },
    { when: "closing", again: (port: MetadataPort) => port.close?.() },
  ])(
    "saves a recovered cache at $when after the write that merged it failed",
    async ({ again }) => {
      const tmdb = await startTestTmdb([{ id: "101", name: "Fresh Film", popularity: 90 }]);

      try {
        const now = 1_793_700_100_000;
        const disk = { unreadable: true, full: true, failed: 0 };

        let file: MetadataFile = {
          version: 1,
          entries: { "movie:202": { at: now - 10_000, names: { en: "Earlier Saved Film" } } },
          services: { region: "NL", at: now - 10_000, movie: [], tv: [] },
        };

        const port = createAndroidMetadata({
          key: "test-key",
          api: tmdb.url,
          region: "NL",
          now: () => now,
          read: async () => {
            if (disk.unreadable) throw new Error("EIO transient");

            return structuredClone(file);
          },
          write: async (next) => {
            if (disk.full) {
              disk.failed += 1;
              throw new Error("ENOSPC");
            }

            file = structuredClone(next);
          },
        })!;

        port.want?.([{ kind: "movie", tmdbId: "101", addedAt: 2000 }], "en");
        await vi.waitFor(() => expect(port.facts?.get("movie", "101")).not.toBeNull());
        const asked = tmdb.requested.length;

        // The cache can be read again, but there is no room to write what it lacks.
        disk.unreadable = false;
        port.retry?.();
        await vi.waitFor(() => {
          expect(disk.failed).toBeGreaterThan(0);
          expect(port.facts?.get("movie", "202")).not.toBeNull();
          expect(port.lookupState?.()).toBe("ready");
        });
        expect(Object.keys(file.entries)).toEqual(["movie:202"]);

        disk.full = false;
        await again(port);
        await vi.waitFor(() =>
          expect(Object.keys(file.entries).toSorted()).toEqual(["movie:101", "movie:202"]),
        );
        // Kept from before, not asked again.
        expect(tmdb.requested).toHaveLength(asked);
        await port.close?.();
      } finally {
        await tmdb.close();
      }
    },
  );

  it("opens a readable version from the expanded Movies For you browse shelf when the default provider lost login", async () => {
    const tmdb = await startTestTmdb([
      { id: "502", name: "Browse Fallback Film", popularity: 91 },
      { id: "503", name: "FourK Remembered Film", popularity: 88 },
    ]);

    try {
      const port = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
        read: async () => null,
        write: async () => {},
      })!;

      setLibraryMetadata(port);

      const readerB = {
        onDemandCatalogue: async () =>
          makeCatalogue([
            { id: "b-2", name: "Browse Fallback Film (EN)", tmdbId: "502", addedAt: 1000 },
            { id: "b-3", name: "FourK Remembered Film (EN)", tmdbId: "503", addedAt: 1000 },
          ]),
        movieDetails: async () => emptyDetails,
        seriesDetails: async () => emptyDetails,
      };

      let alphaSignedIn = true;

      const readerA = {
        onDemandCatalogue: async () =>
          makeCatalogue([
            { id: "a-2", name: "Browse Fallback Film (EN)", tmdbId: "502", addedAt: 2000 },
            { id: "a-3", name: "FourK Remembered Film 4K (EN)", tmdbId: "503", addedAt: 2000 },
          ]),
        movieDetails: async () => emptyDetails,
        seriesDetails: async () => emptyDetails,
      };

      const state = store<Sources>({
        kind: "ready",
        sources: [
          { id: "alpha", label: "Alpha", kind: "xtream", channels: { kind: "ready", rows: [] } },
          { id: "beta", label: "Beta", kind: "xtream", channels: { kind: "ready", rows: [] } },
        ],
      });

      Object.assign(bootstrap.sources, {
        state,
        onDemand: (id: string) =>
          id === "alpha" ? (alphaSignedIn ? readerA : null) : id === "beta" ? readerB : null,
        retry: () => {},
      });

      const model = library();
      await vi.waitFor(() => expect(port.lookupState?.()).toBe("ready"), { timeout: 5000 });
      alphaSignedIn = false;
      savedVersionsJson.value = {
        "movie:tmdb:502": "alpha:a-2",
        "movie:tmdb:503": "beta:b-3",
      };
      await model.refresh();

      const container = window.document.createElement("div");
      window.document.body.append(container);
      root = createRoot(container);
      act(() => root?.render(createElement(BrowseScreen, { kind: "movie", model })));

      await vi.waitFor(() => expect(buttonNamed(container, "Browse Fallback Film")).toBeDefined(), {
        timeout: 5000,
      });
      act(() => buttonNamed(container, "Browse Fallback Film")!.click());
      expect(opened.at(-1)).toEqual({
        pathname: "/home/library/details",
        params: { kind: "movie", title: "movie:tmdb:502", requested: "beta:b-2" },
      });

      // On the 4K collection (requested = true), if the 4K version (alpha:a-3) lost login while
      // the remembered version (beta:b-3) is readable, BrowseScreen must NOT force alpha:a-3.
      routeParams.value = { tab: "4k" };
      act(() => root?.render(createElement(BrowseScreen, { kind: "movie", model })));
      await vi.waitFor(
        () => expect(buttonNamed(container, "FourK Remembered Film")).toBeDefined(),
        { timeout: 5000 },
      );
      act(() => buttonNamed(container, "FourK Remembered Film")!.click());
      expect(opened.at(-1)).toEqual({
        pathname: "/home/library/details",
        params: { kind: "movie", title: "movie:tmdb:503", requested: "" },
      });
    } finally {
      routeParams.value = {};
      setLibraryMetadata(undefined);
      await tmdb.close();
    }
  });

  it("withdraws removed source demand immediately and never overwrites an unreadable cache file", async () => {
    const wantedCalls: (readonly { readonly tmdbId: string }[])[] = [];
    let holdSlow!: () => void;

    let sourcesList = [
      {
        id: "removed",
        label: "Removed",
        reader: {},
        catalogue: async () =>
          makeCatalogue([{ id: "r1", name: "Gone Movie", tmdbId: "901", addedAt: 1000 }]),
        details: async () => emptyDetails,
      },
      {
        id: "slow",
        label: "Slow",
        reader: {},
        catalogue: async () =>
          makeCatalogue([{ id: "s1", name: "Kept Movie", tmdbId: "902", addedAt: 1000 }]),
        details: async () => emptyDetails,
      },
    ];

    const model = libraryModel({
      language: () => "en",
      metadata: {
        revision: () => 0,
        subscribe: () => () => {},
        about: async () => null,
        want: (titles) => wantedCalls.push(titles),
      },
      sources: () => sourcesList,
    });

    await model.refresh();
    await vi.waitFor(() => expect(wantedCalls.length).toBeGreaterThan(0));

    // Remove first source while second source's refresh hangs: removed source's tmdbId leaves demand immediately.
    sourcesList = [
      {
        ...sourcesList[1]!,
        catalogue: () =>
          new Promise<OnDemandCatalogue>((resolve) => {
            holdSlow = () =>
              resolve(
                makeCatalogue([{ id: "s1", name: "Kept Movie", tmdbId: "902", addedAt: 1000 }]),
              );
          }),
      },
    ];

    const pendingRefresh = model.refresh();
    expect(wantedCalls.at(-1)?.map((t) => t.tmdbId)).toEqual(["902"]);
    holdSlow();
    await pendingRefresh;
    model.dispose();

    // Unreadable cache file must never be overwritten by a subsequent save.
    const tmdb = await startTestTmdb([{ id: "903", name: "Fresh Film", popularity: 55 }]);

    try {
      let writes = 0;

      const port = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
        read: async () => {
          throw new Error("EIO unreadable cache");
        },
        write: async () => {
          writes += 1;
        },
      })!;

      port.want?.([{ kind: "movie", tmdbId: "903", addedAt: 1000 }], "en");
      await vi.waitFor(() => expect(port.lookupState?.()).toBe("ready"), { timeout: 5000 });
      await port.close?.();
      expect(writes).toBe(0);

      // Corrupt JSON in the cache file is rebuilt instead of permanently disabling caching.
      files.set("cache/tmdb.json", "{truncated-json");

      const rebuilt = createAndroidMetadata({
        key: "test-key",
        api: tmdb.url,
      })!;

      rebuilt.want?.([{ kind: "movie", tmdbId: "903", addedAt: 1000 }], "en");
      await vi.waitFor(() => expect(rebuilt.lookupState?.()).toBe("ready"), { timeout: 5000 });
      await rebuilt.close?.();
      expect(files.get("cache/tmdb.json")).toContain("Fresh Film");
    } finally {
      await tmdb.close();
    }
  });
});
