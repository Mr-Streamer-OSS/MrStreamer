import { Window, type HTMLElement } from "happy-dom";
import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLanguage } from "@mrstreamer/core/i18n";
import type { ConnectedSource } from "../src/connect/sources.ts";
import type { DownloadRow } from "../src/downloads/state.ts";

// Downloads over its real runtime and a fake native ledger: what its lists and sheets show as the
// ledger moves, and which rows draw again for it. Every row given to a list is drawn; how many of
// them React Native mounts at a time is its own.

/** The native ledger, as `Transfers.kt` keeps it. */
const native = vi.hoisted(() => ({
  rows: [] as import("../src/downloads/state.ts").DownloadRow[],
  free: 1e9,
  snapshot: vi.fn<() => Promise<string>>(),
  command: vi.fn<(id: string, action: string) => Promise<void>>(),
}));

/** The window's width, and each row's label every time it draws. */
const screen = vi.hoisted(() => ({ width: 412, drawn: [] as string[], clipped: [] as unknown[] }));

vi.mock("expo", () => ({
  requireNativeModule: () => ({
    restore: native.snapshot,
    snapshot: native.snapshot,
    command: native.command,
    blockSource: async () => {},
    filePath: async () => "",
  }),
}));

vi.mock("expo-router", () => ({
  useIsFocused: () => true,
  useSegments: () => ["(tabs)", "(live)", "downloads"],
  router: { push: vi.fn(), back: vi.fn(), navigate: vi.fn() },
}));

vi.mock("../src/bootstrap/sources.ts", async () => {
  const { store } = await import("../src/platform/store.ts");

  return { sources: { state: store({ kind: "loading" }) } };
});

vi.mock("../src/player/instance.ts", () => ({
  player: {
    state: { get: () => ({ kind: "idle" }), subscribe: () => () => {} },
    release: async () => [],
  },
}));

vi.mock("../src/platform/storage.ts", () => ({
  readJson: () => ({}),
  readJsonResult: () => ({ kind: "read", value: {} }),
  writeJson: () => {},
}));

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
  const { createElement: h, Fragment } = await import("react");

  interface Props {
    children?: ReactNode;
    accessibilityLabel?: string;
    onPress?(): void;
    onLongPress?(): void;
    visible?: boolean;
    style?: { width?: number | string };
    source?: { uri: string };
  }

  const view = (tag: string) => (p: Props) => h(tag, {}, p.children);

  interface Section {
    key: string;
    data: DownloadRow[];
  }

  interface ListProps {
    sections: Section[];
    keyExtractor(row: DownloadRow): string;
    renderItem(info: { item: DownloadRow }): ReactNode;
    renderSectionHeader(info: { section: Section }): ReactNode;
    renderSectionFooter(info: { section: Section }): ReactNode;
    removeClippedSubviews?: boolean;
  }

  return {
    View: (p: Props) =>
      h("div", { "data-width": p.style?.width ? String(p.style.width) : undefined }, p.children),
    Text: view("span"),
    ScrollView: view("ul"),
    KeyboardAvoidingView: view("div"),
    // Only a download's row answers a long press.
    Pressable: (p: Props) => {
      if (p.onLongPress) screen.drawn.push(p.accessibilityLabel ?? "");

      return h(
        "div",
        {
          role: "button",
          "aria-label": p.accessibilityLabel,
          onClick: (event: { stopPropagation(): void }) => {
            event.stopPropagation();
            p.onPress?.();
          },
        },
        p.children,
      );
    },
    SectionList: (p: ListProps) => {
      screen.clipped.push(p.removeClippedSubviews);

      return h(
        "ul",
        {},
        p.sections.map((section) =>
          h(
            Fragment,
            { key: section.key },
            p.renderSectionHeader({ section }),
            section.data.map((item) =>
              h(Fragment, { key: p.keyExtractor(item) }, p.renderItem({ item })),
            ),
            p.renderSectionFooter({ section }),
          ),
        ),
      );
    },
    Modal: (p: Props) => (p.visible ? h("dialog", { open: true }, p.children) : null),
    Image: (p: Props) => h("img", { src: p.source?.uri }),
    useWindowDimensions: () => ({ width: screen.width, height: 900, fontScale: 1 }),
    AccessibilityInfo: { sendAccessibilityEvent: () => {} },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
    AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
    PixelRatio: { get: () => 1 },
    Platform: { OS: "android", Version: 30 },
  };
});

const { default: DownloadsScreen } = await import("../src/downloads/screen.tsx");
const { downloads } = await import("../src/downloads/runtime.ts");
const { sources } = await import("../src/bootstrap/sources.ts");
const window = new Window();

Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const reactDom = "react-dom/client";

const { createRoot } = (await import(reactDom)) as {
  createRoot(container: HTMLElement): { render(node: ReactNode): void; unmount(): void };
};

const ENGLISH = { locale: "en-US", formats: "en-US" } as const;
let root: ReturnType<typeof createRoot> | undefined;
let shown = window.document.createElement("div");

/** The saved providers. */
const saved = (...ids: string[]) =>
  act(() =>
    sources.state.set({
      kind: "ready",
      sources: ids.map((id): ConnectedSource => ({
        id,
        kind: "xtream",
        label: "Source",
        channels: { kind: "ready", rows: [] },
      })),
    }),
  );

beforeEach(() => {
  native.rows = [];
  native.free = 1e9;
  native.snapshot
    .mockReset()
    .mockImplementation(async () => JSON.stringify({ rows: native.rows, free: native.free }));
  native.command.mockReset().mockResolvedValue(undefined);
  screen.width = 412;
  saved("source");
  screen.clipped = [];
  // Only the 1.5 second poll waits for `poll`; everything else goes on by itself.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
  act(() => {
    root?.unmount();
    setLanguage(ENGLISH);
  });
  shown.remove();
  vi.useRealTimers();
});

/** Lets what native already answered reach the screen: its fake answers wait for nothing. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

/** The next poll, which reads the ledger as `rows`. Says which rows drew again for it. */
async function poll(rows: DownloadRow[]) {
  native.rows = rows;
  // Free space moves with every read of a phone in use.
  native.free -= 1e6;
  screen.drawn = [];
  vi.advanceTimersByTime(1500);
  await settle();
  expect(downloads().state.get().rows).toEqual(rows);

  return drawn();
}

/** The titles of the rows that drew since the last poll, or the last `drawn`. */
function drawn() {
  const titles = screen.drawn.map((label) => label.split(", ")[0]);
  screen.drawn = [];

  return titles;
}

async function open(rows: DownloadRow[]) {
  native.rows = rows;
  shown = window.document.createElement("div");
  window.document.body.append(shown);
  root = createRoot(shown);
  await act(async () => root?.render(createElement(DownloadsScreen)));
  // The runtime is one for the file, so a later test's ledger is read by a refresh.
  await act(() => downloads().refresh());
  drawn();
}

const copy = (id: string, changes: Partial<DownloadRow> = {}): DownloadRow => ({
  id,
  key: JSON.stringify(["source", "episode", id, "mp4"]),
  sourceId: "source",
  sourceLabel: "Source",
  title: `Title ${id}`,
  kind: "episode",
  mediaId: id,
  container: "mp4",
  state: "complete",
  bytes: 2e9,
  total: 2e9,
  reason: "",
  // Native sends a series' order with each of its copies, a new array in every read.
  order: ["one", "two", "three"],
  ...changes,
});

const running = (id: string, bytes: number) => copy(id, { state: "running", bytes });

/** The text of the list, or of each of the two beside each other. */
const lists = () => Array.from(shown.querySelectorAll("ul")).map((list) => list.textContent);

/** The row of `id`, as the list shows it. */
function row(id: string) {
  const found = Array.from(shown.querySelectorAll("ul > [role=button]")).find((each) =>
    each.getAttribute("aria-label")?.startsWith(`Title ${id}`),
  );

  if (!found) throw new Error(`No row for ${id}`);

  return found;
}

const sheet = () => shown.querySelector("dialog");

/** What the open sheet offers, after the scrim that closes it. */
const offered = () =>
  Array.from(sheet()?.querySelectorAll("[role=button]") ?? [], (each) =>
    each.getAttribute("aria-label"),
  ).slice(1);

async function tap(within: Pick<HTMLElement, "querySelectorAll">, label: string) {
  const button = Array.from(within.querySelectorAll("[role=button]")).find((each) =>
    (each.getAttribute("aria-label") ?? each.textContent)?.startsWith(label),
  );

  if (!button) throw new Error(`No button for ${label}`);
  await act(async () => (button as HTMLElement).click());
}

it("draws only the downloading row again over twenty polls of fifty downloads", async () => {
  const rest = Array.from({ length: 49 }, (_, i) =>
    copy(String(i + 1), i < 20 ? { state: "queued", bytes: 0 } : {}),
  );

  await open([running("0", 0), ...rest]);
  let before = downloads().state.get().rows;
  let kept = 0;
  const redrawn: (string | undefined)[] = [];

  for (let tick = 1; tick <= 20; tick++) {
    redrawn.push(...(await poll([running("0", tick * 2e7), ...rest])));
    expect(row("0").textContent).toContain(`${tick}% · `);
    const { rows } = downloads().state.get();
    kept += rows.filter((each, at) => each === before[at]).length;
    before = rows;
  }

  expect(redrawn).toEqual(Array.from({ length: 20 }, () => "Title 0"));
  expect(kept).toBe(980);
});

it("writes every row again in a new language, and in its other number format", async () => {
  await open([running("0", 5e8), copy("1", { state: "paused", bytes: 1.5e9 }), copy("2")]);
  expect(row("0").textContent).toContain("25% · 500 MB of 2 GB");
  expect(row("1").textContent).toContain("Paused · 1.5 GB of 2 GB");
  expect(row("2").querySelector("[role=button]")?.getAttribute("aria-label")).toBe(
    "Play offline, Title 2, 2 GB",
  );

  act(() => setLanguage({ locale: "nl-NL", formats: "nl-NL" }));
  expect(row("0").textContent).toContain("500 MB van 2 GB");
  expect(row("1").textContent).toContain("Gepauzeerd · 1,5 GB van 2 GB");
  expect(row("2").querySelector("[role=button]")?.getAttribute("aria-label")).toBe(
    "Offline afspelen, Title 2, 2 GB",
  );
  expect(lists()[0]).toContain("OP DIT APPARAAT");

  // System default on a phone set to English (Germany), then English itself.
  act(() => setLanguage({ locale: "en-US", formats: "en-DE" }));
  expect(row("1").textContent).toContain("Paused · 1,5 GB of 2 GB");
  act(() => setLanguage(ENGLISH));
  expect(row("1").textContent).toContain("Paused · 1.5 GB of 2 GB");
});

it("says a copy was kept once its provider is gone, drawing no other row", async () => {
  await open([copy("1"), copy("2", { sourceId: "leaving" })]);
  const kept = "Provider removed, copy kept";
  expect(row("2").textContent).toContain(kept);
  expect(row("1").textContent).not.toContain(kept);

  saved("source", "leaving");
  expect(row("2").textContent).not.toContain(kept);
  expect(drawn()).toEqual(["Title 2"]);
  saved("leaving");
  expect(row("1").textContent).toContain(kept);
  expect(drawn()).toEqual(["Title 1"]);
});

it("lists the queue over the copies on a phone, and beside them on a tablet while it lasts", async () => {
  const note = "Downloads run in the background. Notifications are off.";
  const [first, second] = [running("1", 2e8), copy("2", { state: "queued", bytes: 0 })];
  await open([first, second, copy("3")]);
  expect(lists()).toHaveLength(1);
  expect(lists()[0]).toMatch(
    new RegExp(
      `^QUEUETitle 1.*Title 2.*${note}.*ON THIS DEVICETitle 3.*2.2 GB on this device · 1 GB free$`,
    ),
  );

  screen.width = 1280;
  await poll([first, second, copy("3")]);
  const [queue, copies] = lists();
  expect(lists()).toHaveLength(2);
  expect(queue).toMatch(new RegExp(`^QUEUETitle 1.*Title 2.*${note}`));
  expect(queue).not.toContain("Title 3");
  expect(copies).toMatch(/^ON THIS DEVICETitle 3.*2.2 GB on this device · 999 MB free$/);
  // Progress draws one row in either pane.
  expect(await poll([running("1", 4e8), second, copy("3")])).toEqual(["Title 1"]);

  await poll([copy("1"), copy("2"), copy("3")]);
  expect(lists()).toHaveLength(1);
  expect(lists()[0]).toMatch(/^ON THIS DEVICE.*Title 1.*Title 2.*Title 3.*6 GB on this device/);
  // Android crashes when a list turns clipping on or off while it shows.
  expect(new Set(screen.clipped)).toEqual(new Set([false]));
});

it("keeps an open sheet on its download as it progresses and changes state", async () => {
  await open([running("1", 2e8), copy("2", { state: "queued", bytes: 0 })]);
  await act(async () => (row("1") as HTMLElement).click());
  expect(sheet()?.textContent).toContain("10% · 200 MB of 2 GB");
  expect(offered()).toEqual(["Pause", "Cancel download"]);

  // The sheet follows, and the rows under it still draw only when they change.
  expect(await poll([running("1", 4e8), copy("2", { state: "queued", bytes: 0 })])).toEqual([
    "Title 1",
  ]);
  expect(sheet()?.textContent).toContain("20% · 400 MB of 2 GB");
  await poll([copy("1", { state: "paused", bytes: 4e8 }), running("2", 1)]);
  expect(sheet()?.textContent).toContain("Paused · 400 MB of 2 GB");
  expect(offered()).toEqual(["Resume", "Cancel download"]);
  await tap(sheet()!, "Resume");
  expect(native.command).toHaveBeenLastCalledWith("1", "resume");
  expect(sheet()).toBeNull();
});

it("acts on a row as it stands after polls that left it alone", async () => {
  const still = copy("2", { state: "paused", bytes: 1e8 });
  await open([running("1", 2e8), still]);
  await poll([running("1", 4e8), still]);
  await tap(row("2"), "Resume");
  expect(native.command).toHaveBeenLastCalledWith("2", "resume");
  await tap(row("1"), "Pause");
  expect(native.command).toHaveBeenLastCalledWith("1", "pause");
  await poll([copy("1", { state: "paused", bytes: 4e8 }), still]);
  await tap(row("1"), "Resume");
  expect(native.command).toHaveBeenLastCalledWith("1", "resume");
});

it("shows what changes about a row: its place, picture, wait and end", async () => {
  const waiting = (id: string, changes: Partial<DownloadRow> = {}) =>
    copy(id, { state: "queued", bytes: 0, ...changes });

  await open([waiting("1"), waiting("2"), copy("3")]);
  expect(row("1").querySelector("img")).toBeNull();

  // Moving draws nothing again: the rows only change places.
  expect(await poll([waiting("2"), waiting("1"), copy("3")])).toEqual([]);
  expect(lists()[0]).toMatch(/Title 2.*Title 1.*Title 3/);

  const pictured = waiting("1", { artwork: "file:1.jpg" });
  expect(await poll([waiting("2"), pictured, copy("3")])).toEqual(["Title 1"]);
  expect(row("1").querySelector("img")?.getAttribute("src")).toBe("file:1.jpg");

  expect(await poll([waiting("2", { blocked: true }), pictured, copy("3")])).toEqual(["Title 2"]);
  expect(row("2").textContent).toContain("Waiting while Source plays");
  expect(row("1").textContent).toContain("Queued");

  await poll([running("2", 1e9), pictured, copy("3")]);
  expect(row("2").querySelector('[data-width="50%"]')).not.toBeNull();
  const failed = copy("2", { state: "failed", bytes: 1e9, reason: "disk" });
  await poll([failed, pictured, copy("3")]);
  expect(row("2").textContent).toContain("Disk full. Free some space, then retry.");

  // Finished, it moves to the copies.
  await poll([copy("2"), pictured, copy("3")]);
  expect(lists()[0]).toMatch(/QUEUE.*Title 1.*ON THIS DEVICE.*Title 2.*Title 3/);
  expect(row("2").textContent).not.toContain("Disk full");
  await poll([pictured, copy("3", { state: "failed", reason: "missing" })]);
  expect(lists()[0]).not.toContain("Title 2");
  expect(row("3").textContent).toContain("File missing");
});

it("tells checking, an empty device and a read that failed apart, and keeps the last rows", async () => {
  await open([]);
  act(() => downloads().state.set((old) => ({ ...old, loading: true })));
  expect(lists()).toEqual(["ON THIS DEVICEChecking downloads…"]);
  await poll([]);
  expect(lists()[0]).toMatch(
    /^ON THIS DEVICENothing downloaded yet\..*0 kB on this device · 999 MB free$/,
  );

  // What a failed read couldn't say isn't shown as nothing, or as no space.
  native.snapshot.mockRejectedValueOnce(new Error("read"));
  await act(() => downloads().refresh());
  expect(shown.textContent).toContain("Couldn't read downloads.");
  expect(lists()).toEqual(["ON THIS DEVICE"]);

  await poll([copy("1")]);
  expect(shown.textContent).not.toContain("Couldn't read downloads.");
  native.snapshot.mockRejectedValueOnce(new Error("read"));
  await act(() => downloads().refresh());
  expect(shown.textContent).toContain("Couldn't read downloads.");
  expect(lists()[0]).toMatch(/^ON THIS DEVICETitle 1.*2 GB on this device/);
  await tap(shown, "Try again");
  expect(shown.textContent).not.toContain("Couldn't read downloads.");
});
