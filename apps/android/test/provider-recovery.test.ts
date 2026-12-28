import { setLanguage } from "@mrstreamer/core/i18n";
import { Window, type HTMLButtonElement } from "happy-dom";
import { act, createElement as h, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Reminder } from "../src/reminders/rules.ts";

// End-to-end Android provider registry recovery: real storage reader (`readJsonResult`),
// real `bootstrap/sources.ts` + `sourcesOwner`, real `reminders/runtime.ts` reconciliation guard,
// real `RootLayout` route guards and real `Connect` recovery UI with Downloads access and Retry.

const disk = vi.hoisted(() => ({
  files: new Map<string, string>(),
  dirs: new Set<string>(),
  refuseRead: new Set<string>(),
  refuseList: false,
}));

const sealed = vi.hoisted(() => ({
  entries: new Map<string, string>(),
  retainCalls: [] as (readonly string[])[],
}));

const nativeRemindersPort = vi.hoisted(() => ({
  list: vi.fn(),
  save: vi.fn(),
  cancel: vi.fn(),
  permission: vi.fn(),
  reconcile: vi.fn(),
  recover: vi.fn(),
  takeTap: vi.fn(async () => null),
  addListener: vi.fn(() => ({ remove: vi.fn() })),
}));

const nav = vi.hoisted(() => ({
  pushed: [] as string[],
  replaced: [] as string[],
  announced: [] as string[],
  downloadsRows: [] as { id: string; sourceId: string }[],
}));

vi.mock("expo-file-system", () => ({
  Paths: { document: "test-doc" },
  Directory: class {
    list() {
      if (disk.refuseList) throw new Error("EACCES");

      return [...disk.files.keys(), ...disk.dirs].map((name) => ({ name }));
    }
  },
  File: class {
    readonly name: string;
    constructor(_folder: string, name: string) {
      this.name = name;
    }
    get exists() {
      return disk.files.has(this.name);
    }
    textSync() {
      if (disk.refuseRead.has(this.name)) throw new Error("EACCES");
      const text = disk.files.get(this.name);

      if (text === undefined) throw new Error("ENOENT");

      return text;
    }
    create() {
      disk.files.set(this.name, "");
    }
    writeSync(text: string) {
      disk.files.set(this.name, text);
    }
    moveSync(target: { name: string }) {
      disk.files.set(target.name, this.textSync());
      disk.files.delete(this.name);
    }
  },
}));

vi.mock("expo", () => ({
  requireNativeModule: (name: string) => {
    if (name === "Credentials") {
      return {
        read: async (id: string) => sealed.entries.get(id) ?? null,
        mark: async () => "mark",
        write: async (id: string, secret: string) => (sealed.entries.set(id, secret), "mark"),
        remove: async (id: string) => void sealed.entries.delete(id),
        retain: async (ids: readonly string[]) => {
          sealed.retainCalls.push([...ids]);

          for (const id of sealed.entries.keys()) if (!ids.includes(id)) sealed.entries.delete(id);
        },
      };
    }

    throw new Error(`unexpected module ${name}`);
  },
}));

vi.mock("react-native", () => {
  const view = ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityRole,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityRole?: string;
  }) =>
    h(
      onPress ? "button" : accessibilityRole === "header" ? "h1" : "div",
      { onClick: onPress, "aria-label": accessibilityLabel },
      children,
    );

  return {
    View: view,
    Text: view,
    ScrollView: view,
    Pressable: view,
    TextInput: ({ accessibilityLabel, placeholder, value }: Record<string, string>) =>
      h("input", { "aria-label": accessibilityLabel, placeholder, value, readOnly: true }),
    StatusBar: () => null,
    AppState: { addEventListener: () => ({ remove: vi.fn() }) },
    BackHandler: { addEventListener: () => ({ remove: vi.fn() }) },
    Platform: { OS: "android", Version: 36 },
    PermissionsAndroid: {
      PERMISSIONS: { POST_NOTIFICATIONS: "notifications" },
      request: vi.fn(),
    },
    AccessibilityInfo: {
      announceForAccessibility: (text: string) => nav.announced.push(text),
    },
  };
});

vi.mock("@expo/vector-icons/MaterialIcons", () => ({ default: () => null }));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaView: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("expo-router", async () => {
  const { createElement: el, Fragment } = await import("react");

  const Stack = Object.assign(
    ({ children }: { children?: ReactNode }) => el(Fragment, null, children),
    {
      Screen: ({ name }: { name: string }) => el("span", { "data-route": name }),
      Protected: ({ guard, children }: { guard: boolean; children?: ReactNode }) =>
        guard ? el(Fragment, null, children) : null,
    },
  );

  return {
    Stack,
    DarkTheme: { colors: {} },
    ThemeProvider: ({ children }: { children?: ReactNode }) => el(Fragment, null, children),
    useRootNavigationState: () => ({ key: "root" }),
    router: {
      push: (href: string) => nav.pushed.push(href),
      replace: (href: string) => nav.replaced.push(href),
      dismissTo: vi.fn(),
      navigate: vi.fn(),
    },
  };
});

vi.mock("../src/ui/focus.ts", () => ({
  useKeyboardFocus: () => ({ focused: false, handlers: {} }),
}));

vi.mock("../src/preview/controls.tsx", () => ({
  ExploreEntry: () => h("button", { "data-explore": "true" }, "Explore app"),
  ProviderRequiredSheet: () => null,
}));

vi.mock("../src/reminders/native.ts", () => ({
  nativeReminders: () => nativeRemindersPort,
}));

vi.mock("../src/guide/runtime.ts", () => ({
  startGuide: vi.fn(async () => {}),
  guide: {
    listingRevision: { get: () => 1, subscribe: () => () => {} },
    getSnapshot: () => "stable",
    programmeAt: vi.fn(),
  },
}));

vi.mock("../src/downloads/runtime.ts", async () => {
  const { store } = await import("../src/platform/store.ts");

  return {
    startDownloads: () => () => {},
    downloads: () => ({
      state: store({ rows: nav.downloadsRows, error: null }),
      start: () => () => {},
    }),
  };
});

vi.mock("../src/home/index.ts", () => ({ startViewing: () => () => {} }));

vi.mock("../src/play-entry/runtime.ts", () => ({ startPlayEntries: () => () => {} }));

vi.mock("../src/player/instance.ts", async () => {
  const { store } = await import("../src/platform/store.ts");

  return { player: { state: store({ kind: "idle" }) } };
});

vi.mock("../src/player/mini-player.tsx", () => ({ MiniPlayer: () => null }));

const P1 = "xtream:1111111111111111";
const P2 = "m3u:2222222222222222";

const TWO_PROVIDERS = JSON.stringify({
  version: 1,
  sources: [
    { id: P1, kind: "xtream", label: "panel.example" },
    { id: P2, kind: "m3u", label: "playlist.example" },
  ],
});

const savedReminder: Reminder = {
  id: "rem-1",
  sourceId: P1,
  channelId: "ch-1",
  channelName: "News",
  start: Date.now() + 60_000,
  stop: Date.now() + 3_600_000,
  title: "Evening News",
  status: "scheduled",
  delivered: false,
  language: "en",
};

const window = new Window();

Object.assign(globalThis, { window, document: window.document });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const reactDomClient = "react-dom/client";

const { createRoot } = (await import(reactDomClient)) as {
  createRoot(container: ReturnType<typeof window.document.createElement>): {
    render(node: ReactNode): void;
    unmount(): void;
  };
};

let container: ReturnType<typeof window.document.createElement> | null = null;
let root: ReturnType<typeof createRoot> | null = null;

function seedSavedState() {
  disk.files.clear();
  disk.dirs.clear();
  disk.refuseRead.clear();
  disk.refuseList = false;
  sealed.entries.clear();
  sealed.retainCalls.length = 0;
  nav.pushed.length = 0;
  nav.replaced.length = 0;
  nav.announced.length = 0;
  nav.downloadsRows = [{ id: "copy-1", sourceId: P1 }];

  disk.files.set("sources.json", TWO_PROVIDERS);
  sealed.entries.set(
    P1,
    JSON.stringify({
      kind: "xtream",
      server: "http://panel.invalid",
      username: "viewer",
      password: "secret",
    }),
  );
  sealed.entries.set(P2, JSON.stringify({ kind: "m3u", link: "http://playlist.invalid/list.m3u" }));

  nativeRemindersPort.list.mockResolvedValue(JSON.stringify([savedReminder]));
  nativeRemindersPort.permission.mockResolvedValue({ missing: "", canOpen: false });
  nativeRemindersPort.reconcile.mockResolvedValue(undefined);
  nativeRemindersPort.recover.mockResolvedValue(undefined);
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  setLanguage({ locale: "en-US", formats: "en-US" });
  seedSavedState();
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  window.document.body.innerHTML = "";
  container = null;
});

function mount(node: ReactNode) {
  container = window.document.createElement("div");
  window.document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(node));

  return container;
}

describe("platform storage readJsonResult", () => {
  it("distinguishes missing, valid committed, inaccessible, corrupt, newer and uncommitted .next files", async () => {
    const { readJsonResult, writeJson } = await import("../src/platform/storage.ts");
    const { decodeRegistry } = await import("../src/connect/sources.ts");
    const read = () => readJsonResult("sources.json", decodeRegistry, () => "unreadable");

    disk.files.clear();
    expect(read()).toEqual({ kind: "missing" });

    // Committed write succeeds and ignores a stale `.next` left beside it.
    writeJson("sources.json", JSON.parse(TWO_PROVIDERS));
    disk.files.set("sources.json.next", JSON.stringify({ version: 1, sources: [] }));
    expect(read()).toMatchObject({
      kind: "read",
      value: { version: 1, sources: [{ id: P1 }, { id: P2 }] },
    });

    // Refused read on committed file never falls back to `.next`.
    disk.refuseRead.add("sources.json");
    expect(read()).toEqual({ kind: "unreadable", error: "unreadable" });
    disk.refuseRead.delete("sources.json");

    // Corrupt JSON and literal `null` are unreadable, never missing.
    disk.files.set("sources.json", "{ corrupt");
    expect(read()).toEqual({ kind: "unreadable", error: "unreadable" });
    disk.files.set("sources.json", "null");
    expect(read()).toEqual({ kind: "unreadable", error: "unreadable" });

    // Newer version is reported distinctly.
    disk.files.set("sources.json", JSON.stringify({ version: 2, sources: [] }));
    expect(read()).toEqual({ kind: "newer", error: "newer" });

    // Orphaned `.next` without committed file is unreadable, never missing or promoted.
    disk.files.delete("sources.json");
    expect(read()).toEqual({ kind: "unreadable", error: "unreadable" });

    // A directory at the registry path or an unreadable parent folder is unreadable, never missing.
    disk.files.clear();
    disk.dirs.add("sources.json");
    expect(read()).toEqual({ kind: "unreadable", error: "unreadable" });
    disk.dirs.clear();
    disk.refuseList = true;
    expect(read()).toEqual({ kind: "unreadable", error: "unreadable" });
    disk.refuseList = false;
  });
});

describe("Android provider recovery integration", () => {
  it.each([
    {
      label: "inaccessible registry",
      reason: "unreadable" as const,
      corrupt: () => {
        disk.refuseRead.add("sources.json");
      },
      recover: () => {
        disk.refuseRead.delete("sources.json");
      },
    },
    {
      label: "corrupt JSON",
      reason: "unreadable" as const,
      corrupt: () => {
        disk.files.set("sources.json", "{ damaged");
      },
      recover: () => {
        disk.files.set("sources.json", TWO_PROVIDERS);
      },
    },
    {
      label: "newer version",
      reason: "newer" as const,
      corrupt: () => {
        disk.files.set("sources.json", JSON.stringify({ version: 2 }));
      },
      recover: () => {
        disk.files.set("sources.json", TWO_PROVIDERS);
      },
    },
    {
      label: "stale temporary copy",
      reason: "unreadable" as const,
      corrupt: () => {
        disk.files.delete("sources.json");
        disk.files.set(
          "sources.json.next",
          JSON.stringify({
            version: 1,
            sources: [{ id: P1, kind: "xtream", label: "panel.example" }],
          }),
        );
      },
      recover: () => {
        disk.files.set("sources.json", TWO_PROVIDERS);
        disk.files.delete("sources.json.next");
      },
    },
  ])(
    "preserves bytes, credentials, reminders and offline copies on $label and recovers on Retry",
    async ({ reason, corrupt, recover }) => {
      // Stub fetch so restored sources settle cleanly without touching the network.
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () => new Response(JSON.stringify({ user_info: { auth: 0 } }), { status: 200 }),
        ),
      );

      try {
        corrupt();
        const filesBefore = new Map(disk.files);
        const sealedBefore = new Map(sealed.entries);

        const { sources } = await import("../src/bootstrap/sources.ts");
        const { refreshReminders } = await import("../src/reminders/runtime.ts");
        const { default: RootLayout } = await import("../src/app/_layout.tsx");
        const { default: Connect } = await import("../src/app/connect.tsx");

        await sources.restore();

        // 1. State is failed, bytes and credentials untouched, zero credential cleanup.
        expect(sources.state.get()).toEqual({ kind: "failed", reason });
        expect(disk.files).toEqual(filesBefore);
        expect(sealed.entries).toEqual(sealedBefore);
        expect(sealed.retainCalls).toEqual([]);

        // 2. Reminders do not reconcile/delete the saved reminder before recovery.
        await refreshReminders();
        expect(nativeRemindersPort.reconcile).not.toHaveBeenCalled();

        // 3. RootLayout keeps offline outside provider guards, keeps connect active, hides tabs.
        const rootEl = mount(h(RootLayout));

        const routes = () =>
          [...rootEl.querySelectorAll("[data-route]")].map((el) => el.getAttribute("data-route"));

        expect(routes()).toContain("offline");
        expect(routes()).toContain("connect");
        expect(routes()).not.toContain("(tabs)");

        // 4. Connect renders retryable error (not first-launch form) and keeps Downloads access.
        await act(async () => root?.unmount());
        root = null;
        const connectEl = mount(h(Connect));
        await vi.waitFor(async () => {
          await act(async () => {});
          expect(connectEl.querySelector('button[aria-label="Downloads"]')).not.toBeNull();
        });
        expect(connectEl.querySelector("h1")?.textContent).toBe("Providers unavailable");
        expect(connectEl.querySelector('[data-explore="true"]')).toBeNull();
        expect(connectEl.querySelector("input")).toBeNull();

        if (reason === "newer") expect(connectEl.textContent).toContain("newer version");
        else expect(connectEl.textContent).toContain("couldn't be read");

        // Downloads button routes to /offline so local copies remain accessible.
        await act(async () => {
          connectEl.querySelector<HTMLButtonElement>('button[aria-label="Downloads"]')?.click();
        });
        expect(nav.pushed).toContain("/offline");

        // Retrying while still broken keeps failure state, deduplicates rapid double-taps, and deletes nothing.
        await act(async () => {
          const retryButton = connectEl.querySelector<HTMLButtonElement>(
            'button[aria-label="Retry"]',
          );

          retryButton?.click();
          retryButton?.click();
        });
        expect(sources.state.get()).toEqual({ kind: "failed", reason });
        expect(nav.announced.length).toBe(1);
        expect(sealed.retainCalls).toEqual([]);
        expect(sealed.entries).toEqual(sealedBefore);

        // 5. Storage returns: Retry recovers both saved providers, and RootLayout admits (tabs).
        recover();
        await act(async () => {
          connectEl.querySelector<HTMLButtonElement>('button[aria-label="Retry"]')?.click();
        });
        const recovered = sources.state.get();
        expect(recovered.kind).toBe("ready");

        if (recovered.kind === "ready")
          expect(recovered.sources.map((source) => source.id)).toEqual([P1, P2]);
        expect(sealed.entries).toEqual(sealedBefore);
        expect(sealed.retainCalls).toEqual([[P1, P2]]);

        await act(async () => root?.unmount());
        root = null;
        const afterRoot = mount(h(RootLayout));

        const afterRoutes = [...afterRoot.querySelectorAll("[data-route]")].map((el) =>
          el.getAttribute("data-route"),
        );

        expect(afterRoutes).toContain("(tabs)");
        expect(afterRoutes).not.toContain("connect");

        // Reminders now reconcile with the recovered provider present (no removal patch).
        await refreshReminders();
        expect(nativeRemindersPort.reconcile).toHaveBeenCalled();

        for (const [raw] of nativeRemindersPort.reconcile.mock.calls) {
          const patches = JSON.parse(raw as string) as { id: string; status: string }[];
          expect(patches).toEqual([
            expect.objectContaining({ id: savedReminder.id, status: "scheduled" }),
          ]);
        }
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("follows normal first-launch behavior when the registry file is genuinely absent", async () => {
    disk.files.clear();
    sealed.entries.clear();
    nav.downloadsRows = [];

    const { sources } = await import("../src/bootstrap/sources.ts");
    const { default: Connect } = await import("../src/app/connect.tsx");

    await sources.restore();

    expect(sources.state.get()).toEqual({ kind: "ready", sources: [] });
    expect(sealed.retainCalls).toEqual([[]]);

    const connectEl = mount(h(Connect));
    expect(connectEl.querySelector("h1")?.textContent).toBe("Add provider");
    expect(connectEl.querySelectorAll("input")).toHaveLength(3);
    expect(connectEl.querySelector('[data-explore="true"]')).not.toBeNull();
  });
});
