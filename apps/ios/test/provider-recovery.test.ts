import "./native-assets.ts";
import { background, type FixtureModules } from "./native-downloads.ts";
import { guideFixture } from "./native-guide.ts";
import { createRoot, document, Event } from "./dom.ts";
import { nativePlayer } from "./native-player.ts";
import { native } from "./native-files.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as React from "react";
import { afterAll, afterEach, aroundEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Roster } from "../src/account.ts";

// Provider registry recovery when subscriptions.json cannot be read, holds corrupt JSON, was
// written by a newer version, or sits beside a stale temporary copy. Runs the real subscriptions,
// account, startup, downloads, reminders, root layout and Connect modules over isolated fakes
// (native-files, in-memory Keychain, fake Xtream panels and happy-dom). Does not exercise a real
// iOS Keychain, Data Protection lock state or native UIKit navigation.

function newScenario() {
  const root = mkdtempSync(join(tmpdir(), "mrstreamer-ios-recovery-"));
  mkdirSync(join(root, "documents"));
  mkdirSync(join(root, "cache"));

  return {
    root,
    screens: [] as ReturnType<typeof createRoot>[],
    keychain: new Map<string, string>(),
    keychainWrites: [] as { readonly op: "set" | "delete"; readonly key: string }[],
    fileWrites: [] as { readonly op: "write" | "move"; readonly path: string }[],
    played: [] as string[],
    pushed: [] as string[],
    alerts: [] as string[],
    refuseRead: null as ((path: string) => boolean) | null,
    refuseList: false,
    hideExists: false,
  };
}

// An unmounted app can still finish a catalogue load and check its reminders. Even a late
// callback from a shared mock must read and write only the state of the app that started it.
const apps = new AsyncLocalStorage<ReturnType<typeof newScenario>>();

function active() {
  const state = apps.getStore();

  if (!state) throw new Error("No running test app");

  return state;
}

const host: { expo?: { modules?: FixtureModules } } = globalThis;
const expo = host.expo;

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.2.0" } } }));

vi.mock("expo-file-system", async () => {
  const actual = await import("./native-files.ts");

  class File extends actual.File {
    override get exists() {
      if (active().hideExists && this.path.endsWith("/subscriptions.json")) return false;

      return super.exists;
    }
  }

  class Directory extends actual.Directory {
    override create(options?: Parameters<typeof actual.Directory.prototype.create>[0]) {
      // Late catalogue saves must not recreate a removed test folder.
      if (!existsSync(active().root)) throw new Error("App directory removed");
      super.create(options);
    }

    override list() {
      if (active().refuseList && this.path === docs()) {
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
        return new Directory(active().root, "documents");
      },
      get cache() {
        return new Directory(active().root, "cache");
      },
      get availableDiskSpace() {
        return actual.Paths.availableDiskSpace;
      },
    },
  };
});

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 0,
  getItemAsync: async (key: string) => active().keychain.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    active().keychainWrites.push({ op: "set", key });
    active().keychain.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    active().keychainWrites.push({ op: "delete", key });
    active().keychain.delete(key);
  },
}));

vi.mock("expo-video", () => ({
  createVideoPlayer: () =>
    nativePlayer((source) => {
      active().played.push(source.uri);
    }),
}));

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

vi.mock("../src/telemetry/index.ts", () => ({
  noteAction: () => undefined,
  onTelemetryScreen: () => undefined,
  startTelemetry: () => undefined,
  statisticsChoice: () => null,
}));

vi.mock("../src/language.ts", () => ({}));

vi.mock("../src/startup-screen.tsx", async () => {
  const { createElement } = await import("react");

  return {
    holdLaunchScreen: () => undefined,
    StartupScreen: () => createElement("div", { "data-splash": "true" }),
  };
});

vi.mock("../src/watch.tsx", async () => {
  const { createElement } = await import("react");

  return { WatchLayer: () => createElement("div", { "data-watch": "true" }) };
});

vi.mock("../src/open-link.ts", () => ({ openLink: () => undefined }));

vi.mock("react-native-safe-area-context", async () => ({
  SafeAreaView: (await import("./react-native.ts")).reactNative.View,
}));

vi.mock("react-native", async () => {
  const { createElement, Fragment } = await import("react");
  const base = (await import("./react-native.ts")).reactNative;

  return {
    ...base,
    Alert: { alert: (title: string) => void active().alerts.push(title) },
    AppState: {
      currentState: "active",
      addEventListener: () => ({ remove: () => undefined }),
    },
    Animated: {
      View: base.View,
      Value: class {
        setValue() {}
      },
      timing: () => ({ start: () => undefined }),
    },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    SectionList: (props: {
      sections: readonly { key: string; data: readonly { id: string }[] }[];
      renderSectionHeader: (info: {
        section: { key: string; data: readonly { id: string }[] };
      }) => React.ReactNode;
      renderSectionFooter: (info: {
        section: { key: string; data: readonly { id: string }[] };
      }) => React.ReactNode;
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
  };
});

vi.mock("expo-router", async () => {
  const { createElement } = await import("react");

  const Stack = Object.assign(
    ({ children }: { children?: React.ReactNode }) => createElement("main", null, children),
    {
      Screen: ({ name }: { name: string }) => createElement("div", { "data-route": name }),
      Protected: ({ guard, children }: { guard: boolean; children?: React.ReactNode }) =>
        guard ? children : null,
    },
  );

  return {
    DarkTheme: { colors: {} },
    ThemeProvider: ({ children }: { children?: React.ReactNode }) => children,
    Stack,
    usePathname: () => "/",
    router: { push: (href: string) => active().pushed.push(href) },
  };
});

vi.stubGlobal("__DEV__", false);

const passThrough = globalThis.fetch;

vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);

  if (url.hostname === "image.example") {
    throw new TypeError("fetch failed");
  }

  return passThrough(input, init);
});

interface FakeProvider {
  readonly url: string;
  close(): Promise<void>;
}

const FAKE_PROVIDER = "../../desktop/test/fake-provider.ts";

const { startFakeProvider } = (await import(FAKE_PROVIDER)) as {
  startFakeProvider(options: {
    readonly username: string;
    readonly password: string;
    readonly channels: number;
    readonly titles: number;
    readonly second?: boolean;
  }): Promise<FakeProvider>;
};

const ONE = { username: "one", password: "one+Pw@1" };
const TWO = { username: "two", password: "two+Pw@2" };
const LEGACY_ID = "xtream-mbeta2";
const COPY_ID = "d-copy-1";
const REMINDER_ID = "rem-1";

let one: FakeProvider;
let two: FakeProvider;

beforeAll(async () => {
  [one, two] = await Promise.all([
    startFakeProvider({ ...ONE, channels: 20, titles: 10 }),
    startFakeProvider({ ...TWO, channels: 20, titles: 10, second: true }),
  ]);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await Promise.all([one.close(), two.close()]);
});

const docs = () => join(active().root, "documents");
const docPath = (name: string) => join(docs(), name);

async function until(ready: () => boolean, what = "condition") {
  for (let waited = 0; !ready(); waited += 10) {
    if (waited > 8_000) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

async function mount(element: React.ReactNode) {
  const container = document.createElement("div");
  const root = createRoot(container);
  active().screens.push(root);
  await React.act(async () => root.render(element));

  return container;
}

async function unmountScreen() {
  const screen = active().screens.pop();

  if (screen) await React.act(() => screen.unmount());
}

aroundEach(async (runTest) => {
  await background.forceQuit();
  background.reset();
  vi.stubGlobal("expo", { ...expo, modules: { ...expo?.modules, Guide: guideFixture().native } });
  const scenario = newScenario();
  native.sync = (operation, path) => {
    if (!path.startsWith(scenario.root)) return;

    if (operation === "text" && scenario.refuseRead?.(path)) {
      throw new Error("Permission denied");
    }

    if (operation === "write" || operation === "move") {
      scenario.fileWrites.push({ op: operation, path });
    }
  };

  try {
    await apps.run(scenario, runTest);
  } finally {
    native.sync = null;
    rmSync(scenario.root, { recursive: true, force: true });
  }
});

afterEach(async () => {
  try {
    while (active().screens.length) await unmountScreen();
  } finally {
    await background.forceQuit();
  }
});

/** Seeds two saved providers, a future reminder and a completed offline copy on disk + Keychain. */
function seedSavedState(options: { readonly legacyState: boolean }) {
  const scenario = active();

  const providerA = {
    id: "xtream-a",
    kind: "xtream" as const,
    server: one.url,
    username: ONE.username,
    name: "Living room",
  };

  const providerB = {
    id: "xtream-b",
    kind: "xtream" as const,
    server: two.url,
    username: TWO.username,
    name: "Cabin",
  };

  const registryBytes = JSON.stringify({
    version: 1,
    subscriptions: [providerA, providerB],
    retired: [],
    pendingSecrets: [],
    erasing: [],
  });

  writeFileSync(docPath("subscriptions.json"), registryBytes);
  scenario.keychain.set("index", JSON.stringify([providerA.id, providerB.id]));
  scenario.keychain.set(`s.${providerA.id}`, ONE.password);
  scenario.keychain.set(`s.${providerB.id}`, TWO.password);

  if (options.legacyState) {
    writeFileSync(
      docPath("state.json"),
      JSON.stringify({
        subscription: { id: LEGACY_ID, server: one.url, username: ONE.username },
        recent: ["1"],
        recentChannels: [`${providerA.id}:1`],
        region: null,
      }),
    );
  }

  const now = Date.now();

  const reminderBytes = JSON.stringify({
    version: 1,
    reminders: [
      {
        id: REMINDER_ID,
        subscriptionId: providerA.id,
        channel: "1",
        streams: ["1"],
        channelName: "Channel 1",
        adult: false,
        start: now + 60 * 60 * 1000,
        stop: now + 2 * 60 * 60 * 1000,
        set: "Evening News",
        title: "Evening News",
        state: { kind: "pending" },
      },
    ],
  });

  writeFileSync(docPath("reminders.json"), reminderBytes);

  const copyDir = join(docs(), "downloads", COPY_ID);
  mkdirSync(copyDir, { recursive: true });
  const mediaBytes = Buffer.from("offline-mp4-bytes");
  writeFileSync(join(copyDir, "media.mp4"), mediaBytes);

  const downloadBytes = JSON.stringify({
    version: 1,
    items: [
      {
        id: COPY_ID,
        subscriptionId: providerA.id,
        title: { kind: "movie", id: "101" },
        container: "mp4",
        about: {
          name: "Saved Film",
          episodeName: null,
          year: 2025,
          duration: 3600,
          originalLanguage: "en",
        },
        artwork: { poster: false, wide: false },
        state: "complete",
        size: mediaBytes.length,
        received: mediaBytes.length,
        restarted: false,
        addedAt: now - 10_000,
        completedAt: now - 5_000,
        progress: null,
      },
    ],
    forgetting: [],
  });

  const viewingBytes = JSON.stringify({
    version: 1,
    sequence: 0,
    receipts: [],
    imported: true,
    accounts: {},
    favouriteMembership: { version: 1, accounts: {} },
  });

  writeFileSync(docPath("viewing.json"), viewingBytes);

  writeFileSync(docPath("downloads.json"), downloadBytes);
  scenario.fileWrites.length = 0;
  scenario.keychainWrites.length = 0;

  return { providerA, providerB, registryBytes, reminderBytes, downloadBytes, viewingBytes };
}

/** Boots fresh app modules, mounts RootLayout and optionally Connect. */
async function launchApp() {
  vi.resetModules();
  const account = await import("../src/account.ts");
  const startup = await import("../src/startup.ts");
  const downloads = await import("../src/downloads.ts");
  const reminders = await import("../src/reminders.ts");
  const { default: RootLayout } = await import("../src/app/_layout.tsx");
  const { default: Connect } = await import("../src/app/connect.tsx");
  const { default: OfflineDownloads } = await import("../src/app/offline.tsx");

  const rootContainer = await mount(React.createElement(RootLayout));
  await until(() => startup.currentStartup().kind === "open", "startup to open");

  const mountConnect = () => mount(React.createElement(Connect));
  const mountOffline = () => mount(React.createElement(OfflineDownloads));

  return { account, startup, downloads, reminders, rootContainer, mountConnect, mountOffline };
}

describe("iOS provider registry recovery", () => {
  it.each([
    { mode: "refused-read", legacyState: true, expectedReason: "unreadable" },
    { mode: "refused-read", legacyState: false, expectedReason: "unreadable" },
    { mode: "hidden-exists-refused", legacyState: false, expectedReason: "unreadable" },
    { mode: "list-refused", legacyState: false, expectedReason: "unreadable" },
    { mode: "corrupt-json", legacyState: true, expectedReason: "corrupt" },
    { mode: "corrupt-json", legacyState: false, expectedReason: "corrupt" },
    { mode: "fractional-version", legacyState: false, expectedReason: "corrupt" },
    { mode: "newer-version", legacyState: true, expectedReason: "newer" },
    { mode: "newer-version", legacyState: false, expectedReason: "newer" },
    { mode: "stale-temp-with-refused-primary", legacyState: true, expectedReason: "unreadable" },
    { mode: "stale-temp-with-corrupt-primary", legacyState: false, expectedReason: "corrupt" },
    { mode: "corrupt-temp-only", legacyState: false, expectedReason: "corrupt" },
  ] as const)(
    "protects saved providers, credentials, reminders and local copies on $mode (legacyState=$legacyState) and recovers on retry",
    async ({ mode, legacyState, expectedReason }) => {
      const scenario = active();
      const seeded = seedSavedState({ legacyState });
      const stateBefore = legacyState ? readFileSync(docPath("state.json"), "utf8") : null;
      const keychainBefore = new Map(scenario.keychain);

      let expectedRegistryBytes: string | null = seeded.registryBytes;
      let expectedTempBytes: string | null = null;

      if (mode === "refused-read") {
        scenario.refuseRead = (path) => path.endsWith("/subscriptions.json");
      } else if (mode === "hidden-exists-refused") {
        scenario.hideExists = true;
        scenario.refuseRead = (path) => path.endsWith("/subscriptions.json");
      } else if (mode === "list-refused") {
        scenario.refuseList = true;
      } else if (mode === "corrupt-json") {
        expectedRegistryBytes = "{not valid json";
        writeFileSync(docPath("subscriptions.json"), expectedRegistryBytes);
      } else if (mode === "fractional-version") {
        expectedRegistryBytes = JSON.stringify({ version: 1.5, subscriptions: [] });
        writeFileSync(docPath("subscriptions.json"), expectedRegistryBytes);
      } else if (mode === "newer-version") {
        expectedRegistryBytes = JSON.stringify({ version: 2, subscriptions: [] });
        writeFileSync(docPath("subscriptions.json"), expectedRegistryBytes);
      } else if (mode === "stale-temp-with-refused-primary") {
        expectedTempBytes = JSON.stringify({
          version: 1,
          subscriptions: [],
          retired: [],
          pendingSecrets: [],
          erasing: [],
        });
        writeFileSync(docPath("subscriptions.json.next"), expectedTempBytes);
        scenario.refuseRead = (path) => path.endsWith("/subscriptions.json");
      } else if (mode === "stale-temp-with-corrupt-primary") {
        expectedRegistryBytes = "{truncated";
        expectedTempBytes = JSON.stringify({
          version: 1,
          subscriptions: [seeded.providerA],
          retired: [],
          pendingSecrets: [],
          erasing: [],
        });
        writeFileSync(docPath("subscriptions.json"), expectedRegistryBytes);
        writeFileSync(docPath("subscriptions.json.next"), expectedTempBytes);
      } else if (mode === "corrupt-temp-only") {
        rmSync(docPath("subscriptions.json"));
        expectedRegistryBytes = null;
        expectedTempBytes = "{partial temp";
        writeFileSync(docPath("subscriptions.json.next"), expectedTempBytes);
      }

      scenario.fileWrites.length = 0;
      scenario.keychainWrites.length = 0;

      const app = await launchApp();

      // Refusal state published and splash dismissed.
      const roster = app.account.currentRoster() as Roster;
      expect(roster).toEqual({ kind: "failed", reason: expectedReason, retrying: false });
      expect(app.account.members()).toEqual([]);

      // Running reminder check while refused must not delete saved reminders.
      await app.reminders.checkReminders();

      // Zero destructive writes or keychain mutations on refusal.
      expect(scenario.fileWrites).toEqual([]);
      expect(scenario.keychainWrites).toEqual([]);
      expect(new Map(scenario.keychain)).toEqual(keychainBefore);

      if (expectedRegistryBytes !== null) {
        expect(readFileSync(docPath("subscriptions.json"), "utf8")).toBe(expectedRegistryBytes);
      } else {
        expect(existsSync(docPath("subscriptions.json"))).toBe(false);
      }

      if (expectedTempBytes !== null) {
        expect(readFileSync(docPath("subscriptions.json.next"), "utf8")).toBe(expectedTempBytes);
      }

      if (legacyState) {
        expect(readFileSync(docPath("state.json"), "utf8")).toBe(stateBefore);
      } else {
        expect(existsSync(docPath("state.json"))).toBe(false);
      }

      expect(readFileSync(docPath("reminders.json"), "utf8")).toBe(seeded.reminderBytes);
      expect(readFileSync(docPath("downloads.json"), "utf8")).toBe(seeded.downloadBytes);

      // Mutations refuse without touching storage or Keychain.
      await expect(app.account.add({ server: one.url, ...ONE })).rejects.toThrow();
      await expect(app.account.startDemo()).resolves.toEqual({
        kind: "refused",
        reason: "registry-refused",
      });
      expect(scenario.fileWrites).toEqual([]);
      expect(scenario.keychainWrites).toEqual([]);

      // Offline downloads remain accessible and playable while refused, without claiming providers were removed.
      expect(app.downloads.downloadList().items.map((item) => item.id)).toEqual([COPY_ID]);
      const offline = await app.mountOffline();
      expect(offline.textContent).toContain("Saved Film");
      expect(offline.textContent).not.toContain("Provider removed, copy kept");
      await unmountScreen();

      app.downloads.playDownload(COPY_ID);
      await until(() => scenario.played.length === 1, "local copy playback");
      expect(scenario.played[0]).toContain(`${COPY_ID}/media.mp4`);

      // Root mounts the unauthenticated shell (with offline route + Watch), not tabs.
      expect(app.rootContainer.querySelector("[data-splash]")).toBeNull();
      expect(app.rootContainer.querySelector('[data-route="connect"]')).not.toBeNull();
      expect(app.rootContainer.querySelector('[data-route="offline"]')).not.toBeNull();
      expect(app.rootContainer.querySelector('[data-route="(tabs)"]')).toBeNull();

      // Connect shows the retryable error and Downloads access, not the onboarding form.
      const connect = await app.mountConnect();
      const recoveryError = connect.querySelector('[data-testid="connect-recovery-error"]');
      expect(recoveryError).not.toBeNull();

      if (expectedReason === "newer") {
        expect(recoveryError!.textContent).toContain("newer version");
      } else {
        expect(recoveryError!.textContent).toContain("Couldn't read your saved providers.");
      }

      expect(
        [...connect.querySelectorAll("button")].some((each) => each.textContent === "Add provider"),
      ).toBe(false);

      const downloadsButton = [...connect.querySelectorAll("button")].find((each) =>
        (each.textContent ?? "").includes("Downloads"),
      );

      expect(downloadsButton).toBeDefined();
      React.act(() => {
        downloadsButton!.dispatchEvent(new Event("click", { bubbles: true }));
      });
      expect(scenario.pushed).toContain("/offline");
      const retryButton = connect.querySelector('[data-testid="connect-recovery-retry"]');
      expect(retryButton).not.toBeNull();

      // A retry while storage is still broken keeps refusal state and writes nothing.
      await React.act(async () => {
        retryButton!.dispatchEvent(new Event("click", { bubbles: true }));
        await app.account.retryRestore();
      });
      expect(app.account.currentRoster()).toEqual({
        kind: "failed",
        reason: expectedReason,
        retrying: false,
      });
      expect(scenario.fileWrites).toEqual([]);
      expect(scenario.keychainWrites).toEqual([]);

      // Restore healthy storage and trigger retry through the button.
      scenario.refuseRead = null;
      scenario.refuseList = false;
      scenario.hideExists = false;

      if (
        mode !== "refused-read" &&
        mode !== "hidden-exists-refused" &&
        mode !== "list-refused" &&
        mode !== "stale-temp-with-refused-primary"
      ) {
        writeFileSync(docPath("subscriptions.json"), seeded.registryBytes);
      }

      await React.act(async () => {
        retryButton!.dispatchEvent(new Event("click", { bubbles: true }));
      });

      await React.act(async () => {
        await until(
          () =>
            app.account.currentRoster().kind === "ready" &&
            app.account.members().length === 2 &&
            app.account.members().every((member) => member.live.kind === "ready") &&
            app.account.currentCatalogue().kind === "ready",
          "both providers recovered and loaded",
        );
      });

      // Settle post-recovery reminder checks before leaving the test.
      await app.reminders.checkReminders();

      expect(app.account.members().map((member) => member.entry.id)).toEqual([
        seeded.providerA.id,
        seeded.providerB.id,
      ]);
      expect(app.rootContainer.querySelector('[data-route="(tabs)"]')).not.toBeNull();

      const savedReminders = JSON.parse(readFileSync(docPath("reminders.json"), "utf8")) as {
        readonly reminders: readonly { readonly id: string; readonly subscriptionId: string }[];
      };

      expect(savedReminders.reminders.map((each) => [each.id, each.subscriptionId])).toEqual([
        [REMINDER_ID, seeded.providerA.id],
      ]);
      expect(app.downloads.downloadList().items[0]).toMatchObject({
        id: COPY_ID,
        subscription: { id: seeded.providerA.id, name: "Living room" },
        status: { kind: "complete" },
      });
    },
  );

  it("follows normal first-launch behavior when registry and legacy state are genuinely absent", async () => {
    const scenario = active();
    scenario.keychain.set("index", JSON.stringify(["old-install-id"]));
    scenario.keychain.set("s.old-install-id", "stale-secret");

    const app = await launchApp();

    expect(app.account.currentRoster()).toEqual({ kind: "ready", members: [] });
    expect(scenario.keychain.size).toBe(0);
    expect(existsSync(docPath("state.json"))).toBe(true);
    expect(JSON.parse(readFileSync(docPath("subscriptions.json"), "utf8"))).toMatchObject({
      version: 1,
      subscriptions: [],
    });

    const connect = await app.mountConnect();
    expect(
      [...connect.querySelectorAll("button")].some((each) => each.textContent === "Add provider"),
    ).toBe(true);
  });

  it("preserves legacy beta 2 migration when subscriptions.json is genuinely absent", async () => {
    const scenario = active();
    writeFileSync(
      docPath("state.json"),
      JSON.stringify({
        subscription: { id: LEGACY_ID, server: one.url, username: ONE.username },
        recent: ["1"],
        region: null,
      }),
    );
    scenario.keychain.set("index", JSON.stringify([LEGACY_ID]));
    scenario.keychain.set(`s.${LEGACY_ID}`, ONE.password);

    const app = await launchApp();

    expect(app.account.currentRoster().kind).toBe("ready");
    expect(app.account.members().map((member) => member.entry.id)).toEqual([LEGACY_ID]);
    expect(scenario.keychain.get(`s.${LEGACY_ID}`)).toBe(ONE.password);
    expect(JSON.parse(readFileSync(docPath("subscriptions.json"), "utf8"))).toMatchObject({
      version: 1,
      subscriptions: [{ id: LEGACY_ID, kind: "xtream", server: one.url, username: ONE.username }],
    });
  });

  it("recovers a valid staged subscriptions.json.next left after primary deletion", async () => {
    const scenario = active();
    const seeded = seedSavedState({ legacyState: false });
    rmSync(docPath("subscriptions.json"));
    writeFileSync(docPath("subscriptions.json.next"), seeded.registryBytes);
    scenario.fileWrites.length = 0;
    scenario.keychainWrites.length = 0;

    const app = await launchApp();

    expect(app.account.currentRoster().kind).toBe("ready");
    expect(app.account.members().map((member) => member.entry.id)).toEqual([
      seeded.providerA.id,
      seeded.providerB.id,
    ]);
    expect(scenario.keychainWrites).toEqual([]);
  });

  it("refuses without clearing Keychain when legacy state.json is unreadable or malformed and subscriptions.json is absent", async () => {
    const scenario = active();
    writeFileSync(
      docPath("viewing.json"),
      JSON.stringify({
        version: 1,
        sequence: 0,
        receipts: [],
        imported: true,
        accounts: {},
        favouriteMembership: { version: 1, accounts: {} },
      }),
    );

    const legacyBytes = JSON.stringify({
      subscription: { id: LEGACY_ID, server: one.url, username: ONE.username },
      recent: ["1"],
      region: null,
    });

    writeFileSync(docPath("state.json"), legacyBytes);
    scenario.keychain.set("index", JSON.stringify([LEGACY_ID]));
    scenario.keychain.set(`s.${LEGACY_ID}`, ONE.password);
    scenario.refuseRead = (path) => path.endsWith("/state.json");
    scenario.fileWrites.length = 0;
    scenario.keychainWrites.length = 0;

    const app = await launchApp();

    expect(app.account.currentRoster()).toEqual({
      kind: "failed",
      reason: "unreadable",
      retrying: false,
    });
    expect(scenario.fileWrites).toEqual([]);
    expect(scenario.keychainWrites).toEqual([]);
    expect(scenario.keychain.get(`s.${LEGACY_ID}`)).toBe(ONE.password);
    expect(existsSync(docPath("subscriptions.json"))).toBe(false);

    // Valid JSON with an invalid State schema also refuses without clearing Keychain or writing an empty registry.
    scenario.refuseRead = null;
    writeFileSync(docPath("state.json"), JSON.stringify({ subscription: "damaged" }));
    await React.act(async () => {
      await app.account.retryRestore();
    });
    expect(app.account.currentRoster()).toEqual({
      kind: "failed",
      reason: "corrupt",
      retrying: false,
    });
    expect(scenario.fileWrites).toEqual([]);
    expect(scenario.keychainWrites).toEqual([]);
    expect(scenario.keychain.get(`s.${LEGACY_ID}`)).toBe(ONE.password);
    expect(existsSync(docPath("subscriptions.json"))).toBe(false);

    // Once state.json is valid and readable again, retry migrates the legacy subscription cleanly.
    writeFileSync(docPath("state.json"), legacyBytes);
    await React.act(async () => {
      await app.account.retryRestore();
    });

    expect(app.account.currentRoster().kind).toBe("ready");
    expect(app.account.members().map((member) => member.entry.id)).toEqual([LEGACY_ID]);
    expect(scenario.keychain.get(`s.${LEGACY_ID}`)).toBe(ONE.password);
  });
});
