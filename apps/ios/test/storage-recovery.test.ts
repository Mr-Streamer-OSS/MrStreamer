import "./native-assets.ts";
import { createRoot, document, Event, type Root } from "./dom.ts";
import { background } from "./native-downloads.ts";
import { native } from "./native-files.ts";
import { nativePlayer } from "./native-player.ts";
import type { Title, TitleDetails } from "@mrstreamer/contracts/ondemand";
import type { LiveChannel } from "@mrstreamer/contracts/library";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Catalogue, Member } from "../src/account.ts";

// Recovery for the four iOS JSON stores when their saved file in Documents cannot be read,
// holds corrupt JSON, fails schema validation, is written by a newer version, or sits beside a
// temporary `.next` file:
// - B021: state.json (storage.ts + Home)
// - B055: viewing.json (viewing.ts + FavouritesScreen)
// - B084: watchlists.json (watchlist.ts + WatchlistScreen)
// - B007: downloads.json (downloads.ts + DownloadsScreen)

const scenario = vi.hoisted(() => ({
  members: [] as Member[],
  catalogue: { kind: "loading" } as Catalogue,
  refuseRead: null as ((path: string) => boolean) | null,
  refuseList: false,
  alerts: [] as { title: string; message?: string }[],
  appState: "active" as string,
  sourceRev: 1,
}));

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.2.0" } } }));

vi.mock("expo-file-system", async () => {
  const actual = await import("./native-files.ts");

  class File extends actual.File {
    override textSync() {
      if (scenario.refuseRead?.(this.path)) throw new Error("Operation not permitted");

      return super.textSync();
    }
  }

  class Directory extends actual.Directory {
    override list() {
      if (scenario.refuseList && this.path === actual.Paths.document.path) {
        throw new Error("Documents inaccessible");
      }

      return super.list();
    }
  }

  return {
    ...actual,
    File,
    Directory,
    Paths: {
      get document() {
        return new Directory(actual.Paths.document.path);
      },
      get cache() {
        return new Directory(actual.Paths.cache.path);
      },
      get availableDiskSpace() {
        return actual.Paths.availableDiskSpace;
      },
    },
  };
});

vi.mock("react-native", async () => {
  const { createElement, Fragment } = await import("react");
  const { box, reactNative } = await import("./react-native.ts");

  type Section = { key: string; data: readonly { id: string }[] };

  return {
    ...reactNative,
    SectionList: (props: {
      sections: readonly Section[];
      renderSectionHeader: (info: { section: Section }) => React.ReactNode;
      renderSectionFooter: (info: { section: Section }) => React.ReactNode;
      renderItem: (info: { item: { id: string } }) => React.ReactNode;
      ListEmptyComponent?: React.ReactNode;
      ListFooterComponent?: React.ReactNode;
    }) =>
      createElement(
        "div",
        null,
        props.sections.length === 0 ? props.ListEmptyComponent : null,
        props.sections.map((section) =>
          createElement(
            Fragment,
            { key: section.key },
            props.renderSectionHeader({ section }),
            section.data.map((item) =>
              createElement(Fragment, { key: item.id }, props.renderItem({ item })),
            ),
            props.renderSectionFooter({ section }),
          ),
        ),
        props.ListFooterComponent,
      ),
    Animated: {
      View: box,
      Value: class {
        setValue() {}
      },
      timing: () => ({ start: () => undefined }),
    },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    Alert: {
      alert: (title: string, message?: string) => {
        scenario.alerts.push(message === undefined ? { title } : { title, message });
      },
    },
    ActionSheetIOS: { showActionSheetWithOptions: () => undefined },
    AppState: {
      get currentState() {
        return scenario.appState;
      },
      addEventListener: () => ({ remove: () => undefined }),
    },
  };
});

vi.mock("react-native-safe-area-context", async () => {
  const { createElement } = await import("react");

  return {
    SafeAreaView: ({ children }: { children?: React.ReactNode }) =>
      createElement("div", null, children),
  };
});

vi.mock("expo-symbols", () => ({ SymbolView: () => null }));

vi.mock("expo-glass-effect", async () => {
  const { createElement } = await import("react");

  return {
    GlassView: ({ children }: { children?: React.ReactNode }) =>
      createElement("div", null, children),
    isGlassEffectAPIAvailable: () => false,
    isLiquidGlassAvailable: () => false,
  };
});

vi.mock("expo-router", () => ({
  router: { push: () => undefined, navigate: () => undefined },
  useIsFocused: () => true,
}));

vi.mock("expo-video", () => ({
  VideoView: () => null,
  createVideoPlayer: () => nativePlayer(),
}));

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 0,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

vi.mock("../src/telemetry/index.ts", () => ({
  noteAction: () => undefined,
  onTelemetryScreen: () => undefined,
  startTelemetry: () => undefined,
}));

vi.mock("../src/account.ts", () => ({
  useRoster: () => ({ kind: "ready", members: scenario.members }),
  currentRoster: () => ({ kind: "ready", members: scenario.members }),
  onRoster: () => () => undefined,
  members: () => scenario.members,
  useCatalogue: () => scenario.catalogue,
  currentCatalogue: () => scenario.catalogue,
  onCatalogue: () => () => undefined,
  playChannel: () => undefined,
  retry: () => undefined,
  retryChannels: () => undefined,
  bindDownloadSource: async () => undefined,
  connectDemoDownloads: () => undefined,
  downloadGeneration: () => null,
  launchSignIns: async () => undefined,
  savable: () => true,
  unbindDownloads: () => undefined,
}));

vi.mock("../src/sources.ts", () => ({
  currentSource: () => ({
    revision: scenario.sourceRev,
    provider: {
      titleFile: async () => ({ url: "https://example.test/m.mp4", container: "mp4", headers: {} }),
    },
    login: [],
  }),
  sourceOf: () => ({
    revision: scenario.sourceRev,
    provider: {
      titleFile: async () => ({ url: "https://example.test/m.mp4", container: "mp4", headers: {} }),
    },
    login: [],
  }),
  onSignedIn: () => () => undefined,
}));

vi.mock("../src/titles.ts", () => ({
  useTitleLists: () => ({ kind: "loading" }),
  titleLists: () => ({ kind: "loading" }),
  titlesWorkedOut: () => true,
  useMetadataVersion: () => 0,
  useCollections: () => null,
  useHasTitles: () => false,
  named: <T>(value: T) => value,
  admitTitle: () => undefined,
  detailsOf: async (): Promise<TitleDetails> => ({
    kind: "movie",
    title: sampleTitle,
    originalTitle: null,
    releaseDate: "2024-01-01",
    duration: 5400,
    plot: null,
    directors: [],
    cast: [],
    backdropUrl: null,
    genres: [],
  }),
  episodesOf: async () => [],
  excludedTitle: () => false,
  listedIndex: async () => ({}),
  titleFile: async () => ({ url: "https://example.test/m.mp4", container: "mp4", headers: {} }),
  titleOf: () => sampleTitle,
}));

vi.mock("../src/playback.ts", async () => {
  const { store } = await import("../src/store.ts");

  const playbackState = store({
    phase: { kind: "idle" as const },
    closing: new Set<string>(),
    watch: false,
    pip: false,
    external: false,
    muted: true,
  });

  return {
    playbackState,
    usePlayback: () => playbackState.get(),
    channelStatus: () => null,
    openWatch: () => undefined,
    player: () => null,
    retry: () => undefined,
    setMuted: () => undefined,
    onAdmission: () => undefined,
    play: async () => undefined,
    playbackReaders: () => [],
    playingItem: () => null,
    progressSettled: async () => undefined,
    request: () => ({ stands: () => true }),
    stop: async () => undefined,
  };
});

vi.mock("../src/guide-ui.tsx", () => ({
  openSchedule: () => undefined,
  ProgrammeLines: () => null,
  programmePresentation: () => ({ line: null, next: null }),
  useGuideListings: () => ({ value: undefined, now: 0 }),
}));

vi.mock("../src/header.tsx", () => ({
  tabHref: (_tab: string, screen: string) => `/${screen}`,
}));

vi.mock("../src/loading.tsx", async () => {
  const { createElement, Fragment } = await import("react");

  return {
    Docked: ({ children }: { children?: React.ReactNode }) =>
      createElement(Fragment, null, children),
    Placeholder: () => null,
    Placeholders: () => null,
    libraryStatus: () => null,
    useDockInset: () => 0,
  };
});

vi.mock("../src/titles-ui.tsx", async () => {
  const { createElement } = await import("react");

  return {
    Artwork: () => null,
    PlaceholderShelf: () => null,
    Shelf: () => null,
    ShelfHead: ({ name }: { name: string }) => createElement("h2", null, name),
  };
});

vi.mock("../src/custom-lists-screen.tsx", () => ({
  Entry: () => null,
  openListSheet: () => undefined,
  why: (reason: string) => reason,
}));

const docsDir = () => join(native.root, "documents");
const docPath = (name: string) => join(docsDir(), name);

const sampleTitle: Title = {
  kind: "movie",
  subscriptionId: "sub-a",
  id: "m1",
  key: "movie:sub-a:m1",
  name: "Paper Harbor",
  title: "Paper Harbor",
  originalTitle: null,
  tags: [],
  year: 2024,
  posterUrl: null,
  backdropUrl: null,
  rating: null,
  genres: [],
  addedAt: 1_700_000_000_000,
  adult: false,
  tmdbId: "101",
  originalLanguage: "en",
  versions: [
    {
      subscriptionId: "sub-a",
      id: "m1",
      name: "Paper Harbor",
      container: "mp4",
      addedAt: 1_700_000_000_000,
      tags: [],
    },
  ],
};

const secondTitle: Title = {
  ...sampleTitle,
  id: "m2",
  key: "movie:sub-a:m2",
  name: "Lowland",
  title: "Lowland",
  tmdbId: "202",
  versions: [{ ...sampleTitle.versions[0]!, id: "m2", name: "Lowland" }],
};

const sampleChannel: LiveChannel = {
  subscriptionId: "sub-a",
  id: "10",
  name: "NL | NOS Journaal HD",
  title: "NOS Journaal",
  tags: [],
  number: 1,
  logoUrl: null,
  categoryIds: [],
  variants: [{ id: "10", name: "HD", quality: "hd", tags: [] }],
  catchupDays: null,
};

function clearDocs() {
  for (const entry of readdirSync(docsDir())) {
    rmSync(join(docsDir(), entry), { recursive: true, force: true });
  }
}

let mountedRoots: Root[] = [];

function render(element: React.ReactElement) {
  const container = document.createElement("div");
  const root = createRoot(container);
  mountedRoots.push(root);
  React.act(() => root.render(element));

  return container;
}

function clickButton(container: ReturnType<typeof document.createElement>, label: string) {
  const button = [...container.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label,
  );

  if (!button) throw new Error(`Button "${label}" not found in: ${container.textContent}`);
  React.act(() => {
    button.dispatchEvent(new Event("click", { bubbles: true }));
  });
}

beforeEach(() => {
  clearDocs();
  scenario.refuseRead = null;
  scenario.refuseList = false;
  scenario.alerts = [];
  scenario.appState = "active";
  scenario.members = [
    {
      entry: {
        id: "sub-a",
        kind: "xtream",
        server: "https://provider.example",
        username: "viewer",
        name: "Home",
      },
      label: "Home",
      account: null,
      needsSecret: false,
      live: { kind: "idle" },
      titles: { kind: "idle" },
    },
  ];
  scenario.catalogue = { kind: "loading" };
  background.reset();
});

afterEach(() => {
  for (const root of mountedRoots) React.act(() => root.unmount());
  mountedRoots = [];
  scenario.refuseRead = null;
  scenario.refuseList = false;
  clearDocs();
});

describe("B021: state.json strict read and recovery", () => {
  const validState = {
    subscription: { id: "sub-a", server: "https://provider.example", username: "viewer" },
    recent: ["10"],
    recentChannels: ["sub-a:10"],
    region: "Netherlands",
    titleVersions: { "sub-a": { "movie:101": "m1" } },
  };

  it.each([
    ["read-error", JSON.stringify(validState), true, "Couldn't read your saved state."],
    ["corrupt-json", "{broken state", false, "Couldn't read your saved state."],
    ["wrong-shape", JSON.stringify({ region: 123 }), false, "Couldn't read your saved state."],
    [
      "newer-version",
      JSON.stringify({ version: 2, recent: [], subscription: null, region: null }),
      false,
      "Your app state was saved by a newer version of Mr. Streamer.",
    ],
  ] as const)(
    "protects state.json on %s, surfaces error in Home, and recovers on Try again",
    async (_mode, initialBytes, lockRead, expectedHeadline) => {
      writeFileSync(docPath("state.json"), initialBytes);

      if (lockRead) scenario.refuseRead = (path) => path.endsWith("/state.json");

      vi.resetModules();
      const storage = await import("../src/storage.ts");
      const { default: Home } = await import("../src/app/(tabs)/(home)/index.tsx");

      // Launch migration must NOT overwrite state.json when unreadable/corrupt/newer.
      storage.migrateRecentChannels();
      expect(readFileSync(docPath("state.json"), "utf8")).toBe(initialBytes);

      // Direct writes refuse instead of overwriting with empty state.
      expect(() => storage.writeState((state) => ({ ...state, region: "Belgium" }))).toThrow();
      expect(readFileSync(docPath("state.json"), "utf8")).toBe(initialBytes);

      // Watching a channel must not wipe state.json.
      storage.rememberChannel("sub-a:99");
      expect(readFileSync(docPath("state.json"), "utf8")).toBe(initialBytes);

      // Home surfaces the error with a Try again action.
      const container = render(React.createElement(Home));
      expect(container.textContent).toContain(expectedHeadline);

      // Once state.json becomes readable again, Try again reloads the real saved state in-process.
      scenario.refuseRead = null;
      writeFileSync(docPath("state.json"), JSON.stringify(validState));
      clickButton(container, "Try again");

      expect(storage.readState()).toMatchObject({
        region: "Netherlands",
        recentChannels: ["sub-a:10"],
        titleVersions: { "sub-a": { "movie:101": "m1" } },
      });
      expect(container.textContent).not.toContain(expectedHeadline);

      // Writes work normally after recovery and preserve prior fields.
      React.act(() => storage.rememberChannel("sub-a:20"));
      expect(JSON.parse(readFileSync(docPath("state.json"), "utf8"))).toMatchObject({
        region: "Netherlands",
        recentChannels: ["sub-a:20", "sub-a:10"],
        titleVersions: { "sub-a": { "movie:101": "m1" } },
      });
    },
  );

  it("refuses orphaned corrupt state.json.next and never falls back past corrupt state.json", async () => {
    writeFileSync(docPath("state.json"), "{corrupt primary");
    writeFileSync(docPath("state.json.next"), JSON.stringify(validState));

    vi.resetModules();
    const storage = await import("../src/storage.ts");
    storage.migrateRecentChannels();
    expect(readFileSync(docPath("state.json"), "utf8")).toBe("{corrupt primary");
    expect(() => storage.writeState((state) => ({ ...state, region: "DE" }))).toThrow();
    expect(readFileSync(docPath("state.json"), "utf8")).toBe("{corrupt primary");

    // Orphaned corrupt .next without primary is also refused, not treated as empty.
    rmSync(docPath("state.json"));
    writeFileSync(docPath("state.json.next"), "{corrupt next");
    vi.resetModules();
    const storage2 = await import("../src/storage.ts");
    storage2.migrateRecentChannels();
    expect(existsSync(docPath("state.json"))).toBe(false);
    expect(readFileSync(docPath("state.json.next"), "utf8")).toBe("{corrupt next");
    expect(() => storage2.writeState((state) => ({ ...state, region: "DE" }))).toThrow();
  });
});

describe("B055: viewing.json strict read and recovery", () => {
  const validViewing = {
    version: 1,
    sequence: 3,
    receipts: ["cmd-1"],
    imported: true,
    accounts: {
      "sub-a": {
        state: { favourites: ["10"], recent: [] },
        sequence: 3,
        placed: { favourites: { "10": 1 }, recent: {} },
        rows: [
          {
            title: { kind: "movie", id: "m1" },
            position: 420,
            duration: 5400,
            at: 1_700_000_000_000,
            finished: false,
            hidden: false,
            removedAt: null,
          },
        ],
        removals: {},
        series: {},
        films: {},
      },
    },
    favouriteMembership: { version: 1, accounts: { "sub-a": [["10", "14"]] } },
  };

  it.each([
    ["read-error", JSON.stringify(validViewing), true, "Couldn't read your viewing history."],
    ["corrupt-json", "{broken viewing", false, "Couldn't read your viewing history."],
    [
      "wrong-shape",
      JSON.stringify({ version: 1, accounts: "nope" }),
      false,
      "Couldn't read your viewing history.",
    ],
    [
      "newer-version",
      JSON.stringify({ version: 2, accounts: {} }),
      false,
      "Your viewing history was saved by a newer version of Mr. Streamer.",
    ],
  ] as const)(
    "protects viewing.json on %s, surfaces error in Favourites, and reloads on Try again",
    async (_mode, initialBytes, lockRead, expectedHeadline) => {
      writeFileSync(docPath("viewing.json"), initialBytes);

      if (lockRead) scenario.refuseRead = (path) => path.endsWith("/viewing.json");

      vi.resetModules();
      const viewing = await import("../src/viewing.ts");
      const { FavouritesScreen } = await import("../src/favourites-screen.tsx");

      viewing.setViewingOwners(["sub-a"]);
      viewing.setViewingChannels(new Map([["sub-a:10", sampleChannel]]));

      // Mutations must reject without touching viewing.json.
      await expect(
        viewing.setFavourite({ subscriptionId: "sub-a", id: "20" }, true),
      ).rejects.toThrow();
      await expect(
        viewing.recordProgress({ kind: "movie", subscriptionId: "sub-a", id: "m2" }, 60, 600, 100),
      ).rejects.toThrow();
      await expect(viewing.eraseViewing("sub-a")).rejects.toThrow();
      expect(viewing.viewingHolds("sub-a")).toBe(true);
      expect(readFileSync(docPath("viewing.json"), "utf8")).toBe(initialBytes);

      // FavouritesScreen surfaces the failure with Try again.
      const container = render(React.createElement(FavouritesScreen));
      expect(container.textContent).toContain(expectedHeadline);

      // Restore readability and retry in the same process.
      scenario.refuseRead = null;
      writeFileSync(docPath("viewing.json"), JSON.stringify(validViewing));
      clickButton(container, "Try again");
      await vi.waitFor(() => {
        expect(viewing.currentViewing()?.favourites).toEqual([
          { subscriptionId: "sub-a", id: "10" },
        ]);
      });
      expect(container.textContent).not.toContain(expectedHeadline);

      // A subsequent write merges onto the real saved record instead of wiping it.
      await React.act(async () => {
        await viewing.setFavourite({ subscriptionId: "sub-a", id: "20" }, true);
      });
      const written = JSON.parse(readFileSync(docPath("viewing.json"), "utf8"));
      expect(written.accounts["sub-a"].state.favourites).toEqual(["10", "20"]);
      expect(written.accounts["sub-a"].rows).toHaveLength(1);
    },
  );
});

describe("B084: watchlists.json strict read and recovery", () => {
  const validWatchlists = {
    version: 1,
    accounts: {
      "sub-a": [
        {
          kind: "movie",
          tmdbId: "101",
          versionIds: ["m1"],
          name: "Paper Harbor",
          year: 2024,
          adult: false,
          id: "saved-1",
          savedAt: 1_700_000_000_000,
          sequence: 1,
        },
      ],
    },
  };

  const staleLegacy = {
    version: 1,
    subscriptionId: "sub-a",
    entries: [
      {
        kind: "movie",
        tmdbId: "999",
        versionIds: ["stale"],
        name: "Stale Legacy Movie",
        year: 2020,
        adult: false,
        id: "legacy-1",
        savedAt: 1_600_000_000_000,
        sequence: 1,
      },
    ],
  };

  it.each([
    ["read-error", JSON.stringify(validWatchlists), true, "Couldn't read your watchlist."],
    ["corrupt-json", "{broken watchlist", false, "Couldn't read your watchlist."],
    [
      "wrong-shape",
      JSON.stringify({ version: 1, accounts: [] }),
      false,
      "Couldn't read your watchlist.",
    ],
    [
      "newer-version",
      JSON.stringify({ version: 2, accounts: {} }),
      false,
      "Your watchlist was saved by a newer version of Mr. Streamer.",
    ],
  ] as const)(
    "protects watchlists.json on %s, avoids stale legacy fallback, surfaces error, and recovers on Try again",
    async (_mode, initialBytes, lockRead, expectedHeadline) => {
      writeFileSync(docPath("watchlists.json"), initialBytes);
      writeFileSync(docPath("watchlist.json"), JSON.stringify(staleLegacy));

      if (lockRead) scenario.refuseRead = (path) => path.endsWith("/watchlists.json");

      vi.resetModules();
      const watchlist = await import("../src/watchlist.ts");
      const { WatchlistScreen } = await import("../src/watchlist-screen.tsx");

      watchlist.setWatchlistOwners(["sub-a"]);

      // Must NOT fall back to stale legacy watchlist.json.
      expect(watchlist.currentWatchlist()).toEqual([]);

      // Writes and erase refuse without touching watchlists.json or watchlist.json.
      expect(() => watchlist.saveTitle(secondTitle)).toThrow();
      expect(() => watchlist.eraseWatchlist("sub-a")).toThrow();
      expect(readFileSync(docPath("watchlists.json"), "utf8")).toBe(initialBytes);
      expect(readFileSync(docPath("watchlist.json"), "utf8")).toBe(JSON.stringify(staleLegacy));

      // WatchlistScreen surfaces the error with Try again.
      const container = render(React.createElement(WatchlistScreen));
      expect(container.textContent).toContain(expectedHeadline);

      // Once readable again, Try again loads the real saved entries in the same process.
      scenario.refuseRead = null;
      writeFileSync(docPath("watchlists.json"), JSON.stringify(validWatchlists));
      clickButton(container, "Try again");

      expect(
        watchlist
          .currentWatchlist()
          .flat()
          .map((entry) => entry.name),
      ).toEqual(["Paper Harbor"]);
      expect(container.textContent).not.toContain(expectedHeadline);

      // Subsequent save preserves previously saved entries.
      React.act(() => watchlist.saveTitle(secondTitle));
      const written = JSON.parse(readFileSync(docPath("watchlists.json"), "utf8"));
      expect(written.accounts["sub-a"].map((entry: { name: string }) => entry.name)).toEqual([
        "Paper Harbor",
        "Lowland",
      ]);
    },
  );

  it("still migrates legacy watchlist.json when watchlists.json is genuinely missing", async () => {
    writeFileSync(docPath("watchlist.json"), JSON.stringify(staleLegacy));

    vi.resetModules();
    const watchlist = await import("../src/watchlist.ts");
    watchlist.setWatchlistOwners(["sub-a"]);
    expect(
      watchlist
        .currentWatchlist()
        .flat()
        .map((entry) => entry.name),
    ).toEqual(["Stale Legacy Movie"]);
  });
});

describe("B007: downloads.json strict read and recovery", () => {
  const savedDownloadId = "d-existing-1";

  const validDownloads = {
    version: 1,
    items: [
      {
        id: savedDownloadId,
        subscriptionId: "sub-a",
        title: { kind: "movie", id: "m1" },
        container: "mp4",
        about: {
          name: "Paper Harbor",
          episodeName: null,
          year: 2024,
          tmdbId: "101",
          duration: 5400,
          originalLanguage: "en",
        },
        artwork: { poster: false, wide: false },
        state: "complete",
        size: 16,
        received: 16,
        restarted: false,
        addedAt: 1_700_000_000_000,
        completedAt: 1_700_000_010_000,
        progress: null,
      },
    ],
    forgetting: [],
  };

  function seedExistingCopyFolder() {
    const folder = join(docsDir(), "downloads", savedDownloadId);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "media.mp4"), "0123456789abcdef");

    return folder;
  }

  it.each([
    ["read-error", JSON.stringify(validDownloads), true, "Couldn't read your downloads."],
    ["corrupt-json", "{broken downloads", false, "Couldn't read your downloads."],
    [
      "wrong-shape",
      JSON.stringify({ version: 1, items: "bad", forgetting: [] }),
      false,
      "Couldn't read your downloads.",
    ],
    [
      "newer-version",
      JSON.stringify({ version: 2, items: [], forgetting: [] }),
      false,
      "Your downloads were saved by a newer version of Mr. Streamer.",
    ],
  ] as const)(
    "protects downloads.json and folders on %s, surfaces error in DownloadsScreen, and recovers on Try again",
    async (_mode, initialBytes, lockRead, expectedHeadline) => {
      const copyFolder = seedExistingCopyFolder();
      writeFileSync(docPath("downloads.json"), initialBytes);

      if (lockRead) scenario.refuseRead = (path) => path.endsWith("/downloads.json");

      vi.resetModules();
      const downloads = await import("../src/downloads.ts");
      const { DownloadsScreen } = await import("../src/downloads-screen.tsx");

      downloads.startDownloads();

      // Refuses adding a new download instead of overwriting downloads.json.
      await expect(
        downloads.addDownload({ kind: "movie", subscriptionId: "sub-a", id: "m2" }),
      ).rejects.toThrow();

      // Original downloads.json and existing download folder stay completely untouched.
      expect(readFileSync(docPath("downloads.json"), "utf8")).toBe(initialBytes);
      expect(existsSync(join(copyFolder, "media.mp4"))).toBe(true);

      // Erase reports untrusted when downloads.json couldn't be read.
      const erased = await downloads.eraseDownloads("sub-a", "demo-reset");
      expect(erased.trusted).toBe(false);

      // DownloadsScreen shows the error with Try again instead of "Nothing downloaded yet.".
      const container = render(React.createElement(DownloadsScreen));
      expect(container.textContent).toContain(expectedHeadline);
      expect(container.textContent).not.toContain("Nothing downloaded yet.");

      // Once readable again, Try again loads the real saved downloads and keeps folders intact.
      scenario.refuseRead = null;
      writeFileSync(docPath("downloads.json"), JSON.stringify(validDownloads));
      clickButton(container, "Try again");

      expect(downloads.downloadList().items.map((item) => item.id)).toEqual([savedDownloadId]);
      expect(container.textContent).toContain("Paper Harbor");
      expect(container.textContent).not.toContain(expectedHeadline);
      expect(existsSync(join(copyFolder, "media.mp4"))).toBe(true);

      // Adding a new download after recovery keeps the existing download intact.
      await React.act(async () => {
        await downloads.addDownload({ kind: "movie", subscriptionId: "sub-a", id: "m2" });
      });
      const written = JSON.parse(readFileSync(docPath("downloads.json"), "utf8"));
      expect(written.items.map((item: { id: string }) => item.id)).toContain(savedDownloadId);
      expect(written.items).toHaveLength(2);
      expect(existsSync(join(copyFolder, "media.mp4"))).toBe(true);
    },
  );
});

describe("files.ts readJsonResult", () => {
  it("distinguishes missing, read, unreadable directory/list errors, staged .next, and newer versions", async () => {
    vi.resetModules();
    const { isJsonObject, isNewerVersion, readJsonResult } = await import("../src/files.ts");

    const decode = (raw: import("@mrstreamer/contracts/json").Json) => {
      if (!isJsonObject(raw)) return { kind: "unreadable" as const, error: "unreadable" as const };

      if (isNewerVersion(raw)) return { kind: "newer" as const, error: "newer" as const };

      if (raw["version"] !== 1)
        return { kind: "unreadable" as const, error: "unreadable" as const };

      return { kind: "read" as const, value: raw };
    };

    // Genuinely missing.
    expect(readJsonResult("sample.json", decode, () => "unreadable" as const)).toEqual({
      kind: "missing",
    });

    // Inaccessible Documents folder never answers missing.
    scenario.refuseList = true;
    expect(readJsonResult("sample.json", decode, () => "unreadable" as const)).toEqual({
      kind: "unreadable",
      error: "unreadable",
    });
    scenario.refuseList = false;

    // Directory entry with target name reads as unreadable, never missing.
    mkdirSync(docPath("sample.json"));
    expect(readJsonResult("sample.json", decode, () => "unreadable" as const)).toEqual({
      kind: "unreadable",
      error: "unreadable",
    });
    rmSync(docPath("sample.json"), { recursive: true, force: true });

    // Staged valid .next recovers only when primary is confirmed absent.
    writeFileSync(docPath("sample.json.next"), JSON.stringify({ version: 1, ok: true }));
    expect(readJsonResult("sample.json", decode, () => "unreadable" as const)).toEqual({
      kind: "read",
      value: { version: 1, ok: true },
    });

    // Corrupt primary never falls back to valid .next.
    writeFileSync(docPath("sample.json"), "{broken");
    expect(readJsonResult("sample.json", decode, () => "unreadable" as const)).toEqual({
      kind: "unreadable",
      error: "unreadable",
    });

    // Newer integer version reports newer.
    writeFileSync(docPath("sample.json"), JSON.stringify({ version: 2 }));
    expect(readJsonResult("sample.json", decode, () => "unreadable" as const)).toEqual({
      kind: "newer",
      error: "newer",
    });
  });
});
