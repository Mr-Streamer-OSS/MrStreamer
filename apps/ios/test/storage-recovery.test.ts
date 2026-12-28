import "./native-assets.ts";
import { createRoot, document, Event, type Root } from "./dom.ts";
import { background } from "./native-downloads.ts";
import { native } from "./native-files.ts";
import { nativePlayer } from "./native-player.ts";
import { setLanguage } from "@mrstreamer/core/i18n";
import { indexCatalogue } from "@mrstreamer/core/ondemand/catalogue";
import type { OnDemandCatalogue } from "@mrstreamer/core/provider";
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
  alerts: [] as { title: string; message?: string; buttons?: readonly string[] }[],
  appState: "active" as string,
  appListeners: [] as ((state: string) => void)[],
  downloadsReady: null as Promise<void> | null,
  sourceRev: 1,
}));

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.2.0" } } }));

vi.mock("expo-file-system", async () => {
  const actual = await import("./native-files.ts");

  class File extends actual.File {
    /** Every read goes through its bytes, `textSync` too. */
    override bytesSync() {
      if (scenario.refuseRead?.(this.path)) throw new Error("Operation not permitted");

      return super.bytesSync();
    }
  }

  class Directory extends actual.Directory {
    override list() {
      if (scenario.refuseList && this.path === actual.Paths.document.path) {
        throw new Error("Documents inaccessible");
      }

      return super
        .list()
        .map((entry) =>
          entry instanceof actual.Directory ? new Directory(entry.path) : new File(entry.path),
        );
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
      alert: (title: string, message?: string, buttons?: readonly { text?: string }[]) => {
        const entry: { title: string; message?: string; buttons?: readonly string[] } = { title };

        if (message !== undefined) entry.message = message;

        if (buttons !== undefined) entry.buttons = buttons.map((button) => button.text ?? "");
        scenario.alerts.push(entry);
      },
    },
    ActionSheetIOS: { showActionSheetWithOptions: () => undefined },
    AppState: {
      get currentState() {
        return scenario.appState;
      },
      addEventListener: (_event: string, listener: (state: string) => void) => {
        scenario.appListeners.push(listener);

        return {
          remove: () => {
            scenario.appListeners = scenario.appListeners.filter((each) => each !== listener);
          },
        };
      },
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
  connectDemoDownloads: (hooks?: { ready?: Promise<void> }) => {
    scenario.downloadsReady = hooks?.ready ?? null;
  },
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
  native.sync = null;
  setLanguage({ locale: "en-US", formats: "en-US" });
  scenario.refuseRead = null;
  scenario.refuseList = false;
  scenario.alerts = [];
  scenario.appState = "active";
  scenario.appListeners = [];
  scenario.downloadsReady = null;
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
  native.sync = null;
  setLanguage({ locale: "en-US", formats: "en-US" });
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

  it.each([
    ["null", null],
    ["an array", [validState]],
    ["text", "state"],
    ["a subscription without its server", { ...validState, subscription: { id: "a" } }],
    ["no recent channels", { ...validState, recent: undefined }],
    ["recent channels that aren't text", { ...validState, recentChannels: [1] }],
    ["a region that isn't text", { ...validState, region: 1 }],
  ])("refuses a state.json holding %s, at launch and in the registry", async (_what, saved) => {
    writeFileSync(docPath("state.json"), JSON.stringify(saved));
    vi.resetModules();
    const storage = await import("../src/storage.ts");
    const { loadRegistry } = await import("../src/subscriptions.ts");

    expect(storage.readState()).toEqual({ subscription: null, recent: [], region: null });
    expect(storage.stateStatus()).toEqual({ kind: "failed", reason: "unreadable" });
    expect(loadRegistry()).toEqual({ kind: "failed", reason: "corrupt" });
  });

  it.each([
    ["as this build writes it", validState],
    [
      "as beta 2 wrote it, with a field this build doesn't know",
      { subscription: validState.subscription, recent: ["10"], region: null, later: { kept: 1 } },
    ],
    ["with no subscription", { subscription: null, recent: [], region: null }],
  ])("reads state.json %s whole, at launch and in the registry", async (_what, saved) => {
    writeFileSync(docPath("state.json"), JSON.stringify(saved));
    vi.resetModules();
    const storage = await import("../src/storage.ts");
    const { loadRegistry } = await import("../src/subscriptions.ts");

    expect(storage.readState()).toEqual(saved);
    expect(loadRegistry()).toEqual({ kind: "absent", legacyState: saved });
  });

  it("never falls back past corrupt state.json and treats cut-short first-save .next as missing while refusing wrong-shape .next", async () => {
    writeFileSync(docPath("state.json"), "{corrupt primary");
    writeFileSync(docPath("state.json.next"), JSON.stringify(validState));

    vi.resetModules();
    const storage = await import("../src/storage.ts");
    storage.migrateRecentChannels();
    expect(readFileSync(docPath("state.json"), "utf8")).toBe("{corrupt primary");
    expect(() => storage.writeState((state) => ({ ...state, region: "DE" }))).toThrow();
    expect(readFileSync(docPath("state.json"), "utf8")).toBe("{corrupt primary");

    // Wrong-shape .next without primary is refused, not treated as empty.
    rmSync(docPath("state.json"));
    writeFileSync(docPath("state.json.next"), JSON.stringify({ region: 123 }));
    vi.resetModules();
    const storage2 = await import("../src/storage.ts");
    storage2.migrateRecentChannels();
    expect(existsSync(docPath("state.json"))).toBe(false);
    expect(() => storage2.writeState((state) => ({ ...state, region: "DE" }))).toThrow();

    // Truncated SyntaxError .next without primary is a cut-short first save and recovers cleanly.
    writeFileSync(docPath("state.json.next"), "{truncated");
    vi.resetModules();
    const storage3 = await import("../src/storage.ts");
    storage3.writeState((state) => ({ ...state, region: "FR" }));
    expect(JSON.parse(readFileSync(docPath("state.json"), "utf8"))).toMatchObject({ region: "FR" });
  });

  it("preserves beta 2 recent channels when recovering via retryState or writeState", async () => {
    const beta2 = {
      subscription: { id: "sub-a", server: "https://provider.example", username: "viewer" },
      recent: ["10", "11"],
      region: "Netherlands",
    };

    // Case 1: recover via retryState after launch migration was blocked.
    writeFileSync(docPath("state.json"), JSON.stringify(beta2));
    scenario.refuseRead = (path) => path.endsWith("/state.json");
    vi.resetModules();
    const storage1 = await import("../src/storage.ts");
    storage1.migrateRecentChannels();
    scenario.refuseRead = null;
    expect(storage1.retryState()).toBe(true);
    expect(storage1.readState().recentChannels).toEqual(["sub-a:10", "sub-a:11"]);
    expect(JSON.parse(readFileSync(docPath("state.json"), "utf8")).recentChannels).toEqual([
      "sub-a:10",
      "sub-a:11",
    ]);

    // Case 2: recover directly via rememberChannel/writeState without losing beta 2 recent.
    writeFileSync(docPath("state.json"), JSON.stringify(beta2));
    scenario.refuseRead = (path) => path.endsWith("/state.json");
    vi.resetModules();
    const storage2 = await import("../src/storage.ts");
    storage2.migrateRecentChannels();
    scenario.refuseRead = null;
    storage2.rememberChannel("sub-a:20");
    expect(JSON.parse(readFileSync(docPath("state.json"), "utf8")).recentChannels).toEqual([
      "sub-a:20",
      "sub-a:10",
      "sub-a:11",
    ]);

    // Case 3: initial beta 2 read succeeds, migration write fails, then rememberChannel preserves recent.
    writeFileSync(docPath("state.json"), JSON.stringify(beta2));
    vi.resetModules();
    const storage3 = await import("../src/storage.ts");
    native.sync = (op, path) => {
      if (op === "write" && path.endsWith("/state.json.next")) throw new Error("Disk full");
    };

    expect(() => storage3.migrateRecentChannels()).toThrow("Disk full");
    native.sync = null;
    storage3.rememberChannel("sub-a:30");
    expect(JSON.parse(readFileSync(docPath("state.json"), "utf8")).recentChannels).toEqual([
      "sub-a:30",
      "sub-a:10",
      "sub-a:11",
    ]);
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
            since: 1_700_000_000_000,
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

  it("rejects malformed nested viewing rows, series, and receiptEvents without crashing core", async () => {
    const payloads = [
      {
        ...validViewing,
        accounts: {
          "sub-a": {
            ...validViewing.accounts["sub-a"],
            rows: [{}],
          },
        },
      },
      {
        ...validViewing,
        receiptEvents: {
          "cmd-1": [{ account: "sub-a", sequence: 1, event: { type: "movie-marked" } }],
        },
      },
      {
        ...validViewing,
        receiptEvents: {
          "cmd-1": [
            {
              account: "sub-a",
              sequence: 1,
              event: {
                type: "episodes-marked",
                series: "s1",
                titles: [{}],
                watched: true,
                versions: [],
                listing: [],
              },
            },
          ],
        },
      },
    ];

    for (const payload of payloads) {
      const malformed = JSON.stringify(payload);
      writeFileSync(docPath("viewing.json"), malformed);
      vi.resetModules();
      const viewing = await import("../src/viewing.ts");

      expect(viewing.viewingStatus()).toEqual({ kind: "failed", reason: "unreadable" });
      await expect(
        viewing.setFavourite({ subscriptionId: "sub-a", id: "20" }, true),
      ).rejects.toThrow();
      expect(readFileSync(docPath("viewing.json"), "utf8")).toBe(malformed);
    }
  });

  it("refreshes screens immediately when auto-recovering through progressOf", async () => {
    writeFileSync(docPath("viewing.json"), JSON.stringify(validViewing));
    scenario.refuseRead = (path) => path.endsWith("/viewing.json");

    vi.resetModules();
    const viewing = await import("../src/viewing.ts");
    viewing.setViewingOwners(["sub-a"]);
    expect(viewing.viewingStatus()).toEqual({ kind: "failed", reason: "unreadable" });
    expect(viewing.currentViewing()).toBeNull();

    // Storage becomes readable; a read-only progressOf call triggers shared recovery + refresh.
    scenario.refuseRead = null;
    await viewing.progressOf({ movies: [{ subscriptionId: "sub-a", id: "m1" }] });
    await vi.waitFor(() => {
      expect(viewing.currentViewing()?.favourites).toEqual([{ subscriptionId: "sub-a", id: "10" }]);
    });
  });

  it("translates viewing storage refusal alerts in non-English locales", async () => {
    writeFileSync(docPath("viewing.json"), "{broken");

    vi.resetModules();
    const { setLanguage: setLang } = await import("@mrstreamer/core/i18n");
    setLang({ locale: "nl-NL", formats: "nl-NL" });
    const { starChannel } = await import("../src/favourites.ts");
    const channel = { ...sampleChannel, key: "sub-a:10" };

    scenario.catalogue = {
      kind: "ready",
      failing: [],
      library: {
        byKey: new Map([["sub-a:10", channel]]),
        labels: new Map([["sub-a", "Home"]]),
        placeOf: new Map([["sub-a:10", "NL"]]),
        channels: [channel],
        regions: [],
      },
    };

    starChannel(channel, true);
    await vi.waitFor(() => {
      expect(scenario.alerts).toHaveLength(1);
    });
    expect(scenario.alerts[0]).toEqual({
      title: "NOS Journaal kon niet worden toegevoegd",
      message: "Je kijkgeschiedenis kon niet worden gelezen. Er is niets gewijzigd.",
      buttons: ["Annuleren", "Opnieuw proberen"],
    });
  });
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

  it("fails eraseWatchlist when legacy watchlist.json is unreadable or newer", async () => {
    writeFileSync(docPath("watchlists.json"), JSON.stringify(validWatchlists));
    writeFileSync(docPath("watchlist.json"), JSON.stringify({ version: 2, entries: [] }));

    vi.resetModules();
    const watchlist = await import("../src/watchlist.ts");
    watchlist.setWatchlistOwners(["sub-a"]);
    expect(() => watchlist.eraseWatchlist("sub-a")).toThrow();
    expect(readFileSync(docPath("watchlists.json"), "utf8")).toBe(JSON.stringify(validWatchlists));
    expect(readFileSync(docPath("watchlist.json"), "utf8")).toBe(
      JSON.stringify({ version: 2, entries: [] }),
    );
  });

  it("replays catalogue alignment when retryWatchlist recovers and translates refusal messages", async () => {
    writeFileSync(docPath("watchlists.json"), JSON.stringify(validWatchlists));
    scenario.refuseRead = (path) => path.endsWith("/watchlists.json");

    vi.resetModules();
    const watchlist = await import("../src/watchlist.ts");
    const { inLanguage } = await import("../src/i18n/library.ts");
    const { appError, describeError } = await import("../src/errors.ts");

    watchlist.setWatchlistOwners(["sub-a"]);

    const catalogue: OnDemandCatalogue = {
      movieCategories: [],
      movies: [
        {
          id: "m1",
          name: "Paper Harbor (Director's Cut)",
          posterUrl: null,
          backdropUrl: null,
          rating: null,
          addedAt: 1_700_000_000_000,
          releaseDate: "2024-01-01",
          categoryIds: [],
          adult: false,
          container: "mp4",
          tmdbId: "101",
        },
      ],
      seriesCategories: [],
      series: [],
    };

    const index = indexCatalogue([{ subscriptionId: "sub-a", catalogue }], "en");
    watchlist.alignWatchlist(index, [{ subscriptionId: "sub-a", catalogue }]);

    // Verify localized refusal in non-English locale before recovery.
    const { setLanguage: setLang } = await import("@mrstreamer/core/i18n");
    setLang({ locale: "nl-NL", formats: "nl-NL" });
    let caught: unknown;

    try {
      watchlist.saveTitle(secondTitle);
    } catch (cause) {
      caught = cause;
    }

    expect(describeError(inLanguage(appError(caught)))).toBe(
      "Je kijklijst kon niet worden gelezen. Er is niets gewijzigd.",
    );

    // Recovering replays alignment against the cached catalogue index.
    scenario.refuseRead = null;
    expect(watchlist.retryWatchlist()).toBe(true);
    expect(watchlist.currentWatchlist().flat()[0]?.name).toBe("Paper Harbor (Director's Cut)");

    // Automatic recovery via saveTitle also replays cached catalogue alignment.
    writeFileSync(docPath("watchlists.json"), JSON.stringify(validWatchlists));
    scenario.refuseRead = (path) => path.endsWith("/watchlists.json");
    vi.resetModules();
    const watchlist2 = await import("../src/watchlist.ts");
    watchlist2.setWatchlistOwners(["sub-a"]);
    watchlist2.alignWatchlist(index, [{ subscriptionId: "sub-a", catalogue }]);
    scenario.refuseRead = null;
    watchlist2.saveTitle(secondTitle);
    expect(
      watchlist2
        .currentWatchlist()
        .flat()
        .map((entry) => entry.name),
    ).toContain("Paper Harbor (Director's Cut)");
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

  it("refuses malformed download items without folder ids, skips sweep when untrusted, and sweeps orphans when healthy", async () => {
    const copyFolder = seedExistingCopyFolder();
    const orphanFolder = join(docsDir(), "downloads", "d-orphan-1");
    mkdirSync(orphanFolder, { recursive: true });
    writeFileSync(join(orphanFolder, "media.mp4"), "orphan");

    // Malformed entry with no valid folder id must fail read and keep all folders intact.
    const malformed = JSON.stringify({ version: 1, items: [{}], forgetting: [] });
    writeFileSync(docPath("downloads.json"), malformed);

    vi.resetModules();
    const blocked = await import("../src/downloads.ts");
    blocked.startDownloads();
    expect(blocked.downloadsStorageStatus()).toEqual({ kind: "failed", reason: "unreadable" });
    expect((await blocked.eraseDownloads("sub-a", "demo-reset")).trusted).toBe(false);
    expect(existsSync(copyFolder)).toBe(true);
    expect(existsSync(orphanFolder)).toBe(true);

    // A valid entry beside an unidentified `{}` entry remains readable, but marks sweep untrusted
    // so existing unnamed folders stay intact.
    const mixedPayload = JSON.stringify({
      version: 1,
      items: [validDownloads.items[0], {}],
      forgetting: [],
    });

    writeFileSync(docPath("downloads.json"), mixedPayload);
    vi.resetModules();
    const mixed = await import("../src/downloads.ts");
    mixed.startDownloads();
    await scenario.downloadsReady;
    expect(mixed.downloadsStorageStatus()).toEqual({ kind: "ready" });
    expect(mixed.downloadList().items.map((item) => item.id)).toEqual([savedDownloadId]);
    expect(existsSync(copyFolder)).toBe(true);
    expect(existsSync(orphanFolder)).toBe(true);

    // When downloads.json is healthy, sweep deletes only the orphan folder while keeping named copies.
    writeFileSync(docPath("downloads.json"), JSON.stringify(validDownloads));
    vi.resetModules();
    const healthy = await import("../src/downloads.ts");
    healthy.startDownloads();
    await scenario.downloadsReady;
    expect(existsSync(orphanFolder)).toBe(false);
    expect(existsSync(join(copyFolder, "media.mp4"))).toBe(true);
  });

  it("retries downloads on foreground return and shows Unavailable in DownloadsLink while failed", async () => {
    writeFileSync(docPath("downloads.json"), JSON.stringify(validDownloads));
    scenario.refuseRead = (path) => path.endsWith("/downloads.json");

    vi.resetModules();
    const downloads = await import("../src/downloads.ts");
    const { DownloadsLink } = await import("../src/downloads-screen.tsx");

    downloads.startDownloads();
    const link = render(React.createElement(DownloadsLink, { onPress: () => undefined }));
    expect(link.textContent).toContain("Unavailable");
    expect(link.textContent).not.toContain("None");

    // Return to foreground once storage is readable again.
    scenario.refuseRead = null;
    React.act(() => {
      for (const listener of scenario.appListeners) listener("background");

      for (const listener of scenario.appListeners) listener("active");
    });

    expect(downloads.downloadsStorageStatus()).toEqual({ kind: "ready" });
    expect(downloads.downloadList().items.map((item) => item.id)).toEqual([savedDownloadId]);
  });
});

describe("files.ts readJsonResult and writeJson safety", () => {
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

    // Truncated SyntaxError .next with primary absent reads as missing (cut-short first save).
    writeFileSync(docPath("sample.json.next"), "{half");
    expect(readJsonResult("sample.json", decode, () => "unreadable" as const)).toEqual({
      kind: "missing",
    });

    // Wrong-shape or newer .next with primary absent still fails closed.
    writeFileSync(docPath("sample.json.next"), JSON.stringify({ version: 2 }));
    expect(readJsonResult("sample.json", decode, () => "unreadable" as const)).toEqual({
      kind: "newer",
      error: "newer",
    });

    // Corrupt primary never falls back to valid .next.
    writeFileSync(docPath("sample.json.next"), JSON.stringify({ version: 1, ok: true }));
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

  it("cleans up partial .next on failed first saves and promotes a sole valid .next before overwriting", async () => {
    vi.resetModules();
    const { isJsonObject, readJsonResult, writeJson } = await import("../src/files.ts");

    const decode = (raw: import("@mrstreamer/contracts/json").Json) =>
      isJsonObject(raw) && raw["version"] === 1
        ? { kind: "read" as const, value: raw }
        : { kind: "unreadable" as const, error: "unreadable" as const };

    // Failed first writeSync cleans up partial .next so retry succeeds cleanly.
    native.sync = (op, path) => {
      if (op === "write" && path.endsWith("/first.json.next")) throw new Error("Disk full");
    };

    expect(() => writeJson("first.json", { version: 1, step: 1 })).toThrow("Disk full");
    expect(existsSync(docPath("first.json.next"))).toBe(false);
    native.sync = null;
    expect(readJsonResult("first.json", decode, () => "unreadable" as const)).toEqual({
      kind: "missing",
    });

    // Failed first moveSync cleans up .next so retry succeeds cleanly.
    native.sync = (op, path) => {
      if (op === "move" && path.endsWith("/first.json.next")) throw new Error("Move failed");
    };

    expect(() => writeJson("first.json", { version: 1, step: 2 })).toThrow("Move failed");
    expect(existsSync(docPath("first.json.next"))).toBe(false);
    native.sync = null;
    writeJson("first.json", { version: 1, step: 2 });
    expect(readJsonResult("first.json", decode, () => "unreadable" as const)).toEqual({
      kind: "read",
      value: { version: 1, step: 2 },
    });

    // When a sole valid .next exists without a primary (after an interrupted move-after-delete),
    // a subsequent failed save promotes the sole valid .next to primary first so it survives!
    rmSync(docPath("first.json"));
    writeFileSync(docPath("first.json.next"), JSON.stringify({ version: 1, step: "sole" }));
    native.sync = (op, path) => {
      if (op === "write" && path.endsWith("/first.json.next")) throw new Error("Disk full");
    };

    expect(() => writeJson("first.json", { version: 1, step: "lost" })).toThrow("Disk full");
    native.sync = null;

    expect(existsSync(docPath("first.json"))).toBe(true);
    expect(readJsonResult("first.json", decode, () => "unreadable" as const)).toEqual({
      kind: "read",
      value: { version: 1, step: "sole" },
    });

    // When a sole `.next` cannot be read (I/O error, not SyntaxError), writeJson rethrows without
    // overwriting or deleting `.next`.
    rmSync(docPath("first.json"));
    const soleBytes = JSON.stringify({ version: 1, step: "locked-sole" });
    writeFileSync(docPath("first.json.next"), soleBytes);
    scenario.refuseRead = (path) => path.endsWith("/first.json.next");

    expect(() => writeJson("first.json", { version: 1, step: "overwrite" })).toThrow(
      "Operation not permitted",
    );
    scenario.refuseRead = null;

    expect(existsSync(docPath("first.json"))).toBe(false);
    expect(readFileSync(docPath("first.json.next"), "utf8")).toBe(soleBytes);
  });
});
