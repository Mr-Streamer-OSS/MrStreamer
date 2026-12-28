import { Window, type HTMLElement } from "happy-dom";
import { act, createElement, Profiler, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fixture } from "./library-fixture.ts";
import type { SeriesFile } from "../src/downloads/series.ts";
import type { DownloadRow } from "../src/downloads/state.ts";
import { colors } from "../src/ui/theme.ts";

// A series' Details over the real Downloads runtime and a fake native ledger: what its episode and
// bulk rows show as the ledger moves, and that they draw again only when that changes.

const route = vi.hoisted(() => ({ params: {} as Record<string, string> }));

/** The native ledger, as `Transfers.kt` keeps it: `beforeEach` gives each call its answer. */
const native = vi.hoisted(() => ({
  rows: [] as import("../src/downloads/state.ts").DownloadRow[],
  free: 1e9,
  snapshot: vi.fn<() => Promise<string>>(),
  command: vi.fn<(id: string, action: string) => Promise<void>>(),
  review: vi.fn<(files: string) => Promise<string>>(),
  admit: vi.fn<(token: string, key: string, expected: string) => Promise<string>>(),
  artwork: vi.fn<(id: string, address: string) => Promise<void>>(),
}));

vi.mock("expo", () => ({
  requireNativeModule: () => ({
    restore: native.snapshot,
    snapshot: native.snapshot,
    command: native.command,
    review: native.review,
    admit: native.admit,
    endReview: async () => {},
    cacheArtwork: native.artwork,
    blockSource: async () => {},
    filePath: async () => "",
  }),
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
const { copyStatus, seriesFiles } = await import("../src/downloads/series.ts");
const window = new Window();

Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const reactDom = "react-dom/client";

const { createRoot } = (await import(reactDom)) as {
  createRoot(container: HTMLElement): { render(node: ReactNode): void; unmount(): void };
};

let root: ReturnType<typeof createRoot> | undefined;
let stop: (() => void) | undefined;

beforeEach(() => {
  const reviews = new Map<string, SeriesFile[]>();
  const answer = () => ({ rows: native.rows, free: native.free });
  native.rows = [];
  native.snapshot.mockReset().mockImplementation(async () => JSON.stringify(answer()));
  native.command.mockReset().mockResolvedValue(undefined);

  // A review saves the series order it is given on the copies already here.
  native.review.mockReset().mockImplementation(async (json) => {
    const files: SeriesFile[] = JSON.parse(json);
    const token = `review ${reviews.size}`;
    reviews.set(token, files);
    native.rows = native.rows.map((row) => {
      const order = files.find((file) => file.key === row.key)?.order;

      return order ? { ...row, order: [...order] } : row;
    });

    return JSON.stringify({ token, snapshot: answer() });
  });

  // An admission goes by the ledger, and is skipped when that isn't what was agreed to.
  native.admit.mockReset().mockImplementation(async (token, key, expected) => {
    const file = reviews.get(token)!.find((entry) => entry.key === key)!;
    const at = native.rows.findIndex((row) => row.key === key);
    const status = copyStatus(native.rows[at]);

    if (status !== expected || status === "held") return "skipped";
    const { artwork } = native.rows[at] ?? {};

    // A replacement keeps the picture its copy had.
    const queued = copy(file.mediaId, {
      ...file,
      ...(artwork && { artwork }),
      order: [...file.order],
      state: "queued",
    });

    native.rows = at < 0 ? [...native.rows, queued] : native.rows.with(at, queued);

    return status === "none" ? "added" : status === "failed" ? "retried" : "replaced";
  });

  native.artwork.mockReset().mockImplementation(async (id, address) => {
    // Fetched all the same, a picture has nowhere to go once its copy was removed.
    if (!native.rows.some((row) => row.id === id)) throw new Error("artwork");
    native.rows = native.rows.map((row) =>
      row.id === id ? { ...row, artwork: `file:${address}` } : row,
    );
  });

  // Only the 1.5 second poll waits for `poll`; everything else goes on by itself.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
  act(() => {
    root?.unmount();
    stop?.();
  });
  window.document.body.innerHTML = "";
  vi.useRealTimers();
});

/** Lets what native already answered reach the screen: its fake answers wait for nothing. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

async function poll() {
  vi.advanceTimersByTime(1500);
  await settle();
}

/** Lets a run's steps, each in its own task, go on until `check` passes. */
async function until(check: () => void) {
  for (const end = performance.now() + 3000; ;) {
    await settle();

    try {
      return check();
    } catch (cause) {
      if (performance.now() > end) throw cause;
    }
  }
}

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
  const { value, containers } = await f.model.details(title);

  if (value?.kind !== "series") throw new Error("series");
  const files = seriesFiles(value, title, containers, "Source", { kind: "series" });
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
    /** The whole series' files: `first`, `second` and `special`. */
    files,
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
  await until(() => expect(shown.textContent).toContain("Couldn't save that change."));
  native.command.mockImplementationOnce(async () => {
    native.rows = [copy("first", { bytes: 10, state: "paused" })];
  });
  await tap("Try again");
  await until(() => expect(shown.textContent).toContain("Paused"));
  expect(shown.textContent).not.toContain("Couldn't save that change.");
  expect(owner.state.get().error).toBeNull();
});

const missing = (order: string[]) =>
  copy("first", { state: "failed", reason: "missing", seriesId: "10", order });

it("replaces a copy with the series order a running bulk download just gave it", async () => {
  const { files, owner, tap } = await details([missing(["first"])]);
  const controller = owner.series();
  const plan = await controller.plan(files);
  const admission = Promise.withResolvers<string>();
  native.admit.mockReturnValueOnce(admission.promise);
  const run = controller.start(plan, false, () => null);
  await until(() => expect(native.admit).toHaveBeenCalledOnce());

  // Details still shows the row it read before the review, and native saves the order it is sent.
  await tap("Replace");
  await until(() => expect(native.rows[0]).toMatchObject({ state: "queued", mediaId: "first" }));
  expect(native.rows[0]!.order).toEqual(["first", "second", "special"]);
  expect(JSON.parse(native.review.mock.lastCall![0])).toEqual([
    missing(["first", "second", "special"]),
  ]);
  admission.resolve("added");
  await act(() => run);
});

it("never replaces a file that changed under a row still saying it is missing", async () => {
  const { owner, tap } = await details([missing(["first"])]);
  native.rows = [{ ...missing(["first"]), reason: "file-changed" }];
  await tap("Replace");
  await until(() => expect(owner.prompt.get()?.kind).toBe("failed"));
  // Replacing deletes a changed file, which its own prompt asks first.
  expect(native.rows[0]).toMatchObject({ state: "failed", reason: "file-changed" });
  act(() => owner.prompt.set(null));
});

it("says a copy couldn't be replaced when the ledger can't be read, and sends nothing", async () => {
  const { owner, tap } = await details([missing(["first"])]);
  native.snapshot.mockRejectedValueOnce(new Error("read"));
  await tap("Replace");
  await until(() => expect(owner.prompt.get()?.kind).toBe("failed"));
  expect(native.review).not.toHaveBeenCalled();
  act(() => owner.prompt.set(null));
});

it.each([
  ["adding", []],
  ["retrying", [copy("first", { state: "failed", reason: "disk" })]],
])("shows each episode as a bulk download is %s it, with nothing else queued", async (_, rows) => {
  const { files, owner, shown } = await details(rows);
  const controller = owner.series();
  const plan = await controller.plan(files.slice(0, 2));
  const admit = native.admit.getMockImplementation()!;
  const answer = Promise.withResolvers<void>();

  // Native has saved the episode, but its answer to that is still on its way.
  native.admit.mockImplementationOnce(async (...args) => {
    const outcome = await admit(...args);
    await answer.promise;

    return outcome;
  });

  const run = controller.start(plan, false, () => null);
  await until(() => expect(native.rows[0]?.state).toBe("queued"));
  expect(shown.textContent).not.toContain("Queued");
  await poll();
  expect(shown.textContent).toContain("Queued");
  expect(shown.textContent).toContain("1 of 3 saved or queued");

  answer.resolve();
  await act(() => run);
  expect(shown.textContent).toContain("2 of 3 saved or queued");
});

it("reads the ledger again after a bulk download's own read failed, until one succeeds", async () => {
  const { files, owner, shown } = await details([]);
  const controller = owner.series();
  const plan = await controller.plan(files.map((file) => ({ ...file, poster: "poster" })));
  const read = native.snapshot.getMockImplementation()!;
  native.snapshot.mockReset().mockRejectedValue(new Error("read"));
  await act(() => controller.start(plan, false, () => null));
  expect(native.rows).toHaveLength(3);

  for (const reads of [2, 3, 4]) {
    await poll();
    expect(native.snapshot).toHaveBeenCalledTimes(reads);
    expect(shown.textContent).toContain("Whole series · 3 episodes");
  }

  native.snapshot.mockImplementation(read);
  await poll();
  expect(shown.textContent).toContain("Queued");
  expect(shown.textContent).toContain("Whole series · 3 of 3 saved or queued");
  await until(() => expect(owner.state.get().rows.every((row) => row.artwork)).toBe(true));

  // Once everything is shown and nothing is on its way, the ledger is left alone.
  native.rows = native.rows.map((row) => ({ ...row, state: "complete" }));
  await poll();
  expect(shown.textContent).toContain("Downloaded");
  native.snapshot.mockClear();
  await poll();
  await poll();
  expect(native.snapshot).not.toHaveBeenCalled();
});

it("reads the ledger once for a bulk download, however many episodes it adds", async () => {
  const { files, owner } = await details([]);
  const controller = owner.series();
  const plan = await controller.plan(files);
  native.snapshot.mockClear();
  await act(() => controller.start(plan, false, () => null));
  await settle();
  expect(owner.state.get().rows).toHaveLength(3);
  expect(native.snapshot).toHaveBeenCalledOnce();
  expect(native.artwork).not.toHaveBeenCalled();
});

it("saves every added episode's poster after a bulk download, then shows them with one read", async () => {
  const { files, owner } = await details([]);

  const many = Array.from({ length: 70 }, (_, at) => ({
    ...files[0]!,
    key: JSON.stringify(["source", "episode", String(at), "mp4"]),
    mediaId: String(at),
    poster: `poster ${at}`,
  }));

  const controller = owner.series();
  const plan = await controller.plan(many);
  native.snapshot.mockClear();
  native.artwork.mockRejectedValueOnce(new Error("artwork"));
  await act(() => controller.start(plan, false, () => null));
  const saved = () => owner.state.get().rows.filter((row) => row.artwork).length;
  // One that couldn't be fetched costs only itself.
  await until(() => expect(saved()).toBe(69));
  expect(native.artwork.mock.calls).toEqual(many.map((file) => [file.mediaId, file.poster]));
  expect(native.snapshot).toHaveBeenCalledTimes(2);
});

/**
 * A finished bulk download of the series, each episode with its own poster or all with `shared`,
 * whose first fetch waits for `fetched`.
 */
async function addedWithPosters(shared?: string) {
  const page = await details([]);
  const { files, owner } = page;
  const controller = owner.series();

  const plan = await controller.plan(
    files.map((file) => ({ ...file, poster: shared ?? `poster of ${file.mediaId}` })),
  );

  const save = native.artwork.getMockImplementation()!;
  const fetched = Promise.withResolvers<void>();
  native.artwork.mockImplementationOnce(async (...args) => {
    await fetched.promise;
    await save(...args);
  });
  await act(() => controller.start(plan, false, () => null));
  await until(() => expect(native.artwork).toHaveBeenCalledOnce());

  return { ...page, fetched };
}

const fetchedFor = () => native.artwork.mock.calls.map(([id]) => id);

it("fetches no poster for a copy removed before its turn", async () => {
  const { fetched, owner } = await addedWithPosters();
  native.rows = native.rows.filter((row) => row.mediaId !== "second");
  await poll();
  fetched.resolve();
  await until(() => expect(owner.state.get().rows.every((row) => row.artwork)).toBe(true));
  expect(fetchedFor()).toEqual(["first", "special"]);
});

it("still fetches the series' poster for the others when a copy goes during its own fetch", async () => {
  const { fetched, owner } = await addedWithPosters("poster");
  native.rows = native.rows.filter((row) => row.mediaId !== "first");
  await poll();
  fetched.resolve();
  await until(() => expect(owner.state.get().rows.every((row) => row.artwork)).toBe(true));
  expect(owner.state.get().rows).toHaveLength(2);
  expect(fetchedFor()).toEqual(["first", "second", "special"]);
});

it("does so too when its cancellation is saved but not read yet", async () => {
  const { fetched, owner } = await addedWithPosters("poster");
  native.command.mockImplementationOnce(async (id) => {
    native.rows = native.rows.filter((row) => row.id !== id);
  });
  const read = native.snapshot.getMockImplementation()!;
  const reading = Promise.withResolvers<void>();
  native.snapshot.mockImplementationOnce(async () => {
    await reading.promise;

    return read();
  });
  const cancelled = owner.command(owner.state.get().rows[0]!, "cancel");

  try {
    await until(() => expect(native.rows).toHaveLength(2));
    fetched.resolve();
    await until(() => expect(fetchedFor()).toEqual(["first", "second", "special"]));
  } finally {
    reading.resolve();
    await act(() => cancelled);
  }

  await until(() =>
    expect(owner.state.get().rows.map((row) => !!row.artwork)).toEqual([true, true]),
  );
});

it("does so too when the read after its cancellation failed", async () => {
  const { fetched, owner } = await addedWithPosters("poster");
  native.command.mockImplementationOnce(async (id) => {
    native.rows = native.rows.filter((row) => row.id !== id);
  });
  native.snapshot.mockRejectedValueOnce(new Error("read"));
  await act(() => owner.command(owner.state.get().rows[0]!, "cancel"));
  // The cancelled copy is still listed here, though native has let it go.
  expect(owner.state.get()).toMatchObject({ error: "read", rows: { length: 3 } });
  fetched.resolve();
  await until(() =>
    expect(owner.state.get().rows.map((row) => !!row.artwork)).toEqual([true, true]),
  );
  expect(fetchedFor()).toEqual(["first", "second", "special"]);
});

it.each(["a pause under way", "a cancellation native refused", "a cancellation native ignored"])(
  "asks a dead address once despite %s for its copy",
  async (command) => {
    const { fetched, owner } = await addedWithPosters("dead");
    const paused = Promise.withResolvers<void>();
    const pausing = command === "a pause under way";

    if (command === "a cancellation native refused")
      native.command.mockRejectedValueOnce(new Error("write"));
    else if (pausing) native.command.mockReturnValueOnce(paused.promise);
    // Native leaves a copy that finished meanwhile as it is, without an error.
    else native.rows = native.rows.with(0, { ...native.rows[0]!, state: "complete" });

    const commanded = owner.command(owner.state.get().rows[0]!, pausing ? "pause" : "cancel");

    try {
      await until(() => expect(native.command).toHaveBeenCalledOnce());

      if (!pausing) await act(() => commanded);
      fetched.reject(new Error("artwork"));
      await settle();
      await settle();
      expect(fetchedFor()).toEqual(["first"]);
    } finally {
      paused.resolve();
      await act(() => commanded);
    }
  },
);

it("keeps the picture of a replaced copy instead of fetching it again", async () => {
  const { owner, tap } = await details([
    { ...missing(["first"]), poster: "poster", artwork: "file:poster" },
  ]);

  await tap("Replace");
  await until(() => expect(owner.state.get().rows[0]).toMatchObject({ state: "queued" }));
  await settle();
  expect(owner.state.get().rows[0]!.artwork).toBe("file:poster");
  expect(native.artwork).not.toHaveBeenCalled();
});

it("asks once for a series poster that can't be fetched, and reads nothing for it", async () => {
  const { files, owner } = await details([]);
  const controller = owner.series();
  const plan = await controller.plan(files.map((file) => ({ ...file, poster: "dead" })));
  native.artwork.mockReset().mockRejectedValue(new Error("artwork"));
  native.snapshot.mockClear();
  await act(() => controller.start(plan, false, () => null));
  await settle();
  expect(native.artwork).toHaveBeenCalledOnce();
  expect(native.snapshot).toHaveBeenCalledOnce();
});

it("shows fetched posters with a later poll when the read for them failed", async () => {
  const { fetched, owner } = await addedWithPosters();
  // Nothing is queued or downloading any more, so only the posters are left to show.
  native.rows = native.rows.map((row) => ({ ...row, state: "complete" }));
  await poll();
  native.snapshot.mockRejectedValueOnce(new Error("read"));
  fetched.resolve();
  await until(() => expect(owner.state.get().error).toBe("read"));
  expect(owner.state.get().rows.some((row) => row.artwork)).toBe(false);
  await poll();
  expect(owner.state.get().rows.every((row) => row.artwork)).toBe(true);
});

it("fetches posters after whichever read first shows their copies", async () => {
  const { files, owner } = await details([]);
  const controller = owner.series();
  const plan = await controller.plan(files.map((file) => ({ ...file, poster: "poster" })));
  native.snapshot.mockRejectedValueOnce(new Error("read"));
  await act(() => controller.start(plan, false, () => null));
  expect(native.artwork).not.toHaveBeenCalled();
  // Downloads' own Try again, with nothing under way for a poll to follow.
  native.rows = native.rows.map((row) => ({ ...row, state: "paused" }));
  await act(() => owner.retry());
  await until(() => expect(owner.state.get().rows.every((row) => row.artwork)).toBe(true));
  expect(fetchedFor()).toEqual(["first", "second", "special"]);
});

it("fetches the poster of a copy a poll showed before native said it was added", async () => {
  const { files, owner, shown } = await details([]);
  const controller = owner.series();
  const plan = await controller.plan([{ ...files[0]!, poster: "poster" }]);
  const admit = native.admit.getMockImplementation()!;
  const answer = Promise.withResolvers<void>();
  native.admit.mockImplementationOnce(async (...args) => {
    const outcome = await admit(...args);
    await answer.promise;

    return outcome;
  });
  const run = controller.start(plan, false, () => null);
  await until(() => expect(native.rows).toHaveLength(1));
  await poll();
  expect(shown.textContent).toContain("Queued");
  answer.resolve();
  await act(() => run);
  await until(() => expect(owner.state.get().rows[0]!.artwork).toBeDefined());
});

it("stops fetching posters once nothing uses Downloads, and goes on when something does", async () => {
  const { fetched, owner } = await addedWithPosters();
  act(() => stop?.());
  native.snapshot.mockClear();
  fetched.resolve();
  await settle();
  await settle();
  expect(fetchedFor()).toEqual(["first"]);
  expect(native.snapshot).not.toHaveBeenCalled();
  act(() => {
    stop = owner.start();
  });
  await until(() => expect(owner.state.get().rows.every((row) => row.artwork)).toBe(true));
  expect(fetchedFor()).toEqual(["first", "second", "special"]);
});
