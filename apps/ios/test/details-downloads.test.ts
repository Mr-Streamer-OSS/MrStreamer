import { createRoot, document, Event } from "./dom.ts";
import * as React from "react";
import type {
  Episode,
  Season,
  SeriesDetails,
  Title,
  TitleRef,
} from "@mrstreamer/contracts/ondemand";
import type { Json } from "@mrstreamer/contracts/json";
import { byIds, indexCatalogue } from "@mrstreamer/core/ondemand/catalogue";
import type { OnDemandCatalogue } from "@mrstreamer/core/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Playing } from "../src/playback.ts";
import { keychain } from "./keychain.ts";

// What the downloads draw again on a series' details, through the real details screen, its rows,
// buttons and bulk downloads, and the real downloads owner over real files (`native-files.ts`).
// The native queue is a port that says what the test has it say; how it schedules is
// native-downloads.ts's. A row, its download button and a bulk download's row are counted by the
// Pressable each draws every time.

const { act } = React;
const TICK_MS = 250;

/** Ten seconds of a transfer. */
const TICKS = 40;
const SIZE = 2_000_000_000;

/** 8 MB a second: the same whole percent for ten ticks. */
const STEP = 2_000_000;

type Pressed = {
  readonly onPress?: () => void;
  readonly onLongPress?: () => void;
};

const scenario = vi.hoisted(() => ({
  /** How often each Pressable drew, by its testID, and what it last drew with. */
  drawn: new Map<string, number>(),
  shown: new Map<string, Pressed>(),
  /** The system sheet last shown. */
  sheet: null as null | {
    title: string | undefined;
    options: readonly string[];
    pick: (at: number) => void;
  },
  /** What the subscription is called, and who hears it change. */
  label: "Northwind",
  roster: [] as (() => void)[],
  /** Subscriptions whose connection playback holds. */
  closing: [] as string[],
  /** What the wide picture of an episode added waits for. */
  wide: Promise.resolve(),
  /** The copies played, by how each saves its progress. */
  played: [] as ((position: number, duration: number) => Promise<void>)[],
  app: [] as ((state: string) => void)[],
}));

vi.mock("expo-file-system", () => import("./native-files.ts"));

vi.mock("expo-secure-store", () => keychain(() => new Map()));

vi.mock("expo-symbols", () => ({ SymbolView: () => null }));

vi.mock("react-native", async () => {
  const { reactNative } = await import("./react-native.ts");

  return {
    ...reactNative,
    Pressable: (props: Parameters<typeof reactNative.Pressable>[0] & Pressed) => {
      if (props.testID) {
        scenario.drawn.set(props.testID, (scenario.drawn.get(props.testID) ?? 0) + 1);
        scenario.shown.set(props.testID, props);
      }

      return reactNative.Pressable(props);
    },
    ActionSheetIOS: {
      showActionSheetWithOptions: (
        { title, options }: { title?: string; options: readonly string[] },
        pick: (at: number) => void,
      ) => {
        scenario.sheet = { title, options, pick };
      },
    },
    AppState: {
      currentState: "active",
      addEventListener: (_: "change", listener: (state: string) => void) => {
        scenario.app.push(listener);

        return { remove: () => undefined };
      },
    },
  };
});

vi.mock("../src/glass.tsx", async () => {
  const { createElement } = await import("react");

  return {
    Glass: ({ children }: { children: React.ReactNode }) => createElement("div", null, children),
  };
});

vi.mock("../src/ui.tsx", () => ({
  colors: { text: "#FFFFFF", dim: "#8E8E93" },
  Message: () => null,
  TextButton: () => null,
}));

vi.mock("../src/loading.tsx", () => ({ PlaceholderLines: () => null }));

vi.mock("../src/titles-ui.tsx", async () => {
  const { createElement } = await import("react");

  return {
    Artwork: () => null,
    ProgressLine: () => null,
    Shelf: () => null,
    TextTabs: ({
      tabs,
      onChange,
    }: {
      tabs: readonly { value: string }[];
      onChange: (value: string) => void;
    }) =>
      tabs.map(({ value }) =>
        createElement("button", {
          key: value,
          "data-testid": `season-${value}`,
          onClick: () => onChange(value),
        }),
      ),
  };
});

vi.mock("../src/header.tsx", () => ({ useTabs: () => null, openOnTabs: () => undefined }));

vi.mock("../src/account.ts", () => {
  const members = () => [{ entry: { id: "a" }, label: scenario.label }];

  return {
    members,
    currentRoster: () => ({ kind: "ready", members: members() }),
    useRoster: () => ({ kind: "ready", members: members() }),
    onRoster: (listener: () => void) => {
      scenario.roster.push(listener);

      return () => undefined;
    },
    retryTitles: () => undefined,
    launchSignIns: async () => undefined,
    connectDemoDownloads: () => undefined,
    bindDownloadSource: async () => undefined,
    unbindDownloads: () => undefined,
    downloadGeneration: () => "g",
    savable: () => true,
  };
});

vi.mock("../src/sources.ts", () => {
  const source = {
    provider: {
      titleFile: async () => ({ url: "https://a.example/e", headers: {}, container: "mp4" }),
    },
  };

  return {
    currentSource: () => source,
    sourceOf: () => source,
    onSignedIn: () => () => undefined,
  };
});

vi.mock("../src/titles.ts", () => ({
  useTitleLists: () => ({ kind: "ready", index }),
  useMetadataVersion: () => 0,
  useCollections: () => null,
  titleOf: () => title,
  detailsOf: async () => facts,
  episodesOf: async (_title: Title, season: Season) => season.episodes,
  listedIndex: async () => index,
  titleFile: async () => ({ container: "mp4" }),
  admitTitle: () => undefined,
  excludedTitle: () => false,
}));

vi.mock("../src/picture-transfer.ts", () => ({
  fetchPicture: async (url: string) => {
    if (url.endsWith("wide.jpg")) await scenario.wide;
  },
}));

vi.mock("../src/resume.ts", () => ({
  openDetails: () => undefined,
  versionOf: () => ({ subscriptionId: "a", id: "2" }),
}));

vi.mock("../src/play-title.ts", () => ({
  failureOf: () => undefined,
  useFailure: () => undefined,
  resumeMovie: () => undefined,
  resumeEpisode: () => undefined,
  resumeSeries: () => undefined,
}));

vi.mock("../src/playback.ts", async () => {
  const { store } = await import("@mrstreamer/mobile/store");

  return {
    playbackState: {
      ...store(null),
      get: () => ({ phase: { kind: "idle" }, closing: scenario.closing }),
    },
    request: () => ({ stands: () => true }),
    playingItem: () => null,
    progressSettled: async () => undefined,
    playbackReaders: () => [],
    onAdmission: () => undefined,
    stop: async () => undefined,
    play: async (
      _item: Playing,
      _stream: { readonly kind: "file" },
      { progress }: { progress: (position: number, duration: number) => Promise<void> },
    ) => {
      scenario.played.push(progress);
    },
  };
});

vi.mock("../src/viewing.ts", () => ({
  useViewing: () => null,
  useViewingStatus: () => ({ kind: "ready" }),
  progressOf: async () => [],
  recordProgress: async () => undefined,
  markEpisode: async () => null,
  relist: async () => undefined,
  seriesViewing: async () => ({ progress: [], marks: [], undoable: null }),
  undoMark: async () => undefined,
}));

vi.mock("../src/watchlist.ts", () => ({
  useWatchlist: () => [],
  savedEntry: () => undefined,
  saveTitle: () => undefined,
  removeTitle: () => undefined,
}));

const catalogue: OnDemandCatalogue = {
  movieCategories: [],
  seriesCategories: [],
  movies: [],
  series: [
    {
      id: "2",
      name: "Paper Harbor",
      tmdbId: "200001",
      container: null,
      categoryIds: [],
      posterUrl: "https://a.example/poster.jpg",
      backdropUrl: "https://a.example/wide.jpg",
      releaseDate: null,
      rating: null,
      addedAt: 1,
      adult: false,
    },
  ],
};

const index = indexCatalogue([{ subscriptionId: "a", catalogue }], "en");
const title = byIds(index, "series", [{ subscriptionId: "a", id: "2" }])[0]!;

const episode = (season: number, number: number): Episode => ({
  subscriptionId: "a",
  seriesId: "2",
  id: String(season * 100 + number),
  season,
  number,
  title: `Episode ${number}`,
  plot: null,
  duration: null,
  stillUrl: null,
  airDate: null,
});

/** Season 1 has ten episodes, Season 2 two. */
const facts: SeriesDetails = {
  kind: "series",
  plot: null,
  directors: [],
  cast: [],
  genres: [],
  duration: null,
  backdropUrl: null,
  originalTitle: null,
  releaseDate: null,
  title,
  seasons: [
    {
      number: 1,
      name: "Season 1",
      posterUrl: null,
      episodes: Array.from({ length: 10 }, (_, at) => episode(1, at + 1)),
    },
    {
      number: 2,
      name: "Season 2",
      posterUrl: null,
      episodes: [episode(2, 1), episode(2, 2)],
    },
  ],
};

const EPISODES = facts.seasons[0]!.episodes.map((each) => each.id);

const refOf = (id: string) =>
  ({
    kind: "episode",
    subscriptionId: "a",
    seriesId: "2",
    id,
    season: Math.floor(Number(id) / 100),
    episode: Number(id) % 100,
  }) satisfies TitleRef;

/** The native queue: its authorizations by download, and what the app listens for. */
interface Grant {
  readonly authorization: string;
  readonly id: string;
  state: "queued" | "active" | "paused";
  sequence: number;
  received: number;
  held: boolean;
}

const queue = {
  grants: new Map<string, Grant>(),
  made: 0,
  heard: { progress: (_body: Json) => {}, receipt: (_body: Json) => {} },
};

function grant(id: string, state: Grant["state"] = "queued"): Grant {
  const made: Grant = {
    authorization: `z-${id}-${++queue.made}`,
    id,
    state,
    sequence: 0,
    received: 0,
    held: false,
  };

  queue.grants.set(id, made);

  return made;
}

/** Tells the app download `id`'s request ended so; anything but a pause ends its authorization. */
function ends(id: string, outcome: Json & { readonly kind: string }) {
  const of = queue.grants.get(id)!;

  if (outcome.kind === "paused") of.state = "paused";
  else queue.grants.delete(id);
  queue.heard.receipt({
    version: 2,
    receipt: `r-${of.authorization}-${++of.sequence}`,
    authorization: of.authorization,
    attempt: "t",
    id,
    sequence: of.sequence,
    received: of.received,
    expected: SIZE,
    restarted: false,
    outcome,
  });
}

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
          authorizations: [...queue.grants.values()].map((each) => ({
            ...each,
            sourceId: "a",
            sourceGeneration: "g",
            attempt: null,
            expected: SIZE,
            restarted: false,
            resumed: false,
          })),
          receipts: [],
          legacy: { receipts: [] },
        }),
        reserve: async ({ id }: { id: string }) => ({ authorization: grant(id).authorization }),
        authorize: async () => undefined,
        holdAuthorization: async (authorization: string, held: boolean) => {
          const of = [...queue.grants.values()].find(
            (each) => each.authorization === authorization,
          )!;

          of.held = held;

          if (!held) of.state = "queued";
          else if (of.state === "active") ends(of.id, { kind: "paused", resumable: true });
        },
        cancelAuthorization: async (authorization: string) => {
          for (const each of queue.grants.values()) {
            if (each.authorization === authorization) queue.grants.delete(each.id);
          }

          return { durable: "ledger" };
        },
        finishForegroundReconcile: async () => undefined,
        arrangeAuthorizations: async () => undefined,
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

const media = (id: string) => new File(native.root, "documents", "downloads", id, "media.mp4");

/** Saves a file for copy `id`, which reads as its whole size. */
function keep(id: string) {
  new Directory(native.root, "documents", "downloads", id).create({
    intermediates: true,
    idempotent: true,
  });
  media(id).writeSync("x");
}

/** A download as downloads.json keeps it: of episode `d-<id>`, or of a film. */
const record = (id: string, state: string, rest: { readonly [field: string]: Json } = {}) => {
  const { subscriptionId: _, ...ref } = refOf(id.slice(2));

  return {
    id,
    subscriptionId: "a",
    title: id === "d-film" ? { kind: "movie", id: "film" } : ref,
    container: "mp4",
    about: {
      name: "Paper Harbor",
      episodeName: null,
      year: null,
      duration: null,
      originalLanguage: null,
    },
    artwork: { poster: false, wide: false },
    state,
    size: SIZE,
    received: 0,
    restarted: false,
    addedAt: 1,
    completedAt: state === "complete" ? 1 : null,
    progress: null,
    ...rest,
  };
};

const bound = (id: string, state?: Grant["state"]) => ({
  transfer: {
    version: 2,
    authorization: grant(id, state).authorization,
    sourceGeneration: "g",
    appliedSequence: 0,
  },
});

let downloads: typeof import("../src/downloads.ts");
let page = document.createElement("div");
let unmount = () => {};

const find = (testID: string) => page.querySelector(`[data-testid="${testID}"]`);

/** What VoiceOver reads of episode `id`'s row after its number and name. */
const says = (id: string) =>
  find(`episode-${id}`)?.getAttribute("aria-label")?.split(", ").slice(2).join(", ");

const counted = () =>
  ["season", "series"].map((scope) => find(`bulk-${scope}`)?.querySelector("span")?.textContent);

/** Lets what a press or an ending asked settle, and the screens hear of it. */
async function settled() {
  for (let at = 0; at < 4; at++) {
    await act(async () => await vi.advanceTimersByTimeAsync(TICK_MS));
  }
}

const press = (testID: string) =>
  act(async () => {
    find(testID)!.dispatchEvent(new Event("click", { bubbles: true }));
  });

/** Picks the open sheet's `option`. */
const pick = (option: string) =>
  act(async () => {
    const { options, pick } = scenario.sheet!;
    expect(options).toContain(option);
    pick(options.indexOf(option));
  });

/** Holds episode `id`'s row down, then picks `option`. */
async function choose(id: string, option: string) {
  act(() => scenario.shown.get(`episode-${id}`)!.onLongPress!());
  await pick(option);
}

/** Download `id` has `received` bytes, told to the screens at their next tick. */
async function progress(id: string, received: number) {
  await act(async () => {
    const of = queue.grants.get(id)!;
    of.state = "active";
    of.received = received;
    const { authorization } = of;
    queue.heard.progress({
      version: 2,
      authorization,
      id,
      received,
      expected: SIZE,
      restarted: false,
      resumed: false,
    });
    await vi.advanceTimersByTimeAsync(TICK_MS);
  });
}

/** How often each row, button and bulk download that drew at all drew since `drawn` was cleared. */
const redraws = () => Object.fromEntries(scenario.drawn);

const bulk = () =>
  ["bulk-season-start", "bulk-series-start"].map((each) => scenario.drawn.get(each) ?? 0);

beforeEach(async () => {
  vi.resetModules();
  queue.grants.clear();
  scenario.shown.clear();
  scenario.sheet = null;
  scenario.label = "Northwind";
  scenario.roster.length = 0;
  scenario.closing = [];
  scenario.wide = Promise.resolve();
  scenario.played.length = 0;
  scenario.app.length = 0;
  native.sizeOf = (path) => (path.endsWith("media.mp4") ? SIZE : undefined);
  new Directory(native.root, "documents").create({ intermediates: true, idempotent: true });
  keep("d-102");
  keep("d-201");
  new File(native.root, "documents", "downloads.json").writeSync(
    JSON.stringify({
      version: 1,
      forgetting: [],
      items: [
        record("d-film", "queued", bound("d-film", "active")),
        record("d-101", "queued", bound("d-101")),
        record("d-102", "complete"),
        record("d-103", "failed", { failure: { kind: "disk-full", needed: 5 } }),
        record("d-104", "failed"),
        record("d-201", "complete"),
      ],
    }),
  );

  downloads = await import("../src/downloads.ts");
  const { DetailsScreen } = await import("../src/details-screen.tsx");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  page = document.createElement("div");
  const root = createRoot(page);
  act(() => root.render(React.createElement(DetailsScreen, { kind: "series", version: "a:2" })));
  unmount = () => act(() => root.unmount());
  act(() => downloads.startDownloads());
  await settled();
  await progress("d-film", 0);
  expect(EPISODES.slice(0, 5).map(says)).toEqual([
    "Queued",
    "Downloaded",
    "Download failed",
    "Download failed",
    "",
  ]);
  expect(counted()).toEqual(["2 of 10 saved or queued", "Whole series · 3 of 12 saved or queued"]);
  scenario.drawn.clear();
});

afterEach(() => {
  unmount();
  vi.useRealTimers();
  native.sizeOf = null;
  new Directory(native.root, "documents").delete();
});

describe("ten seconds of a transfer's progress on a series' details", () => {
  it("draws nothing again while another title transfers", async () => {
    for (let tick = 1; tick <= TICKS; tick++) await progress("d-film", tick * STEP);
    expect(redraws()).toEqual({});
  });

  it("draws the transferring episode alone again, at every update", async () => {
    await progress("d-101", 0);
    scenario.drawn.clear();

    for (let tick = 1; tick <= TICKS; tick++) {
      await progress("d-101", tick * STEP);
      expect(says("101")).toBe(`Downloading ${Math.floor((tick * STEP * 100) / SIZE)}%`);
      expect(downloads.downloadOf(refOf("101"))?.status).toMatchObject({ received: tick * STEP });
    }

    expect(redraws()).toEqual({ "episode-101": TICKS, "episode-101-download": TICKS });
  });
});

/**
 * What `change` does: it draws episode 105's row and button again with a download of its own,
 * and no other's, and the bulk downloads only as their counts change.
 */
async function changes(what: string, change: () => Promise<void>, now: string, held: number) {
  const before = EPISODES.map((id) => downloads.downloadOf(refOf(id)));
  const counts = counted();
  scenario.drawn.clear();
  await change();
  await settled();
  const after = EPISODES.map((id) => downloads.downloadOf(refOf(id)));
  expect([what, says("105")]).toEqual([what, now]);
  expect([what, ...counted()]).toEqual([
    what,
    `${held} of 10 saved or queued`,
    `Whole series · ${held + 1} of 12 saved or queued`,
  ]);
  expect(
    EPISODES.filter((_, at) => before[at] !== after[at]),
    what,
  ).toEqual(["105"]);
  expect(
    [...scenario.drawn.keys()].filter((each) => each.startsWith("episode")).toSorted(),
    what,
  ).toEqual(["episode-105", "episode-105-download"]);
  expect(
    bulk().map((times) => times > 0),
    what,
  ).toEqual([0, 1].map((at) => counts[at] !== counted()[at]));
}

describe("a selection of the downloads", () => {
  it("draws nothing again for progress while another selection is still being drawn", async () => {
    const drew: string[] = [];
    const never = new Promise<never>(() => undefined);
    let select = (_id: string) => {};

    function Selected({ id }: { id: string }) {
      drew.push(id);

      return downloads.useDownloadsSelect(
        () => ({ status: downloads.downloadOf(refOf(id))?.status.kind }),
        (a, b) => a.status === b.status,
      ).status;
    }

    const Waits = ({ id }: { id: string }) => (id === "101" ? null : React.use(never));

    function Screen() {
      const [id, setId] = React.useState("101");
      select = setId;

      return [
        React.createElement(Selected, { key: "selected", id }),
        React.createElement(Waits, { key: "waits", id }),
      ];
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    act(() => root.render(React.createElement(Screen)));
    await act(async () => React.startTransition(() => select("102")));
    expect(drew).toContain("102");
    expect(container.textContent).toBe("queued");
    drew.length = 0;

    for (let tick = 1; tick <= 4; tick++) await progress("d-film", tick * STEP);
    expect(drew).toEqual([]);
    await progress("d-101", STEP);
    expect(container.textContent).toBe("transferring");
    act(() => root.unmount());
  });
});

describe("a change of one episode's download", () => {
  it("draws its row at each step from queued to deleted, and the counts as they change", async () => {
    const button = () => find("episode-105-download")?.getAttribute("aria-label");
    const idOf = () => downloads.downloadOf(refOf("105"))!.id;
    const wide = Promise.withResolvers<void>();
    scenario.wide = wide.promise;
    await changes("added", () => press("episode-105-download"), "Queued", 3);
    expect(downloads.downloadOf(refOf("105"))).toMatchObject({
      posterUrl: expect.stringContaining("poster"),
      wideUrl: null,
    });
    await changes("kept its wide picture", async () => wide.resolve(), "Queued", 3);
    expect(downloads.downloadOf(refOf("105"))?.wideUrl).toContain("wide");
    const id = idOf();
    await changes("started", () => progress(id, SIZE / 10), "Downloading 10%", 3);
    await changes("went on", () => progress(id, SIZE / 5), "Downloading 20%", 3);
    await changes("paused", () => choose("105", "Pause"), "Paused", 3);
    await changes("resumed", () => choose("105", "Resume"), "Queued", 3);
    await changes(
      "refused",
      () => act(async () => ends(id, { kind: "refused", status: 404 })),
      "Download failed",
      2,
    );
    const refused = button();
    await changes("retried", () => choose("105", "Retry"), "Queued", 3);
    await changes(
      "ran out of room",
      () => act(async () => ends(id, { kind: "disk-full", needed: 5 })),
      "Download failed",
      2,
    );
    expect(button()).toMatch(/^Download failed, Disk full/);
    expect(button()).not.toBe(refused);
    await changes("retried again", () => choose("105", "Retry"), "Queued", 3);
    await changes(
      "finished",
      async () => {
        keep(id);
        await act(async () => ends(id, { kind: "complete", size: SIZE, expected: SIZE }));
      },
      "Downloaded",
      3,
    );
    expect(downloads.downloadOf(refOf("105"))?.size).toBe(SIZE);

    // Watched for a minute: kept with the copy.
    await changes(
      "watched",
      async () => {
        await press("episode-105-download");
        await act(async () => await scenario.played[0]!(60, 600));
      },
      "Downloaded",
      3,
    );
    expect(downloads.downloadOf(refOf("105"))?.progress).toEqual({ position: 60, duration: 600 });

    await changes(
      "lost its file",
      async () => {
        media(id).delete();
        act(() => ["background", "active"].forEach((state) => scenario.app[0]!(state)));
      },
      "File missing",
      2,
    );
    await changes("deleted", () => choose("105", "Delete download"), "", 2);
    expect(downloads.downloadOf(refOf("105"))).toBeUndefined();
  });

  it("follows its subscription's name, and a queued one's wait while that plays", async () => {
    const [queued, copy] = [refOf("101"), refOf("102")].map((ref) => downloads.downloadOf(ref));
    act(() => {
      scenario.label = "Cabin";
      scenario.roster.forEach((listener) => listener());
    });
    await settled();
    expect(downloads.downloadOf(refOf("101"))).toEqual({
      ...queued,
      subscription: { id: "a", name: "Cabin" },
    });
    expect(downloads.downloadOf(refOf("102"))).toEqual({
      ...copy,
      subscription: { id: "a", name: "Cabin" },
    });

    scenario.closing = ["a"];
    scenario.drawn.clear();
    await progress("d-film", STEP);
    expect(says("101")).toBe("Waiting");
    expect(redraws()).toEqual({ "episode-101": 1, "episode-101-download": 1 });
  });
});

describe("a series' details as downloads stand still", () => {
  it("says every row, button and count in a new language", async () => {
    // The app's own, as each test's launch imports it again.
    const { setLanguage } = await import("@mrstreamer/core/i18n");
    await act(async () => setLanguage({ locale: "nl-NL", formats: "nl-NL" }));
    expect(EPISODES.slice(0, 5).map(says)).toEqual([
      "In de wachtrij",
      "Gedownload",
      "Download mislukt",
      "Download mislukt",
      "",
    ]);
    expect(find("episode-102-download")?.getAttribute("aria-label")).toBe("Gedownload");
    expect(counted()).toEqual([
      "2 van 10 bewaard of in de wachtrij",
      "Hele serie · 3 van 12 bewaard of in de wachtrij",
    ]);
  });

  it("counts the season picked, its next change and the season picked after", async () => {
    await press("season-2");
    await settled();
    expect(counted()[0]).toBe("1 of 2 saved or queued");
    await press("episode-202-download");
    await settled();
    expect(counted()).toEqual(["2 of 2 saved or queued", "Whole series · 4 of 12 saved or queued"]);
    await press("season-1");
    await settled();
    expect(counted()[0]).toBe("2 of 10 saved or queued");
  });

  it("acts on the download as it is by then, from a sheet opened before", async () => {
    await progress("d-101", STEP);
    await choose("101", "Cancel download");
    expect(scenario.sheet?.title).toBe("Cancel downloading Paper Harbor · S1 E1?");
    const confirm = scenario.sheet!;
    // It finishes while the sheet asks: Cancel no longer applies to the copy.
    keep("d-101");
    await act(async () => ends("d-101", { kind: "complete", size: SIZE, expected: SIZE }));
    await settled();
    await act(async () => confirm.pick(0));
    await settled();
    expect(says("101")).toBe("Downloaded");

    // Its row now offers the copy's own actions, and the button plays it.
    await press("episode-101-download");
    expect(scenario.played).toHaveLength(1);
    await choose("101", "Delete download");
    await pick("Delete download");
    await settled();
    expect(says("101")).toBe("");
    expect(media("d-101").exists).toBe(false);

    // The season's sheet asks for what is left now.
    await press("bulk-season-start");
    expect(scenario.sheet?.options).toEqual(["Download 9 episodes", "Cancel"]);
  });
});
