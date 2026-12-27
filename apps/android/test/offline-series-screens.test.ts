import { Window, type HTMLElement } from "happy-dom";
import { act, createElement, Fragment, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { resolveLanguage, setLanguage } from "@mrstreamer/core/i18n";
import { fixture } from "./library-fixture.ts";
import { store } from "../src/platform/store.ts";
import type { DownloadRow, DownloadState } from "../src/downloads/state.ts";
import type { ReplacePrompt } from "../src/downloads/replace.ts";

// The bulk series rows, their sheet and result, and Replace, as Details and Downloads render them,
// driving the real series controller over a fake native port.

const navigation = vi.hoisted(() => ({ focused: true, segments: ["(tabs)", "series", "details"] }));

vi.mock("expo-router", () => ({
  useIsFocused: () => navigation.focused,
  useSegments: () => navigation.segments,
  router: { navigate: vi.fn() },
}));

vi.mock("@expo/vector-icons/MaterialIcons", () => ({ default: () => null }));

vi.mock("../src/bootstrap/sources.ts", () => ({ sources: {} }));

vi.mock("../src/platform/storage.ts", () => ({
  readJson: () => ({}),
  readJsonResult: () => ({ kind: "read", value: {} }),
  writeJson: () => {
    throw new Error("Read only");
  },
}));

vi.mock("react-native-safe-area-context", async () => {
  const insets = { top: 0, left: 0, right: 0, bottom: 0 };

  return {
    useSafeAreaInsets: () => insets,
    SafeAreaProvider: ({ children }: { children: ReactNode }) => children,
  };
});

vi.mock("react-native", async () => {
  const { createElement: h } = await import("react");

  interface Props {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { disabled?: boolean };
    disabled?: boolean;
    onPress?(): void;
    visible?: boolean;
  }

  const view = (tag: string) => (p: Props) =>
    h(
      tag,
      {
        "aria-label": p.accessibilityLabel,
        role: p.accessibilityRole,
        disabled: p.disabled,
        onClick: p.disabled ? undefined : p.onPress,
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
    useWindowDimensions: () => ({ width: 412, height: 900, fontScale: 1 }),
  };
});

const { seriesDownloads, seriesFiles, seriesOwner } = await import("../src/downloads/series.ts");

const { SeriesDialogs, SeriesDownloadRow, SeriesDownloadScope } =
  await import("../src/downloads/series-download.tsx");

const { askReplace } = await import("../src/downloads/replace.ts");
const { router } = await import("expo-router");
const window = new Window();

Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const reactDom = "react-dom/client";

const { createRoot } = (await import(reactDom)) as {
  createRoot(container: HTMLElement): {
    render(node: ReactNode): void;
    unmount(): void;
  };
};

let root: ReturnType<typeof createRoot> | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  window.document.body.innerHTML = "";
  seriesOwner.set(undefined);
  navigation.focused = true;
  navigation.segments = ["(tabs)", "series", "details"];
  setLanguage(resolveLanguage("en-US", []));
  vi.mocked(router.navigate).mockClear();
});

async function series() {
  const f = fixture();
  await f.model.refresh();
  const title = f.model.made("series").list("all")[0]!;
  const details = await f.model.details(title);

  if (details.value?.kind !== "series") throw new Error("series");

  const files = seriesFiles(details.value, title, details.containers, "Source", {
    kind: "series",
  });

  const row = (mediaId: string, extra: Partial<DownloadRow>): DownloadRow => {
    const file = files.find((f) => f.mediaId === mediaId)!;

    return {
      id: mediaId,
      state: "complete",
      bytes: 8,
      total: 8,
      reason: "",
      ...file,
      order: [...file.order],
      ...extra,
    };
  };

  return { details: details.value, containers: details.containers, title, files, row };
}

/** Downloads as Details sees it: `rows` on this device, a native port `admit` answers. */
function owner(rows: DownloadRow[], admit: (key: string, expected: string) => Promise<string>) {
  const state = store<DownloadState>({
    rows,
    free: 1,
    loading: false,
    notifications: true,
    error: null,
  });

  const admitted: string[] = [];
  const playing = new Set<string>();

  const value = {
    state,
    prompt: store<ReplacePrompt | null>(null),
    replace: vi.fn(async (_row: DownloadRow) => "replaced"),
    series: () =>
      seriesDownloads(
        {
          review: async () =>
            JSON.stringify({ token: "review", snapshot: { rows: state.get().rows, free: 1 } }),
          admit: async (_token, key, expected) => {
            admitted.push(key);

            return admit(key, expected);
          },
          endReview: async () => {},
        },
        async (row) => !playing.has(row.id),
        async () => {},
      ),
  };

  seriesOwner.set(value);

  return { value, admitted, playing };
}

function show(node: ReactNode) {
  const container = window.document.createElement("div");
  window.document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(createElement(Fragment, null, node, createElement(SeriesDialogs))));

  return container;
}

async function press(container: HTMLElement, label: string) {
  const button = Array.from(container.querySelectorAll("button")).find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === label,
  );

  if (!button) throw new Error(`Missing ${label}`);
  await act(async () => button.click());
}

const dialog = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("dialog"))
    .map((d) => d.textContent)
    .join("\n");

const reader = {};

const seasonLabel = (n: number) => (n === 0 ? "Specials" : `Season ${n}`);

/** The whole series' bulk row on Details for the fixture series `s`. */
const seriesRow = (s: Awaited<ReturnType<typeof series>>, versionLabel = "Full HD") =>
  createElement(
    SeriesDownloadScope,
    null,
    createElement(SeriesDownloadRow, {
      details: s.details,
      version: s.title,
      containers: s.containers,
      seasonLabel,
      versionLabel,
      sourceLabel: "Source",
      reader: () => reader,
    }),
  );

it("reviews the whole series with Specials and exact counts, then reports what it queued", async () => {
  const s = await series();

  const { admitted } = owner(
    [s.row("first", {}), s.row("special", { state: "failed", reason: "missing" })],
    async (_key, expected) => (expected === "missing" ? "replaced" : "added"),
  );

  const shown = show(seriesRow(s, "Full HD · English sound"));

  expect(shown.textContent).toContain("Whole series · 1 of 3 saved or queued");
  await press(shown, "Review series download");
  const sheet = dialog(shown);
  expect(sheet).toContain(`Download all of ${s.details.title.title}?`);
  expect(sheet).toContain("Full HD · English sound");
  expect(sheet).toContain("3 episodes in 3 seasons.");

  // Each season's count in the tabs' order, Specials included.
  const seasons = s.details.seasons.map((season) => seasonLabel(season.number));
  expect(seasons).toContain("Specials");
  const at = seasons.map((label) => sheet.indexOf(`${label}1 episode`));
  expect(at.every((index) => index >= 0)).toBe(true);
  expect([...at].sort((a, b) => a - b)).toEqual(at);

  expect(sheet).toContain("1 already saved or queued.");
  expect(sheet).toContain("1 saved file is missing.");
  expect(sheet).toContain("Size unavailable. Uses the selected version.");
  await press(shown, "Download 1 and replace 1 missing");
  await vi.waitFor(() => expect(dialog(shown)).toContain("1 queued. 1 replaced."));
  // The saved copy isn't asked for again, and the series queues in its own order.
  expect(admitted).toEqual(s.files.filter((f) => f.mediaId !== "first").map((f) => f.key));
  expect(dialog(shown)).toContain(s.details.title.title);
  expect(dialog(shown)).not.toContain("Retry failed");
  await press(shown, "Open Downloads");
  expect(router.navigate).toHaveBeenCalledWith("/series/downloads");
  expect(dialog(shown)).toBe("");
});

it("cancels only what isn't queued yet, in Dutch, and says so", async () => {
  setLanguage(resolveLanguage("nl-NL", []));
  const s = await series();
  let release: (value: string) => void = () => {};

  const { admitted } = owner(
    [],
    () =>
      new Promise<string>((resolve) => {
        release = resolve;
      }),
  );

  const shown = show(seriesRow(s));

  expect(shown.textContent).toContain("Hele serie · 3 afleveringen");
  await press(shown, "Serie downloaden bekijken");
  await press(shown, "3 afleveringen downloaden");
  await vi.waitFor(() => expect(admitted).toHaveLength(1));
  expect(shown.textContent).toContain("1 van 3 toevoegen");
  expect(shown.textContent).toContain("Stopt als je deze serie verlaat");
  await press(shown, "De rest annuleren");
  await act(async () => release("added"));
  await vi.waitFor(() =>
    expect(dialog(shown)).toContain("1 in de wachtrij gezet. Geannuleerd vóór 2 afleveringen."),
  );
  expect(admitted).toHaveLength(1);
  await press(shown, "OK");
  expect(dialog(shown)).toBe("");
});

it("leaves changed files to their own Replace and a playing copy as it is", async () => {
  const s = await series();

  const { admitted, playing } = owner(
    [
      s.row("first", { state: "failed", reason: "file-changed" }),
      s.row("special", { state: "failed", reason: "missing" }),
    ],
    async () => "added",
  );

  playing.add("special");

  const shown = show(seriesRow(s));

  await press(shown, "Review series download");
  expect(dialog(shown)).toContain("1 saved file changed. Replace it in Downloads.");
  await press(shown, "Download 1 and replace 1 missing");
  await vi.waitFor(() =>
    expect(dialog(shown)).toContain("1 queued. 1 changed meanwhile and stayed as they were."),
  );
  expect(admitted).toEqual([s.files.find((f) => f.mediaId === "second")!.key]);
  await press(shown, "OK");
});

it("replaces a missing file at once and asks before replacing a changed one", async () => {
  const s = await series();
  const { value } = owner([], async () => "added");
  const shown = show(null);

  askReplace(value, s.row("special", { state: "failed", reason: "missing" }));
  expect(value.replace).toHaveBeenCalledTimes(1);
  expect(dialog(shown)).toBe("");

  value.replace.mockResolvedValueOnce("playing");
  await act(async () =>
    askReplace(value, s.row("first", { state: "failed", reason: "file-changed" })),
  );
  const asked = dialog(shown);
  expect(asked).toContain(`Replace the copy of ${s.details.title.title} S1 E1?`);
  expect(asked).toContain(
    "Its file changed on this device. Replacing deletes it and downloads S1 E1 again in the same version.",
  );
  expect(value.replace).toHaveBeenCalledTimes(1);
  await press(shown, "Replace");
  expect(value.replace).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(dialog(shown)).toContain("Stop playing this copy first."));
});

it("never counts changed-only copies as saved", async () => {
  const s = await series();
  owner(
    s.files.map((f) => s.row(f.mediaId, { state: "failed", reason: "file-changed" })),
    async () => "added",
  );
  const shown = show(seriesRow(s));
  await press(shown, "Review series download");
  expect(dialog(shown)).not.toContain("All 3 episodes are saved or queued.");
  expect(dialog(shown)).toContain("3 saved files changed.");
});

it.each(["tab", "downloads", "watch", "offline", "season", "tablet"])(
  "keeps only the allowed series context alive on %s navigation",
  async (move) => {
    const s = await series();
    let release!: (value: string) => void;

    const { admitted } = owner(
      [],
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    const details =
      move === "season"
        ? {
            ...s.details,
            seasons: [
              {
                ...s.details.seasons[0]!,
                number: 1,
                episodes: s.details.seasons
                  .flatMap((season) => season.episodes)
                  .map((episode) => ({ ...episode, season: 1 })),
              },
            ],
          }
        : s.details;

    const screen = (inline = false, season?: number) =>
      createElement(
        SeriesDownloadScope,
        null,
        createElement(
          inline ? "aside" : "main",
          null,
          createElement(SeriesDownloadRow, {
            key: String(season),
            details,
            version: s.title,
            containers: s.containers,
            seasonLabel,
            versionLabel: "Full HD",
            sourceLabel: "Source",
            reader: () => reader,
            inline,
            season,
          }),
        ),
      );

    const shown = show(screen(false, move === "season" ? 1 : undefined));
    await press(shown, move === "season" ? "Download remaining" : "Review series download");
    await press(shown, "Download 3 episodes");
    await vi.waitFor(() => expect(admitted).toHaveLength(1));

    if (move === "tab") {
      navigation.focused = false;
      navigation.segments = ["(tabs)", "movies"];
    }

    if (move === "downloads") {
      navigation.focused = false;
      navigation.segments = ["(tabs)", "series", "downloads"];
    }

    if (move === "watch" || move === "offline") {
      navigation.focused = false;
      navigation.segments = move === "watch" ? ["watch"] : ["offline", "play"];
    }

    await act(async () =>
      root?.render(screen(move === "tablet", move === "season" ? 2 : undefined)),
    );

    if (move === "season") {
      expect(shown.textContent).not.toContain("Adding");
      expect(shown.textContent).not.toContain("Cancel remaining");
    }

    await act(async () => release("added"));

    if (move === "tab") {
      await vi.waitFor(() => expect(shown.textContent).not.toContain("Adding"));
      expect(admitted).toHaveLength(1);
    } else {
      await vi.waitFor(() => expect(admitted).toHaveLength(2));
      await act(async () => release("added"));
      await vi.waitFor(() => expect(admitted).toHaveLength(3));
      await act(async () => release("added"));
      await vi.waitFor(() => expect(shown.textContent).not.toContain("Cancel remaining"));
    }
  },
);

it("isolates season download controllers when switching tabs with the same caller key", async () => {
  const s = await series();
  const base = s.details.seasons.flatMap((season) => season.episodes);

  const season1Episodes = [
    { ...base[0]!, id: "s1e1", season: 1, episode: 1, title: "S1 E1" },
    { ...base[0]!, id: "s1e2", season: 1, episode: 2, title: "S1 E2" },
  ];

  const season2Episodes = [
    { ...base[1]!, id: "s2e1", season: 2, episode: 1, title: "S2 E1" },
    { ...base[1]!, id: "s2e2", season: 2, episode: 2, title: "S2 E2" },
  ];

  const details = {
    ...s.details,
    seasons: [
      { ...s.details.seasons[0]!, number: 1, episodes: season1Episodes },
      { ...s.details.seasons[1]!, number: 2, episodes: season2Episodes },
    ],
  };

  const containers = new Map<string, string>([
    ["s1e1", "mp4"],
    ["s1e2", "mp4"],
    ["s2e1", "mp4"],
    ["s2e2", "mp4"],
  ]);

  const pending: Array<(value: string) => void> = [];

  const { admitted } = owner(
    [],
    () =>
      new Promise((resolve) => {
        pending.push(resolve);
      }),
  );

  // Matches Details in screens.tsx: key stays on the series while `season` changes between tabs.
  const screen = (season: number) =>
    createElement(
      SeriesDownloadScope,
      null,
      createElement(SeriesDownloadRow, {
        key: s.details.title.key,
        details,
        version: s.title,
        containers,
        seasonLabel,
        versionLabel: "Full HD",
        sourceLabel: "Source",
        reader: () => reader,
        season,
      }),
    );

  const shown = show(screen(1));

  const selectSeason = (season: number) =>
    act(async () =>
      root?.render(createElement(Fragment, null, screen(season), createElement(SeriesDialogs))),
    );

  await press(shown, "Download remaining");
  await press(shown, "Download 2 episodes");
  await vi.waitFor(() => expect(admitted).toHaveLength(1));
  expect(shown.textContent).toContain("Adding 1 of 2");
  expect(shown.textContent).toContain("Cancel remaining");

  // Switch to Season 2 (never opened before) while Season 1 is still adding.
  await selectSeason(2);
  expect(shown.textContent).not.toContain("Adding");
  expect(shown.textContent).not.toContain("Cancel remaining");
  expect(shown.textContent).toContain("2 episodes");

  const downloadSeason2 = Array.from(shown.querySelectorAll("button")).find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === "Download remaining",
  );

  expect(downloadSeason2?.disabled).toBe(true);

  // Switching back to Season 1 still shows Season 1's active run.
  await selectSeason(1);
  expect(shown.textContent).toContain("Adding 1 of 2");
  expect(shown.textContent).toContain("Cancel remaining");

  // Finish Season 1 cleanly.
  await act(async () => pending.shift()?.("added"));
  await vi.waitFor(() => expect(admitted).toHaveLength(2));
  await act(async () => pending.shift()?.("added"));
  await vi.waitFor(() => expect(dialog(shown)).toContain("2 queued."));
  await press(shown, "OK");

  // Now Season 2 has its own independent controller.
  await selectSeason(2);
  await press(shown, "Download remaining");
  await press(shown, "Download 2 episodes");
  await vi.waitFor(() => expect(admitted).toHaveLength(3));
  expect(shown.textContent).toContain("Adding 1 of 2");

  // Season 1 does not show Season 2's active run.
  await selectSeason(1);
  expect(shown.textContent).not.toContain("Adding");
  expect(shown.textContent).not.toContain("Cancel remaining");

  // Cancel Season 2 from Season 2's row and finish cleanly.
  await selectSeason(2);
  await press(shown, "Cancel remaining");
  await act(async () => pending.shift()?.("added"));
  await vi.waitFor(() => expect(dialog(shown)).toContain("1 queued. Cancelled before 1 episode."));
  await press(shown, "OK");
});

it("preserves Retry failed for Season 1 after switching to Season 2 and back", async () => {
  const s = await series();
  const base = s.details.seasons.flatMap((season) => season.episodes);

  const season1Episodes = [
    { ...base[0]!, id: "s1e1", season: 1, episode: 1, title: "S1 E1" },
    { ...base[0]!, id: "s1e2", season: 1, episode: 2, title: "S1 E2" },
  ];

  const season2Episodes = [
    { ...base[1]!, id: "s2e1", season: 2, episode: 1, title: "S2 E1" },
    { ...base[1]!, id: "s2e2", season: 2, episode: 2, title: "S2 E2" },
  ];

  const details = {
    ...s.details,
    seasons: [
      { ...s.details.seasons[0]!, number: 1, episodes: season1Episodes },
      { ...s.details.seasons[1]!, number: 2, episodes: season2Episodes },
    ],
  };

  const containers = new Map<string, string>([
    ["s1e1", "mp4"],
    ["s1e2", "mp4"],
    ["s2e1", "mp4"],
    ["s2e2", "mp4"],
  ]);

  const pending: Array<{
    resolve(value: string): void;
    reject(reason: Error): void;
  }> = [];

  const { admitted } = owner(
    [],
    () =>
      new Promise<string>((resolve, reject) => {
        pending.push({ resolve, reject });
      }),
  );

  const screen = (season: number) =>
    createElement(
      SeriesDownloadScope,
      null,
      createElement(SeriesDownloadRow, {
        key: s.details.title.key,
        details,
        version: s.title,
        containers,
        seasonLabel,
        versionLabel: "Full HD",
        sourceLabel: "Source",
        reader: () => reader,
        season,
      }),
    );

  const shown = show(screen(1));

  const selectSeason = (season: number) =>
    act(async () =>
      root?.render(createElement(Fragment, null, screen(season), createElement(SeriesDialogs))),
    );

  await press(shown, "Download remaining");
  await press(shown, "Download 2 episodes");
  await vi.waitFor(() => expect(admitted).toHaveLength(1));

  // Round-trip Season 1 -> Season 2 -> Season 1 while Season 1 is still running.
  await selectSeason(2);
  expect(shown.textContent).not.toContain("Adding");
  await selectSeason(1);
  expect(shown.textContent).toContain("Adding 1 of 2");

  // First episode succeeds, second fails -> Retry failed must still be offered.
  await act(async () => pending.shift()?.resolve("added"));
  await vi.waitFor(() => expect(admitted).toHaveLength(2));
  await act(async () => pending.shift()?.reject(new Error("network")));
  await vi.waitFor(() => expect(dialog(shown)).toContain("1 queued. 1 failed."));
  expect(dialog(shown)).toContain("Retry failed");

  // Retry failed opens Season 1's review for only the failed episode and retries it on Season 1.
  await press(shown, "Retry failed");
  await vi.waitFor(() => expect(dialog(shown)).toContain("Download Season 1?"));
  expect(dialog(shown)).toContain("1 episode");
  await press(shown, "Download 1 episode");
  await vi.waitFor(() => expect(admitted).toHaveLength(3));
  expect(admitted[2]).toBe(admitted[1]);
  await act(async () => pending.shift()?.resolve("added"));
  await vi.waitFor(() => expect(dialog(shown)).toContain("1 queued."));
  await press(shown, "OK");
});
