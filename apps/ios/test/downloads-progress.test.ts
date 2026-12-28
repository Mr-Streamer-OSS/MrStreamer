import { createRoot, document } from "./dom.ts";
import { nativePlayer } from "./native-player.ts";
import * as React from "react";
import type { Json } from "@mrstreamer/contracts/json";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keychain } from "./keychain.ts";

// What a transfer's progress draws again, through the real downloads owner, player and Watch: one
// copy plays on Watch, its next episode downloads, and five tab headers show the Downloads action.
// The native queue is a port that says what the test has it say; how it schedules is
// native-downloads.ts's. Text buttons are counted by Audio, which their component draws each time.

const { act } = React;
const TICK_MS = 250;

/** Ten seconds of a transfer. */
const TICKS = 40;
const SIZE = 2_000_000_000;

/** 8 MB a second. */
const STEP = 2_000_000;

const drawn = vi.hoisted(() => ({ audio: 0 }));

vi.mock("expo-file-system", () => import("./native-files.ts"));

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.1.0" } } }));

vi.mock("expo-secure-store", () => keychain(() => new Map()));

vi.mock("expo-symbols", () => ({ SymbolView: () => null }));

vi.mock("expo-video", () => ({
  createVideoPlayer: () => port,
  VideoView: () => null,
  VideoAirPlayButton: () => null,
  isPictureInPictureSupported: () => false,
}));

vi.mock("react-native", async () => {
  const { reactNative } = await import("./react-native.ts");

  return {
    ...reactNative,
    Pressable: (props: Parameters<typeof reactNative.Pressable>[0]) => {
      if (props.testID === "watch-audio") drawn.audio++;

      return reactNative.Pressable(props);
    },
  };
});

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock("expo-screen-orientation", () => ({
  OrientationLock: { LANDSCAPE: 1 },
  lockAsync: async () => undefined,
  unlockAsync: async () => undefined,
}));

vi.mock("expo-router", () => ({ router: { push: () => undefined }, usePathname: () => "/live" }));

vi.mock("../src/header.tsx", () => ({
  useTabs: () => ({ tab: "live" }),
  openOnTabs: () => undefined,
}));

vi.mock("../src/glass.tsx", async () => {
  const { createElement } = await import("react");

  return {
    Glass: ({ children }: { children: React.ReactNode }) => createElement("div", null, children),
    IconButton: () => null,
  };
});

vi.mock("../src/ui.tsx", () => ({ colors: { text: "#FFFFFF", dim: "#8E8E93" } }));

// One provider saved, whose login isn't in memory: nothing new is asked of it.
vi.mock("../src/account.ts", () => {
  const members = [{ entry: { id: "a" }, label: "Northwind" }];

  return {
    members: () => members,
    currentRoster: () => ({ kind: "ready", members }),
    useRoster: () => ({ kind: "ready", members }),
    onRoster: () => () => undefined,
    currentCatalogue: () => ({ kind: "loading" }),
    useCatalogue: () => ({ kind: "loading" }),
    launchSignIns: async () => undefined,
    connectDemoDownloads: () => undefined,
    bindDownloadSource: async () => undefined,
    unbindDownloads: () => undefined,
    downloadGeneration: () => null,
    savable: () => false,
  };
});

vi.mock("../src/titles.ts", () => ({ excludedTitle: () => false }));

const port = nativePlayer(() => undefined);

/** The native queue: the next episode's transfer, and what the app listens for. */
const queue = {
  active: true,
  heard: { progress: (_body: Json) => {}, receipt: (_body: Json) => {} },
};

const NEXT = { authorization: "z-next", id: "d-next", expected: SIZE, restarted: false };

/** Another title's, waiting its turn before it in the list. */
const OTHER = { ...NEXT, authorization: "z-other", id: "d-other" };

const view = (of: typeof NEXT, state: "active" | "queued") => ({
  ...of,
  sourceId: "a",
  sourceGeneration: "g",
  state,
  sequence: 0,
  attempt: null,
  received: 0,
  resumed: false,
  held: false,
});

Object.assign(globalThis, {
  expo: {
    modules: {
      BackgroundDownloads: {
        reconcile: async () => ({
          version: 2,
          queueEpoch: "q",
          sequence: 0,
          foregroundToken: "f",
          blocked: "none",
          sources: ["a"],
          authorizations: [view(OTHER, "queued"), ...(queue.active ? [view(NEXT, "active")] : [])],
          receipts: [],
          legacy: { receipts: [] },
        }),
        cancelAuthorization: async () => ({ durable: "already-terminal" }),
        finishForegroundReconcile: async () => undefined,
        arrangeAuthorizations: async () => undefined,
        holdAuthorization: async () => undefined,
        acknowledge: async () => undefined,
        forgetResume: async () => undefined,
        drainDownload: async () => undefined,
        addListener: (event: "progress" | "receipt", listener: (body: Json) => void) => {
          queue.heard[event] = listener;

          return { remove: () => undefined };
        },
      },
    },
  },
});

const { native, File, Directory } = await import("./native-files.ts");

const episode = (number: number) => ({
  kind: "episode",
  id: `e${number}`,
  seriesId: "s",
  season: 1,
  episode: number,
});

const record = (id: string, number: number, name = "Paper Harbor") => ({
  id,
  subscriptionId: "a",
  title: episode(number),
  container: "mp4",
  about: {
    name,
    episodeName: null,
    year: null,
    duration: null,
    originalLanguage: null,
  },
  artwork: { poster: false, wide: false },
  size: SIZE,
  received: 0,
  restarted: false,
  addedAt: number,
  completedAt: null,
  progress: null,
});

const queued = ({ id, authorization }: typeof NEXT, number: number, name?: string) => ({
  ...record(id, number, name),
  state: "queued",
  transfer: { version: 2, authorization, sourceGeneration: "g", appliedSequence: 0 },
});

const media = (id: string) => new File(native.root, "documents", "downloads", id, "media.mp4");

/** Saves a file for copy `id`, which reads as its whole size. */
function keep(id: string) {
  new Directory(native.root, "documents", "downloads", id).create({ intermediates: true });
  media(id).writeSync("x");
}

async function until(ready: () => boolean) {
  for (let i = 0; i < 300 && !ready(); i++)
    await act(() => new Promise((done) => setTimeout(done, 10)));
  expect(ready()).toBe(true);
}

let downloads: typeof import("../src/downloads.ts");
let unmount = () => {};
let watch = document.createElement("div");
let headers = document.createElement("div");

/** How often each tab header's action drew. */
let actions = [0, 0, 0, 0, 0];

const next = () => watch.querySelector('[data-testid="watch-next"]');

const labels = () =>
  [...headers.querySelectorAll("button")].map((each) => each.getAttribute("aria-label"));

/** The transfer has `received` bytes, told to the screens at their next tick. */
async function progress(received: number, of = NEXT) {
  await act(async () => {
    queue.heard.progress({ version: 2, ...of, received, resumed: false });
    await vi.advanceTimersByTimeAsync(TICK_MS);
  });
}

beforeEach(async () => {
  vi.resetModules();
  queue.active = true;
  native.sizeOf = (path) => (path.endsWith("media.mp4") ? SIZE : undefined);
  new Directory(native.root, "documents").create({ intermediates: true, idempotent: true });
  keep("d-playing");
  new File(native.root, "documents", "downloads.json").writeSync(
    JSON.stringify({
      version: 1,
      forgetting: [],
      items: [
        {
          ...record("d-playing", 1),
          state: "complete",
          completedAt: 1,
          continuation: { version: 1, title: episode(2) },
        },
        queued(OTHER, 9, "The Tide Table"),
        queued(NEXT, 2),
      ],
    }),
  );

  downloads = await import("../src/downloads.ts");
  const { DownloadStatusButton } = await import("../src/download-status.tsx");
  const { WatchLayer } = await import("../src/watch.tsx");
  watch = document.createElement("div");
  headers = document.createElement("div");
  const roots = [createRoot(watch), createRoot(headers)] as const;
  act(() => {
    roots[0].render(React.createElement(WatchLayer));
    roots[1].render(
      actions.map((_, tab) =>
        React.createElement(
          React.Profiler,
          { key: tab, id: String(tab), onRender: () => actions[tab]!++ },
          React.createElement(DownloadStatusButton, { ring: true, onPress: () => undefined }),
        ),
      ),
    );
  });
  unmount = () => act(() => roots.forEach((root) => root.unmount()));

  act(() => downloads.startDownloads());
  // The native queue was read: its transfer shows.
  await until(() => labels()[0] === "Downloads, Paper Harbor, 0% downloaded");
  act(() => downloads.playDownload("d-playing"));
  await until(() => watch.querySelector('[data-testid="watch-audio"]') !== null);
  await act(async () => {
    port.ready();
    port.state(true);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await progress(0);
  expect(labels()[0]).toBe("Downloads, Paper Harbor, 0% downloaded");
  actions = actions.map(() => 0);
  drawn.audio = 0;
});

afterEach(async () => {
  vi.useRealTimers();
  const { stop } = await import("../src/playback.ts");
  await act(async () => stop());
  unmount();
  native.sizeOf = null;
  new Directory(native.root, "documents").delete();
});

describe("ten seconds of a transfer's progress", () => {
  it("draws the Downloads action again only as its percent changes", async () => {
    for (let tick = 1; tick <= TICKS; tick++) {
      await progress(tick * STEP);
      const percent = Math.floor((tick * STEP * 100) / SIZE);
      expect(labels()).toEqual(
        actions.map(() => `Downloads, Paper Harbor, ${percent}% downloaded`),
      );
    }

    // 80 MB of 2 GB: 1%, 2%, 3% and 4%.
    expect(actions).toEqual([4, 4, 4, 4, 4]);
  });

  it("names another transfer at the same percent", async () => {
    await progress(TICKS * STEP);
    expect(labels()[0]).toBe("Downloads, Paper Harbor, 4% downloaded");
    await progress(TICKS * STEP, OTHER);
    expect(labels()[0]).toBe("Downloads, The Tide Table, 4% downloaded");
  });

  it("leaves Watch's text buttons alone, then shows and hides Next as its copy comes and goes", async () => {
    for (let tick = 1; tick <= TICKS; tick++) await progress(tick * STEP);
    expect(drawn.audio).toBe(0);
    expect(next()).toBeNull();

    keep("d-next");
    queue.active = false;
    await act(async () => {
      queue.heard.receipt({
        version: 2,
        ...NEXT,
        receipt: "r",
        attempt: "t",
        sequence: 1,
        received: SIZE,
        outcome: { kind: "complete", size: SIZE, expected: SIZE },
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(next()).not.toBeNull();
    expect(labels()[0]).toBe("Downloads, 1 queued");

    await act(async () => {
      await downloads.removeDownload("d-next");
    });
    expect(next()).toBeNull();
  });
});
