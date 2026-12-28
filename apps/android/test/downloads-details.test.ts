import { Window, type HTMLElement } from "happy-dom";
import { act, createElement, Profiler, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fixture } from "./library-fixture.ts";
import type { DownloadRow } from "../src/downloads/state.ts";
import { colors } from "../src/ui/theme.ts";

// A series' Details over the real Downloads runtime and a fake native ledger: what its episode and
// bulk rows show as the ledger moves, and that they draw again only when that changes.

const route = vi.hoisted(() => ({ params: {} as Record<string, string> }));

const native = vi.hoisted(() => ({
  rows: [] as import("../src/downloads/state.ts").DownloadRow[],
  free: 1e9,
  command: vi.fn(async (_id: string, _action: string) => {}),
  review: vi.fn(async (_files: string) => JSON.stringify({ token: "review" })),
}));

vi.mock("expo", () => ({
  requireNativeModule: () => {
    const snapshot = async () => JSON.stringify({ rows: native.rows, free: native.free });

    return {
      restore: snapshot,
      snapshot,
      command: native.command,
      review: native.review,
      admit: async () => "replaced",
      endReview: async () => {},
      cacheArtwork: async () => {},
      blockSource: async () => {},
      filePath: async () => "",
    };
  },
}));

vi.mock("expo-router", () => ({
  useLocalSearchParams: () => route.params,
  useSegments: () => ["(tabs)", "series", "library", "details"],
  useIsFocused: () => true,
  router: { setParams: vi.fn(), push: vi.fn(), navigate: vi.fn(), back: vi.fn() },
}));

vi.mock("../src/bootstrap/sources.ts", () => ({ sources: {} }));

vi.mock("../src/player/instance.ts", () => ({
  player: {
    state: { get: () => ({ kind: "idle" }), subscribe: () => () => {} },
    release: async () => [],
  },
}));

vi.mock("../src/platform/storage.ts", () => ({
  readJson: () => ({}),
  readJsonResult: () => ({ kind: "read", value: {} }),
  writeJson: () => {
    throw new Error("Read only");
  },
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
  const { createElement: h } = await import("react");

  interface Props {
    children?: ReactNode;
    accessibilityLabel?: string;
    onPress?(): void;
    visible?: boolean;
    style?: Record<`border${"Top" | "Right" | "Bottom" | "Left"}Color`, string | undefined>;
  }

  // A view with four border colours is a progress ring; the sides are kept for `ring` to read.
  const view = (tag: string) => (p: Props) =>
    h(
      tag,
      {
        "aria-label": p.accessibilityLabel,
        "data-ring": p.style?.borderTopColor
          ? [
              p.style.borderTopColor,
              p.style.borderRightColor,
              p.style.borderBottomColor,
              p.style.borderLeftColor,
            ].join()
          : undefined,
        onClick: p.onPress,
      },
      p.children,
    );

  return {
    View: view("div"),
    Text: view("span"),
    ScrollView: view("div"),
    Pressable: view("button"),
    Modal: (p: Props) => (p.visible ? h("dialog", { open: true }, p.children) : null),
    Image: () => null,
    useWindowDimensions: () => ({ width: 412, height: 900 }),
    AccessibilityInfo: { sendAccessibilityEvent: () => {} },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
    AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
    Platform: { OS: "android", Version: 30 },
  };
});

const { DetailsScreen } = await import("../src/library/screens.tsx");
const { downloads } = await import("../src/downloads/runtime.ts");
const window = new Window();

Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const reactDom = "react-dom/client";

const { createRoot } = (await import(reactDom)) as {
  createRoot(container: HTMLElement): { render(node: ReactNode): void; unmount(): void };
};

let root: ReturnType<typeof createRoot> | undefined;
let stop: (() => void) | undefined;

beforeEach(() => {
  native.command.mockReset().mockResolvedValue(undefined);
  native.review.mockClear();
});

afterEach(() => {
  act(() => {
    root?.unmount();
    stop?.();
  });
  window.document.body.innerHTML = "";
});

const copy = (mediaId: string, changes: Partial<DownloadRow>): DownloadRow => ({
  id: mediaId,
  key: JSON.stringify(["source", "episode", mediaId, "mp4"]),
  sourceId: "source",
  sourceLabel: "Source",
  title: "Series",
  kind: "episode",
  mediaId,
  container: "mp4",
  state: "running",
  bytes: 0,
  total: 100,
  reason: "",
  ...changes,
});

/** The fixture series' Season 1, whose one episode is `first`, over a ledger holding `rows`. */
async function details(rows: DownloadRow[]) {
  native.rows = rows;
  const f = fixture();
  await f.model.refresh();
  const title = f.model.made("series").list("all")[0]!;
  route.params = { kind: "series", title: title.key, season: "1" };
  const owner = downloads();
  let commits = 0;
  const shown = window.document.createElement("div");
  window.document.body.append(shown);
  root = createRoot(shown);
  await act(async () => {
    stop = owner.start();
    root?.render(
      createElement(
        Profiler,
        { id: "details", onRender: () => commits++ },
        createElement(DetailsScreen, { model: f.model }),
      ),
    );
  });
  // The runtime is one for the file, so a later test's ledger is read by a refresh.
  await act(() => owner.refresh());

  return {
    owner,
    shown,
    async tap(label: string) {
      const button = Array.from(shown.querySelectorAll("button")).find(
        (b) => b.getAttribute("aria-label") === `${label}, S1 E1, Episode 1`,
      );

      if (!button) throw new Error(`Missing ${label}`);
      await act(async () => button.click());
    },
    /** Whether Details drew again after the ledger became `next`. */
    async redrawn(next: DownloadRow[]) {
      commits = 0;
      native.rows = next;
      native.free -= 10;
      await act(() => owner.refresh());
      expect(owner.state.get().rows).toEqual(next);

      return commits > 0;
    },
    /** How many sides of the episode's progress ring are lit. */
    ring: () =>
      shown
        .querySelector("[data-ring]")
        ?.getAttribute("data-ring")
        ?.split(",")
        .filter((side) => side === colors.text).length,
  };
}

it("draws a downloading episode again when its ring gains a quarter, not for every byte", async () => {
  const running = (bytes: number) => [copy("first", { bytes }), copy("second", { bytes: 40 })];
  const { redrawn, ring, shown } = await details(running(0));
  expect(shown.textContent).toContain("Downloading");
  expect(ring()).toBe(0);

  for (const [bytes, sides, again] of [
    [1, 1, true],
    [24, 1, false],
    [25, 2, true],
    [49, 2, false],
    [50, 3, true],
    [74, 3, false],
    [75, 4, true],
    [100, 4, false],
  ] as const) {
    expect(await redrawn(running(bytes)), `at ${bytes}%`).toBe(again);
    expect(ring(), `at ${bytes}%`).toBe(sides);
  }
});

it("shows every change of an episode's own copy, and draws nothing for another title's", async () => {
  const other = (changes: Partial<DownloadRow>) => copy("elsewhere", changes);
  const { redrawn, shown } = await details([other({})]);
  expect(shown.textContent).toContain("Whole series · 3 episodes");

  for (const [changes, line, action, held] of [
    [{ state: "queued" }, "Queued", "Pause", 1],
    [{ state: "running" }, "Downloading", "Pause", 1],
    [{ state: "paused" }, "Paused", "Resume", 1],
    [{ state: "failed", reason: "disk" }, "Disk full. Free some space, then retry.", "Retry", 0],
    [{ state: "failed", reason: "missing" }, "File missing", "Replace", 0],
    [{ state: "complete", bytes: 100 }, "Downloaded", "Play offline", 1],
    [{ state: "removing", bytes: 100 }, "Removing", "Pause", 1],
  ] as const) {
    expect(await redrawn([copy("first", changes), other({})])).toBe(true);
    expect(shown.textContent).toContain(line);
    expect(
      Array.from(shown.querySelectorAll("button")).map((b) => b.getAttribute("aria-label")),
    ).toContain(`${action}, S1 E1, Episode 1`);
    expect(shown.textContent).toContain(
      held ? "Whole series · 1 of 3 saved or queued" : "Whole series · 3 episodes",
    );
    // Another title finishing in the same ledger changes nothing here.
    expect(await redrawn([copy("first", changes), other({ state: "complete" })])).toBe(false);
  }

  expect(await redrawn([other({})])).toBe(true);
  expect(shown.textContent).not.toContain("Removing");
});

it("offers Try again on the episode whose change couldn't be saved, until it is", async () => {
  const { owner, shown, tap } = await details([copy("first", { bytes: 10 })]);
  native.command.mockRejectedValueOnce(new Error("write"));
  await tap("Pause");
  await vi.waitFor(() => expect(shown.textContent).toContain("Couldn't save that change."));
  native.command.mockImplementationOnce(async () => {
    native.rows = [copy("first", { bytes: 10, state: "paused" })];
  });
  await tap("Try again");
  await vi.waitFor(() => expect(shown.textContent).toContain("Paused"));
  expect(shown.textContent).not.toContain("Couldn't save that change.");
  expect(owner.state.get().error).toBeNull();
});

it("replaces the copy as the ledger has it now, though nothing it shows changed since", async () => {
  const missing = (order: string[]) =>
    copy("first", { state: "failed", reason: "missing", seriesId: "10", order });

  const { redrawn, tap } = await details([missing(["first"])]);
  // Native saves the order a Replace sends, so an older one would undo what a review added.
  expect(await redrawn([missing(["first", "second"])])).toBe(false);
  await tap("Replace");
  await vi.waitFor(() => expect(native.review).toHaveBeenCalledOnce());
  expect(JSON.parse(native.review.mock.calls[0]![0])).toEqual([missing(["first", "second"])]);
});
