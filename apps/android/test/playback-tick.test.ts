import { Window, type Element } from "happy-dom";
import { act, createElement, Profiler, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Programme } from "@mrstreamer/contracts/guide";
import type { PlayIntent } from "../src/player/intent.ts";
import type { NativePlayer, Observation, Track } from "../src/player/native.ts";
import type { Playing } from "../src/player/player.ts";

// The native player tells where it is every second while it plays. Only a seek bar on screen shows
// that, so a minute of playing renders nothing else: not Watch, with its controls hidden or shown,
// not the mini player, not a saved copy's screen and not Home. Everything runs on the app's real
// player, media and subtitle models over a stand-in native player, which tells what Android's does
// (PlayerModule.kt sends whether the quality is automatic with each position). React DOM renders
// on a happy-dom window, and React's own Profiler counts.

/** A minute of playing. */
const MINUTE = 60;

const scenario = vi.hoisted(() => ({
  params: {} as { play?: string },
  pathname: "/watch",
  /** How often a picture rendered, which its screen does each time the screen itself renders. */
  pictures: 0,
  opened: [] as string[],
  seeks: [] as number[],
  admitted: "",
  /** What airs on the Stage's channel. */
  programme: null as Programme | null,
  listeners: new Map<string, Set<(event: never) => void>>(),
}));

vi.mock("react-native", async () => {
  const { createElement: h, useLayoutEffect } = await import("react");

  type Touch = { nativeEvent: { pageX: number; locationX: number } };

  type Props = {
    children?: ReactNode;
    style?: object;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    onPress?: () => void;
    onLayout?: (event: { nativeEvent: { layout: { width: number; height: number } } }) => void;
    onResponderGrant?: (event: Touch) => void;
    onResponderMove?: (event: Touch) => void;
    onResponderRelease?: (event: Touch) => void;
  };

  /** A finger at the mouse's place, on a view whose left edge is the window's. */
  const finger = (run?: (event: Touch) => void) =>
    run &&
    ((event: { clientX: number }) =>
      run({ nativeEvent: { pageX: event.clientX, locationX: event.clientX } }));

  const view = (tag: string) => (p: Props) => {
    useLayoutEffect(
      () => p.onLayout?.({ nativeEvent: { layout: { width: 100, height: 48 } } }),
      [],
    );

    return h(
      tag,
      {
        style: p.style,
        "aria-label": p.accessibilityLabel,
        role: p.accessibilityRole,
        onClick: p.onPress,
        onMouseDown: finger(p.onResponderGrant),
        onMouseMove: finger(p.onResponderMove),
        onMouseUp: finger(p.onResponderRelease),
      },
      p.children,
    );
  };

  return {
    View: view("div"),
    Text: view("span"),
    Pressable: view("button"),
    ScrollView: view("div"),
    KeyboardAvoidingView: view("div"),
    TextInput: () => null,
    Image: () => null,
    Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) =>
      visible ? h("section", {}, children) : null,
    Alert: { alert() {} },
    StatusBar: () => null,
    PixelRatio: { get: () => 3 },
    useWindowDimensions: () => ({ width: 412, height: 900, fontScale: 1 }),
    AppState: { addEventListener: () => ({ remove() {} }) },
    BackHandler: { addEventListener: () => ({ remove() {} }) },
    AccessibilityInfo: {
      isScreenReaderEnabled: () => new Promise<boolean>(() => {}),
      addEventListener: () => ({ remove() {} }),
      sendAccessibilityEvent() {},
    },
  };
});

vi.mock("expo", () => ({ requireNativeModule: vi.fn(), requireOptionalNativeModule: () => null }));

vi.mock("@expo/vector-icons/MaterialIcons", () => ({ default: () => null }));

vi.mock("react-native-safe-area-context", async () => {
  const { createContext } = await import("react");
  const insets = { top: 0, bottom: 0, left: 0, right: 0 };

  return {
    useSafeAreaInsets: () => insets,
    SafeAreaProvider: ({ children }: { children?: ReactNode }) => children,
    SafeAreaInsetsContext: createContext(insets),
  };
});

vi.mock("expo-router", () => ({
  useLocalSearchParams: () => scenario.params,
  useIsFocused: () => true,
  usePathname: () => scenario.pathname,
  useSegments: () => [],
  router: {
    canGoBack: () => true,
    back: () => scenario.opened.push("back"),
    replace: (href: string) => scenario.opened.push(href),
    push: () => scenario.opened.push("push"),
    navigate() {},
  },
}));

vi.mock("../src/player/surface.ts", () => ({
  PlayerSurface: () => {
    scenario.pictures++;

    return null;
  },
}));

vi.mock("../src/bootstrap/sources.ts", async () => {
  const { store } = await import("../src/platform/store.ts");

  return { sources: { state: store({ kind: "ready", sources: [] }) } };
});

vi.mock("../src/live/runtime.ts", async () => {
  const { listsOwner } = await import("../src/live/store.ts");

  return {
    lists: listsOwner({ readJson: () => null, writeJson() {} }, () => ({
      kind: "ready",
      sources: [],
    })),
  };
});

vi.mock("../src/library/runtime.ts", () => ({ library: vi.fn() }));

vi.mock("../src/platform/storage.ts", () => ({
  readJson: () => null,
  readJsonResult: () => ({ kind: "missing" }),
  readJsonStrict: () => null,
  writeJson() {},
}));

vi.mock("../src/subtitles/runtime.ts", () => ({ retainedFileSubtitle: async () => null }));

vi.mock("../src/downloads/runtime.ts", () => ({ downloads: vi.fn() }));

// Home as its model gives it with one channel to preview and nothing else.
vi.mock("../src/home/index.ts", async () => {
  const { store } = await import("../src/platform/store.ts");

  return {
    viewing: { state: store({ kind: "ready" }) },
    viewingFailure: store(null),
    acknowledgeProgress() {},
  };
});

vi.mock("../src/home/hooks.ts", () => {
  const row = { key: "source-1:estuary", sourceId: "source-1", title: "Estuary Max" };

  const home = {
    stage: { row, intent: { ...row, kind: "live", channelId: "estuary" } },
    onNow: [],
    favourites: [],
    favouriteCount: 0,
    continuing: [],
    watchlist: [],
    watchlistCount: 0,
    movies: [],
    moviesTab: "all",
    metadataStatus: "idle",
    loading: [],
    failures: [],
    restoring: false,
  };

  return {
    useHome: () => home,
    useOnNow: (rows: readonly object[]) =>
      rows.map((each) => ({ row: each, programme: scenario.programme })),
  };
});

vi.mock("../src/player/instance.ts", async () => {
  const { playerOwner } = await import("../src/player/player.ts");
  const { subtitleModel } = await import("../src/subtitles/model.ts");
  const { listeners } = scenario;

  const native: NativePlayer = {
    admit: async ({ attempt }) => {
      scenario.admitted = attempt;
    },
    pause: async () => true,
    resume: async () => true,
    seek: async (_attempt, positionMs) => {
      scenario.seeks.push(positionMs);

      return true;
    },
    stop: async () => true,
    setSpeed: async () => true,
    setQuality: async () => true,
    addListener: ((name: string, listener: (event: never) => void) => {
      const set = listeners.get(name) ?? new Set();
      listeners.set(name, set.add(listener));

      return { remove: () => set.delete(listener) };
    }) as NativePlayer["addListener"],
  };

  const player = playerOwner(native, async () => ({
    url: "",
    headers: {},
    mode: "title",
    format: "progressive",
    startMs: 0,
    sourceId: "source-1",
  }));

  player.subtitles = subtitleModel({
    player,
    native,
    secrets: { read: async () => null, write: async () => {}, remove: async () => {} },
    files: { read: () => null, write() {} },
    title: async () => null,
    languages: () => ["en"],
  });

  return { player };
});

const window = new Window();

Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const REACT_DOM = "react-dom/client";

const { createRoot } = (await import(REACT_DOM)) as {
  createRoot(container: Element): { render(node: ReactNode): void; unmount(): void };
};

const { default: Watch } = await import("../src/app/watch.tsx");
const { default: OfflinePlay } = await import("../src/app/offline/play.tsx");
const { HomeScreen } = await import("../src/home/home-screen.tsx");
const { MiniPlayer } = await import("../src/player/mini-player.tsx");
const { footOverlay } = await import("../src/navigation/screen.tsx");
const { player } = await import("../src/player/instance.ts");

const movie: PlayIntent = {
  kind: "title",
  sourceId: "source-1",
  media: "movie",
  id: "7",
  container: "mkv",
  title: "Harbour Lights",
};

const channel: PlayIntent = {
  kind: "live",
  sourceId: "source-1",
  channelId: "estuary",
  title: "Estuary Max",
};

const copy: PlayIntent = { kind: "file", path: "/copy.mp4", title: "My copy" };

const track = (id: string, type: Track["type"], change: Partial<Track> = {}): Track => ({
  id,
  type,
  codec: null,
  language: null,
  label: null,
  width: null,
  height: null,
  bitrate: null,
  channels: null,
  selected: false,
  supported: true,
  ...change,
});

/** What the native player last told of what plays. */
let told: Observation;

const emit = (name: string, event: Observation | { attempt: string; tracks: readonly Track[] }) => {
  for (const listener of scenario.listeners.get(name) ?? []) listener(event as never);
};

/** The native player tells what `change` says is new. */
const tell = (change: Partial<Observation>) =>
  act(() => {
    told = { ...told, ...change };
    emit("onState", told);
  });

/** Plays on for `seconds`: each second it tells how far it is and what it has buffered. */
function playOn(seconds = MINUTE) {
  for (let second = 0; second < seconds; second++)
    tell({
      positionMs: told.positionMs + 1000,
      bufferedMs: 20_000 + ((told.positionMs / 1000) % 7) * 130,
    });
}

/** What was asked for is admitted and starts to play. */
async function starts(change: Partial<Observation> = {}) {
  await act(async () => {});
  told = {
    attempt: scenario.admitted,
    phase: "playing",
    positionMs: 0,
    durationMs: 7_200_000,
    bufferedMs: 0,
    live: false,
    seekable: true,
    speed: 1,
    failure: null,
    qualityAutomatic: true,
  };
  tell(change);
}

const TV = { id: "tv", name: "Living room", model: null };

const LIVE = { live: true, durationMs: null, seekable: false } as const;

let root: ReturnType<typeof createRoot> | null = null;

/** Shows `screens`, each counted by its name in `renders`. */
async function show(screens: Record<string, ReactNode>) {
  const container = window.document.createElement("div");
  window.document.body.append(container);
  root = createRoot(container);
  const renders: Record<string, number> = {};

  const counted = Object.entries(screens).map(([id, screen]) => {
    renders[id] = 0;

    return createElement(
      Profiler,
      { id, key: id, onRender: () => (renders[id] = (renders[id] ?? 0) + 1) },
      screen,
    );
  });

  await act(async () => root?.render(counted));

  /** What renders from here on, by screen; and how often one with a picture did itself. */
  const count = (run: () => void) => {
    for (const id of Object.keys(renders)) renders[id] = 0;
    scenario.pictures = 0;
    run();

    return { ...renders };
  };

  return { container, count };
}

const button = (container: Element, label: string) =>
  Array.from(container.querySelectorAll("button")).find(
    (each) => (each.getAttribute("aria-label") ?? each.textContent) === label,
  );

const press = (container: Element, label: string) => {
  const found = button(container, label);

  if (!found) throw new Error(`Missing ${label}`);
  act(() => found.click());
};

/** Watch's controls hide after four seconds of playing. */
const hideControls = () => act(() => vi.advanceTimersByTime(4000));

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  scenario.programme = null;
  scenario.params = {};
  scenario.pathname = "/watch";
  scenario.opened = [];
  scenario.seeks = [];
});

afterEach(async () => {
  act(() => root?.unmount());
  root = null;
  player.cast.state.set({ kind: "local" });
  await act(async () => player.stop());
  footOverlay.set(0);
  window.document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("a minute of playing", () => {
  it.each([
    ["a movie", movie, {}],
    ["Live TV", channel, LIVE],
  ])(
    "renders neither Watch with its controls hidden nor the mini player under it, for %s",
    async (_name, intent, change) => {
      player.play(intent);
      await starts(change);

      const { container, count } = await show({
        watch: createElement(Watch),
        mini: createElement(MiniPlayer),
      });

      hideControls();
      expect(button(container, "Pause")).toBeUndefined();

      expect(count(playOn)).toEqual({ watch: 0, mini: 0 });
      expect(player.state.get()).toMatchObject({ positionMs: 60_000 });
    },
  );

  it("renders the mini player over the other screens not once", async () => {
    scenario.pathname = "/";
    player.play(movie);
    await starts();
    const { container, count } = await show({ mini: createElement(MiniPlayer) });
    expect(container.textContent).toContain("Harbour Lights");

    expect(count(playOn)).toEqual({ mini: 0 });
  });

  it("renders a saved copy's screen not once with its controls hidden", async () => {
    scenario.pathname = "/offline/play";
    player.play(copy);
    await starts();
    const { container, count } = await show({ offline: createElement(OfflinePlay) });
    expect(container.textContent).toContain("My copy");
    hideControls();

    expect(count(playOn)).toEqual({ offline: 0 });
    expect(scenario.opened).toEqual([]);
  });

  it("renders Home not once, whether its Stage previews or something else plays", async () => {
    scenario.pathname = "/home";
    const { container, count } = await show({ home: createElement(HomeScreen) });
    await starts(LIVE);
    expect(player.previewState.get()).toMatchObject({ kind: "previewing", phase: "playing" });
    expect(container.textContent).toContain("Muted");
    const previewed = player.previewState.get();
    expect(count(playOn)).toEqual({ home: 0 });
    expect(player.previewState.get()).toBe(previewed);

    act(() => void player.play(movie));
    await starts();
    expect(container.textContent).not.toContain("Muted");
    expect(count(playOn)).toEqual({ home: 0 });
  });

  it("moves the bar of what airs on Home's Stage by the clock, and no more of the Stage", async () => {
    const start = Date.now() - 10 * 60_000;
    scenario.programme = {
      title: "Harbour News",
      start,
      stop: start + 20 * 60_000,
      description: null,
    };
    scenario.pathname = "/home";
    const { container, count } = await show({ home: createElement(HomeScreen) });
    await starts(LIVE);

    const bar = () =>
      Array.from(container.querySelectorAll("div"), (each) => each.style.width).find((width) =>
        width.endsWith("%"),
      );

    expect(container.textContent).toContain("Harbour News");
    expect(bar()).toBe("50%");

    const { home } = count(() => {
      for (let second = 0; second < 5 * 60; second++) {
        act(() => vi.advanceTimersByTime(1000));
        playOn(1);
      }
    });

    expect(bar()).toBe("75%");
    expect(scenario.pictures).toBe(0);
    // Its own clock's half minutes.
    expect(home).toBe(10);

    // The clock stops with the bar.
    expect(vi.getTimerCount()).toBe(1);
    act(() => void player.play(movie));
    await starts();
    expect(bar()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("moves the seek bar and its time each second, and no more of Watch", async () => {
    player.play(movie);
    await starts();
    const { container, count } = await show({ watch: createElement(Watch) });
    const seen: string[] = [];

    const { watch } = count(() => {
      for (let second = 1; second <= MINUTE; second++) {
        playOn(1);
        seen.push(container.textContent.match(/\d:\d\d/)?.[0] ?? "");
      }
    });

    expect(watch).toBe(MINUTE);
    expect(scenario.pictures).toBe(0);
    expect(new Set(seen).size).toBe(MINUTE);
    expect(seen.at(-1)).toBe("1:00");
  });

  it("renders Live TV's controls not once: it has no position to show", async () => {
    player.play(channel);
    await starts(LIVE);
    const { container, count } = await show({ watch: createElement(Watch) });
    expect(container.textContent).toContain("LIVE");

    expect(count(playOn)).toEqual({ watch: 0 });

    // Nor while a TV plays it, with its own row of controls.
    act(() => player.cast.state.set({ kind: "remote", tv: TV }));
    expect(container.textContent).toContain("On Living room");
    expect(count(playOn)).toEqual({ watch: 0 });
  });
});

describe("a press or drag as it plays on", () => {
  it("jumps ten seconds from where it is now", async () => {
    player.play(movie);
    await starts();
    const { container, count } = await show({ watch: createElement(Watch) });
    count(() => playOn(45));
    expect(scenario.pictures).toBe(0);

    press(container, "Back 10 seconds");
    press(container, "Forward 10 seconds");
    expect(scenario.seeks).toEqual([35_000, 55_000]);

    // Never before its start or past its end, which it may only learn later.
    tell({ positionMs: 4000, durationMs: 9000 });
    press(container, "Back 10 seconds");
    press(container, "Forward 10 seconds");
    expect(scenario.seeks.slice(2)).toEqual([0, 9000]);
  });

  it("keeps the seek bar under a finger, which it follows until it lifts", async () => {
    player.play(movie);
    await starts();
    const { container } = await show({ watch: createElement(Watch) });
    const bar = container.querySelector('[aria-label="Position"]');

    const touch = (type: string, clientX: number) =>
      act(() => {
        bar?.dispatchEvent(new window.MouseEvent(type, { bubbles: true, clientX }));
      });

    touch("mousedown", 25);
    expect(container.textContent).toContain("30:00");
    playOn(10);
    expect(container.textContent).toContain("30:00");
    touch("mousemove", 50);
    playOn(10);
    // It holds the controls up, and the bar is the one it went down on.
    hideControls();
    expect(container.querySelector('[aria-label="Position"]')).toBe(bar);
    expect(container.textContent).toContain("1:00:00");
    expect(scenario.seeks).toEqual([]);

    touch("mouseup", 75);
    expect(scenario.seeks).toEqual([5_400_000]);
    expect(container.textContent).toContain("0:20");
  });
});

describe("anything else about what plays", () => {
  it.each<[keyof Playing, Partial<Playing>]>([
    ["phase", { phase: "buffering" }],
    ["durationMs", { durationMs: 5000 }],
    ["seekable", { seekable: false }],
    ["live", { live: true }],
    ["speed", { speed: 1.5 }],
    [
      "failure",
      {
        failure: { kind: "native", failure: { kind: "network", code: "TIMEOUT", status: null } },
      },
    ],
    ["tracks", { tracks: [track("1:0", "audio")] }],
    ["attempt", { attempt: "another" }],
    ["intent", { intent: { ...copy, title: "Another copy" } }],
  ])("renders every screen of it at once when its %s changes", async (_field, change) => {
    player.play(copy);
    await starts();

    const { count } = await show({
      watch: createElement(Watch),
      offline: createElement(OfflinePlay),
      mini: createElement(MiniPlayer),
    });

    hideControls();

    const once = count(() =>
      act(() => player.state.set((now) => (now.kind === "playing" ? { ...now, ...change } : now))),
    );

    expect(Object.values(once).every((renders) => renders > 0)).toBe(true);
  });

  it("shows on Watch as the native player tells it", async () => {
    player.play(movie);
    await starts();
    const { container } = await show({ watch: createElement(Watch) });
    playOn(3);
    expect(container.textContent).toContain("2:00:00");
    tell({ durationMs: 60_000, speed: 1.5 });
    expect(container.textContent).toContain("0:031:00");
    expect(container.textContent).toContain("Speed 1.5×");
    tell({ seekable: false });
    expect(button(container, "Back 10 seconds")).toBeUndefined();
    tell({ phase: "paused" });
    expect(button(container, "Play")).toBeDefined();
    tell({ phase: "failed", failure: { kind: "network", code: "TIMEOUT", status: null } });
    expect(container.textContent).toContain("Connection lost");
    act(() => void player.play(channel));
    expect(container.textContent).toContain("Loading…");
    await starts(LIVE);
    expect(container.textContent).toContain("LIVE");
    act(() =>
      emit("onTracks", {
        attempt: told.attempt,
        tracks: [track("1:0", "video", { selected: true }), track("1:1", "video")],
      }),
    );
    expect(button(container, "Automatic")).toBeDefined();
    tell({ qualityAutomatic: false });
    expect(button(container, "Automatic")).toBeUndefined();
    act(() => player.state.set({ kind: "idle" }));
    expect(scenario.opened).toEqual(["back"]);
  });

  it("shows in the mini player and on a saved copy's screen", async () => {
    scenario.pathname = "/";
    player.play(copy);
    await starts();

    const { container } = await show({
      mini: createElement(MiniPlayer),
      offline: createElement(OfflinePlay),
    });

    playOn(3);
    expect(container.textContent).not.toContain("Didn't start");
    tell({ phase: "failed", failure: { kind: "file-missing", code: "missing", status: null } });
    expect(container.textContent).toContain("Didn't start");
    expect(container.textContent).toContain("Couldn't play My copy");
    await act(async () => player.stop());
    expect(container.textContent).toBe("");
  });

  it("shows on Home's Stage when its preview fails, or something else starts to play", async () => {
    scenario.pathname = "/home";
    const { container } = await show({ home: createElement(HomeScreen) });
    await starts(LIVE);
    playOn(3);
    expect(container.textContent).toContain("Muted");
    const before = player.previewState.get();
    tell({ phase: "buffering" });
    expect(player.previewState.get()).not.toBe(before);
    expect(player.previewState.get()).toMatchObject({ phase: "buffering" });
    tell({ phase: "failed" });
    expect(container.textContent).toContain("Preview couldn't start.");
    act(() => void player.play(movie));
    await starts();
    await act(async () => player.stop());
    // Idle again, so it previews again.
    expect(player.previewState.get()).toMatchObject({ kind: "previewing" });
  });
});
