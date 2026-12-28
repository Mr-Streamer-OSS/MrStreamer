import { Window, type HTMLElement } from "happy-dom";
import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { TitleKind } from "@mrstreamer/contracts/ondemand";
import type { ProviderDetails } from "@mrstreamer/core/provider";
import { xtreamProvider } from "@mrstreamer/core/xtream";
import { libraryModel, type LibraryModel } from "../src/library/model.ts";
import type { DownloadRow } from "../src/downloads/state.ts";

// What a Download tapped in Details asks the provider for, and which file it queues. The real
// screen, Downloads runtime, library and Xtream adapter, over a fake provider and native ledger.

const scenario = vi.hoisted(() => ({
  model: undefined as LibraryModel | undefined,
  params: {} as Record<string, string>,
}));

const native = vi.hoisted(() => ({
  rows: [] as import("../src/downloads/state.ts").DownloadRow[],
  enqueue: vi.fn<(json: string) => Promise<string>>(),
}));

vi.mock("expo", () => {
  const snapshot = async () => JSON.stringify({ rows: native.rows, free: 1e9 });

  return {
    requireNativeModule: () => ({
      restore: snapshot,
      snapshot,
      enqueue: native.enqueue,
      cacheArtwork: async () => {},
      blockSource: async () => {},
      filePath: async () => "",
    }),
  };
});

vi.mock("expo-router", () => ({
  useLocalSearchParams: () => scenario.params,
  useSegments: () => ["(tabs)", "library", "details"],
  useIsFocused: () => true,
  router: { setParams: vi.fn(), push: vi.fn(), navigate: vi.fn(), back: vi.fn() },
}));

vi.mock("../src/library/runtime.ts", async (original) => ({
  ...(await original<typeof import("../src/library/runtime.ts")>()),
  library: () => scenario.model!,
}));

vi.mock("../src/bootstrap/sources.ts", () => ({
  sources: {
    state: { get: () => ({ kind: "ready", sources: [{ id: "source", label: "Provider" }] }) },
  },
}));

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
  }

  const view = (tag: string) => (p: Props) =>
    h(tag, { "aria-label": p.accessibilityLabel, onClick: p.onPress }, p.children);

  return {
    View: view("div"),
    Text: view("span"),
    ScrollView: view("div"),
    KeyboardAvoidingView: view("div"),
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

const DAY = 24 * 60 * 60_000;
const kinds = ["movie", "series"] as const;

/** The Downloads runtime is one for the file, so each test has titles of its own. */
let made = 0;

/** One movie and a series of one episode, from the real adapter over a counted HTTP. */
function provider() {
  const id = String(++made);
  const episodeId = `${id}-1`;

  /** The details requests the provider got, by login: "first get_vod_info 1". */
  const asked: string[] = [];

  const now = {
    /** The file type the provider names for the movie and the episode, in lists and details. */
    container: "mkv",
    /** Details name no type for either file. */
    unnamed: false,
    offline: false,
    time: Date.UTC(2026, 11, 28),
  };

  /** Runs once the provider has made up its answer about a title, before that is sent. */
  const during = { details: async () => {} };

  async function answer(query: URLSearchParams) {
    const action = query.get("action") ?? "authenticate";
    const container_extension = now.container;

    if (action.includes("info")) {
      asked.push(
        `${query.get("username")} ${action} ${query.get("vod_id") ?? query.get("series_id")}`,
      );

      if (now.offline) throw new Error("Offline");

      const value =
        action === "get_vod_info"
          ? { info: { duration_secs: 5400 }, movie_data: { container_extension } }
          : {
              info: {},
              seasons: [],
              episodes: {
                "2": [
                  { id: episodeId, season: 2, episode_num: 3, title: "Three", container_extension },
                ],
              },
            };

      await during.details();

      return value;
    }

    if (action === "get_vod_streams")
      return [{ stream_id: id, name: "Movie", container_extension }];

    if (action === "get_series") return [{ series_id: id, name: "Series" }];

    return action.includes("categories") ? [] : { user_info: { auth: 1, status: "Active" } };
  }

  const login = (username: string) =>
    xtreamProvider(
      { server: "https://provider.invalid", username, password: "password" },
      {
        fetch: async (input) => Response.json(await answer(new URL(String(input)).searchParams)),
        userAgent: "test",
      },
    );

  const blank = (details: ProviderDetails): ProviderDetails => ({
    ...details,
    container: null,
    episodes: details.episodes.map((episode) => ({ ...episode, container: " " })),
  });

  let reader = login("first");

  const model = libraryModel({
    language: () => "en",
    now: () => now.time,
    sources: () => [
      {
        id: "source",
        label: "Provider",
        reader,
        catalogue: () => reader.onDemandCatalogue(),
        details: async (kind: TitleKind, id: string) => {
          const details = await (kind === "movie"
            ? reader.movieDetails(id)
            : reader.seriesDetails(id));

          return now.unnamed ? blank(details) : details;
        },
      },
    ],
  });

  return {
    ids: { movie: id, series: episodeId },
    asks: { movie: `get_vod_info ${id}`, series: `get_series_info ${id}` },
    asked,
    now,
    during,
    model,
    signInAgain: () => {
      reader = login("second");
    },
  };
}

let from: ReturnType<typeof provider>;
let root: ReturnType<typeof createRoot> | undefined;
let stop: (() => void) | undefined;

beforeEach(async () => {
  from = provider();
  scenario.model = from.model;
  await from.model.refresh();
  native.rows = [];

  native.enqueue.mockReset().mockImplementation(async (json) => {
    const file: Omit<DownloadRow, "id" | "state" | "bytes" | "total" | "reason"> = JSON.parse(json);
    const id = `copy ${native.rows.length}`;
    native.rows = [
      ...native.rows,
      { ...file, id, state: "queued", bytes: 0, total: 0, reason: "" },
    ];

    return id;
  });
});

afterEach(() => {
  act(() => {
    root?.unmount();
    stop?.();
  });
  from.model.dispose();
  window.document.body.innerHTML = "";
});

/** Lets the steps of what is under way, each in its own task, go on until `check` passes. */
async function until(check: () => void) {
  for (const end = performance.now() + 1000; ;) {
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

    try {
      return check();
    } catch (cause) {
      if (performance.now() > end) throw cause;
    }
  }
}

/** Opens Details of the movie or the series, up to its first request. */
async function open(kind: TitleKind) {
  const title = from.model.made(kind).list("all")[0]!;
  scenario.params = { kind, title: title.key };
  const shown = window.document.createElement("div");
  window.document.body.append(shown);
  root = createRoot(shown);
  const owner = downloads();

  await act(async () => {
    stop = owner.start();
    root?.render(createElement(DetailsScreen, { model: from.model }));
  });

  // The runtime is one for the file, so this test's empty ledger is read by a refresh.
  await act(() => owner.refresh());

  /** An episode's copy adds its name to the label: "Try again, S2 E3, Episode 3". */
  const button = (label: string) =>
    Array.from(shown.querySelectorAll("button")).find(
      (each) => each.getAttribute("aria-label")?.split(", ")[0] === label,
    );

  return {
    owner,
    shown,
    button,
    async tap(label: string) {
      const found = button(label);

      if (!found) throw new Error(`Missing ${label}`);
      await act(async () => found.click());
    },
  };
}

/** Details of the movie or the series, once its provider answered. */
async function opened(kind: TitleKind) {
  const screen = await open(kind);
  await until(() => {
    expect(screen.shown.textContent).not.toContain("Loading…");
    expect(screen.button("Download")).toBeDefined();
  });
  expect(from.asked).toEqual([`first ${from.asks[kind]}`]);
  from.asked.length = 0;

  return screen;
}

/** Sends the Download a row of the movie or the episode would, also before Details has its rows. */
async function download(kind: TitleKind) {
  const { libraryIntents } = await import("../src/library/intents.ts");
  const title = from.model.made(kind).list("all")[0]!;

  const media = {
    sourceId: "source",
    titleKey: title.key,
    titleId: title.id,
    version: title.versions[0]!,
    ...(kind === "movie" ? { kind } : { kind: "episode" as const, episodeId: from.ids.series }),
  };

  await act(async () => libraryIntents.state.get().download!({ action: "download", media }));
}

/** Holds the provider's next answer about a title, made up when it is asked, until released. */
function held() {
  const gate = Promise.withResolvers<void>();
  onTestFinished(() => gate.resolve());
  from.during.details = () => {
    from.during.details = async () => {};

    return gate.promise;
  };

  return () => act(async () => gate.resolve());
}

/** What native was asked to queue, once it was `times` times. */
async function queued(times = 1) {
  await until(() => expect(native.enqueue).toHaveBeenCalledTimes(times));

  return JSON.parse(native.enqueue.mock.lastCall![0]);
}

it.each([
  ["movie", { duration: 5400 }],
  ["series", { season: 2, episode: 3, episodeName: "Episode 3" }],
] as const)(
  "queues a file of the %s Details shows without asking the provider again",
  async (kind, facts) => {
    const { tap, shown } = await opened(kind);
    from.now.time += DAY - 1;
    await tap("Download");
    const media = kind === "movie" ? "movie" : "episode";

    expect(await queued()).toMatchObject({
      key: JSON.stringify(["source", media, from.ids[kind], "mkv"]),
      sourceId: "source",
      sourceLabel: "Provider",
      kind: media,
      mediaId: from.ids[kind],
      container: "mkv",
      title: kind === "movie" ? "Movie" : "Series",
      ...facts,
    });
    await until(() => expect(shown.textContent).toContain("Queued"));
    expect(from.asked).toEqual([]);
  },
);

it.each(kinds)(
  "queues the file type refreshed lists brought for a %s, not the old",
  async (kind) => {
    const { tap } = await opened(kind);
    from.now.container = "mp4x";
    await act(() => from.model.refresh());
    expect(from.asked).toEqual([]);
    await tap("Download");
    expect(await queued()).toMatchObject({
      key: expect.stringContaining('"mp4x"'),
      container: "mp4x",
    });
    expect(from.asked).toEqual([`first ${from.asks[kind]}`]);
  },
);

it.each(kinds)(
  "asks again for a %s whose lists were refreshed while Details was being read",
  async (kind) => {
    const releaseOld = held();
    const { shown, button } = await open(kind);
    from.now.container = "mp4x";
    await act(() => from.model.refresh());
    await download(kind);
    expect(await queued()).toMatchObject({ container: "mp4x" });
    expect(from.asked).toEqual([`first ${from.asks[kind]}`, `first ${from.asks[kind]}`]);

    // The old answer comes last, and doesn't take the place of the one the new lists got.
    await releaseOld();
    await until(() => expect(shown.textContent).not.toContain("Loading…"));
    native.rows = [];
    await act(() => downloads().refresh());
    await until(() => expect(button("Download")).toBeDefined());
    await act(async () => button("Download")!.click());
    expect(await queued(2)).toMatchObject({ container: "mp4x" });
    expect(from.asked).toHaveLength(2);
  },
);

it.each([
  ["movie", "1 h 30 min"],
  ["series", "Episode 3"],
] as const)(
  "queues what the new lists got for a %s, though the read before them answers first",
  async (kind, fact) => {
    const releaseOld = held();
    const { shown, tap, button } = await open(kind);
    from.now.container = "mp4x";
    await act(() => from.model.refresh());
    const releaseNew = held();
    await download(kind);
    await until(() => expect(from.asked).toHaveLength(2));

    // Details still shows what it was told, which nothing else goes by.
    await releaseOld();
    await until(() => expect(shown.textContent).toContain(fact));
    expect(native.enqueue).not.toHaveBeenCalled();

    await releaseNew();
    expect(await queued()).toMatchObject({
      key: expect.stringContaining('"mp4x"'),
      container: "mp4x",
    });

    // The new answer is the one kept, for another tap to go by.
    native.rows = [];
    await act(() => downloads().refresh());
    await until(() => expect(button("Download")).toBeDefined());
    await tap("Download");
    expect(await queued(2)).toMatchObject({ container: "mp4x" });
    expect(from.asked).toHaveLength(2);
  },
);

it.each(kinds)("keeps no older read of a %s once a later one failed", async (kind) => {
  const title = from.model.made(kind).list("all")[0]!;
  const file = from.ids[kind];
  const releaseOld = held();
  const old = from.model.details(title);
  await until(() => expect(from.asked).toHaveLength(1));

  from.now.offline = true;
  expect(await from.model.details(title, undefined, { fresh: true })).toMatchObject({
    providerFailed: true,
  });
  from.now.offline = false;
  from.now.container = "mp4x";
  await releaseOld();
  const { containers, providerFailed } = await old;
  expect(containers.get(file)).toBe("mkv");
  expect(providerFailed).toBe(false);

  const next = await from.model.details(title, undefined, { reuseFor: file });
  expect(next.containers.get(file)).toBe("mp4x");
  expect(from.asked).toHaveLength(3);
});

it.each(kinds)("asks the new login about a %s Details read with the old one", async (kind) => {
  const { shown, tap, button } = await opened(kind);
  const title = from.model.made(kind).list("all")[0]!;
  from.signInAgain();
  // Until the new login's lists are in, the title isn't this login's to download.
  await tap("Download");
  await until(() => expect(shown.textContent).toContain("no longer lists this title"));
  expect(native.enqueue).not.toHaveBeenCalled();
  expect(from.asked).toEqual([]);

  // Whatever asks for details by then goes to the new login all the same.
  await from.model.details(title, undefined, { reuseFor: from.ids[kind] });
  expect(from.asked).toEqual([`second ${from.asks[kind]}`]);

  await act(() => from.model.refresh());
  await until(() => expect(button("Try again")).toBeDefined());
  await tap("Try again");
  expect(await queued()).toMatchObject({ mediaId: from.ids[kind], container: "mkv" });
  expect(from.asked).not.toContain(`first ${from.asks[kind]}`);
});

it.each([
  ["a day old", DAY],
  ["of later than the clock says", -1],
])("asks again when the details are %s", async (_, passed) => {
  for (const kind of kinds) {
    from.asked.length = 0;
    const { tap } = await opened(kind);
    from.now.time += passed;
    from.now.container = "mp4x";
    await tap("Download");
    expect(await queued()).toMatchObject({ container: "mp4x" });
    expect(from.asked).toEqual([`first ${from.asks[kind]}`]);
    from.now.container = "mkv";
    native.enqueue.mockClear();
    act(() => root?.unmount());
  }
});

it.each(kinds)("asks again when the last read of a %s failed", async (kind) => {
  const { tap, shown } = await opened(kind);
  from.now.offline = true;
  await act(() => from.model.details(from.model.made(kind).list("all")[0]!));
  from.now.offline = false;
  from.now.container = "mp4x";
  expect(shown.textContent).not.toContain("Loading…");
  from.asked.length = 0;
  await tap("Download");
  expect(await queued()).toMatchObject({ container: "mp4x" });
  expect(from.asked).toEqual([`first ${from.asks[kind]}`]);
});

it("asks again for a movie whose details failed to open", async () => {
  from.now.offline = true;
  const { tap, shown } = await opened("movie");
  expect(shown.textContent).toContain("Couldn't load details.");
  from.now.offline = false;
  await tap("Download");
  expect(await queued()).toMatchObject({ container: "mkv", duration: 5400 });
  expect(from.asked).toEqual([`first ${from.asks.movie}`]);
});

it.each(kinds)("asks again when the details name no type for a %s file", async (kind) => {
  from.now.unnamed = true;
  const { tap } = await opened(kind);
  from.now.unnamed = false;
  from.now.container = "mp4x";
  await tap("Download");
  expect(await queued()).toMatchObject({ container: "mp4x" });
  expect(from.asked).toEqual([`first ${from.asks[kind]}`]);
});

it.each(kinds)(
  "asks the provider afresh at every Try again of a %s, there or in Downloads",
  async (kind) => {
    const { owner, tap, button } = await opened(kind);
    native.enqueue.mockRejectedValueOnce(new Error("disk"));
    await tap("Download");
    expect(await queued()).toMatchObject({ container: "mkv" });
    expect(from.asked).toEqual([]);

    from.now.container = "avi";
    native.enqueue.mockRejectedValueOnce(new Error("disk"));
    await until(() => expect(button("Try again")).toBeDefined());
    await tap("Try again");
    expect(await queued(2)).toMatchObject({ container: "avi" });
    expect(from.asked).toEqual([`first ${from.asks[kind]}`]);

    from.now.container = "mp4x";
    await until(() => expect(owner.state.get().error).toBe("write"));
    await act(() => owner.retry());
    expect(await queued(3)).toMatchObject({ container: "mp4x" });
    expect(from.asked).toEqual([`first ${from.asks[kind]}`, `first ${from.asks[kind]}`]);
    expect(owner.state.get().error).toBeNull();
  },
);

it.each(kinds.flatMap((kind) => [[kind, "Details"] as const, [kind, "Downloads"] as const]))(
  "has Try again of a %s in %s send its own request while an older read is under way",
  async (kind, place) => {
    const { owner, tap, button } = await opened(kind);
    native.enqueue.mockRejectedValueOnce(new Error("disk"));
    await tap("Download");
    await until(() => expect(button("Try again")).toBeDefined());

    const releaseOld = held();
    const old = from.model.details(from.model.made(kind).list("all")[0]!);
    await until(() => expect(from.asked).toHaveLength(1));
    from.now.container = "mp4x";

    if (place === "Details") await tap("Try again");
    // Joining the older read, this would wait for it.
    else await act(async () => void owner.retry());
    expect(await queued(2)).toMatchObject({ container: "mp4x" });
    expect(from.asked).toHaveLength(2);
    await releaseOld();
    await old;
  },
);

it.each(kinds)("asks afresh when Downloads retries a %s first", async (kind) => {
  const { owner, tap } = await opened(kind);
  native.enqueue.mockRejectedValueOnce(new Error("disk"));
  await tap("Download");
  await until(() => expect(owner.state.get().error).toBe("write"));
  from.now.container = "mp4x";
  await act(() => owner.retry());
  expect(await queued(2)).toMatchObject({ container: "mp4x" });
  expect(from.asked).toEqual([`first ${from.asks[kind]}`]);
});
