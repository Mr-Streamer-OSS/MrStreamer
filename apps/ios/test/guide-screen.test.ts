import { isCallable } from "../../../packages/contracts/src/callable.ts";
import { type as arkType } from "arktype";
import { setLanguage } from "@mrstreamer/core/i18n";
import type { Locale } from "@mrstreamer/contracts/language";
import { createRoot, document } from "./dom.ts";
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Programme } from "@mrstreamer/contracts/guide";
import type { Catalogue } from "../src/account.ts";
import type { Channel } from "../src/library.ts";
import type { Query, Result } from "@mrstreamer/mobile/guide/native";
import type { createGuide } from "../src/guide.ts";
import { NO_SECRETS } from "@mrstreamer/mobile/accounts/login-in-text";
import { currentSource, dropSource, setSource } from "../src/sources.ts";
import { xtreamProvider } from "@mrstreamer/core/xtream";
import type { guideFixture } from "./native-guide.ts";
import { finish } from "@mrstreamer/core/steps";
import { combine, partSteps } from "../src/library.ts";

const state = vi.hoisted(() => ({
  catalogue: { kind: "loading" } as Catalogue,
  owner: null as ReturnType<typeof createGuide> | null,
  fixture: null as ReturnType<typeof guideFixture> | null,
  params: {} as { channel?: string; detail?: string },
  focused: true,
  focusContext: null as React.Context<boolean> | null,
  window: { width: 390, height: 844, fontScale: 1 },
  /** What VoiceOver was moved to. */
  focus: [] as string[],
  /** Live's stack, as navigation's state has it under the tabs. */
  stack: undefined as
    { key: string; index: number; routes: { name: string; params?: object }[] } | undefined,
  visible: 12,
  /** The first row a list shows, as scrolled. */
  first: 0,
  did: [] as unknown[],
  queries: [] as {
    ids: readonly string[];
    mode: string;
    from: number;
    until: number;
    after: number;
  }[],
  answer: null as
    | ((
        mode: string,
        ids: readonly string[],
        from: number,
        until: number,
        after: number,
        lease: string,
      ) => Promise<Result<Query>>)
    | null,
}));

vi.mock("../src/guide.ts", async (original) => {
  const actual = await original<typeof import("../src/guide.ts")>();
  const { guideFixture } = await import("./native-guide.ts");
  state.fixture = guideFixture();
  state.fixture.native.query = async (
    _lease,
    _generation,
    _job,
    ids,
    _at,
    mode,
    from,
    until,
    after,
  ) => {
    state.queries.push({ ids, mode, from, until, after });

    return state.answer
      ? state.answer(mode, ids, from, until, after, _lease)
      : { kind: "ok", value: { guideId: null, rows: [], more: false } };
  };

  state.owner = actual.createGuide(
    () => state.fixture!.native,
    () => Date.now(),
    (await import("../src/sources.ts")).currentSource,
  );

  return { ...actual, guide: state.owner };
});

vi.mock("expo-file-system", () => import("./native-files.ts"));

vi.mock("expo-router", async () => {
  const { createContext, useContext } = await import("react");
  state.focusContext = createContext(true);

  const navigation = {
    dispatch: (action: {
      readonly type: string;
      readonly payload?: object;
      readonly source?: string;
      readonly target?: string;
    }) => state.did.push(action),
  };

  return {
    useIsFocused: () => useContext(state.focusContext!) && state.focused,
    useLocalSearchParams: () => state.params,
    useNavigation: () => navigation,
    useRootNavigationState: () => state.stack,
    router: {
      push: (href: import("expo-router").Href) => state.did.push(href),
      navigate: (href: import("expo-router").Href) => state.did.push(href),
      setParams: (params: { channel?: string; detail?: string }) =>
        state.did.push({ setParams: params }),
    },
  };
});

vi.mock("../src/account.ts", () => ({
  currentRoster: () => ({ kind: "ready", members: [] }),
  onRoster: () => () => {},
  onCatalogue: () => () => {},
  currentCatalogue: () => state.catalogue,
  useCatalogue: () => state.catalogue,
  useRoster: () => ({ kind: "ready", members: [] }),
  playChannel: (channel: Channel, _place: string, options: { watch: boolean }) =>
    state.did.push({ play: channel.key, ...options }),
  retry: () => {},
  retryChannels: () => {},
  reloadAllChannels: () => {},
}));

vi.mock("../src/header.tsx", () => ({
  tabHref: (tab: string, name: string) => (tab === "live" ? `/live/${name}` : `/${name}`),
  tabStack: (
    _state: ReturnType<typeof import("expo-router").useRootNavigationState>,
    tab: string,
  ) => (tab === "live" ? state.stack : undefined),
}));

vi.mock("../src/loading.tsx", async () => {
  const { createElement } = await import("react");

  return {
    Docked: ({ children }: { children: React.ReactNode }) => createElement("div", null, children),
    useDockInset: () => 0,
    libraryStatus: () => null,
    loadingStatus: () => null,
    PlaceholderRows: () => null,
    Placeholders: () => null,
    Placeholder: () => null,
  };
});

vi.mock("../src/favourites.ts", () => ({
  useFavouriteKeys: () => new Set(),
  starChannel: () => {},
  useFavourites: () => null,
}));

vi.mock("../src/favourites-screen.tsx", () => ({ FavouritesEntry: () => null }));

vi.mock("../src/glass.tsx", async () => {
  const { createElement } = await import("react");

  return {
    Glass: ({ children }: { children: React.ReactNode }) => createElement("div", null, children),
    IconButton: ({
      label,
      onPress,
      testID,
    }: {
      label: string;
      onPress: () => void;
      testID: string;
    }) => createElement("button", { onClick: onPress, "data-testid": testID }, label),
  };
});

vi.mock("../src/playback.ts", () => ({
  channelStatus: () => null,
  usePlayback: () => ({ phase: { kind: "idle" }, watch: false }),
  player: () => ({}),
  retry: () => {},
  setMuted: () => {},
  openWatch: () => state.did.push("watch"),
}));

vi.mock("../src/storage.ts", () => ({
  useSavedState: () => ({}),
  useStateStatus: () => ({ kind: "ready" }),
  retryState: () => true,
  writeState: () => {},
}));

vi.mock("../src/resume.ts", () => ({
  useContinueWatching: () => [],
  openDetails: () => {},
  resume: () => {},
}));

vi.mock("../src/viewing.ts", () => ({
  removeFromContinue: () => {},
  useViewingStatus: () => ({ kind: "ready" }),
  retryViewing: async () => true,
}));

vi.mock("../src/watchlist.ts", () => ({
  useWatchlist: () => [],
  useWatchlistStatus: () => ({ kind: "ready" }),
  retryWatchlist: () => true,
  watchlistRows: () => [],
}));

vi.mock("../src/titles.ts", () => ({
  useCollections: () => null,
  useTitleLists: () => ({ kind: "failed" }),
  useHasTitles: () => false,
  useMetadataVersion: () => 0,
  titlesWorkedOut: () => false,
  named: () => "",
}));

vi.mock("expo-video", () => ({ VideoView: () => null }));

vi.mock("expo-symbols", () => ({ SymbolView: () => null }));

vi.mock("react-native", async () => {
  const { createElement, useEffect, isValidElement } = await import("react");
  const { reactNative } = await import("./react-native.ts");

  type Props = {
    children?: React.ReactNode;
    testID?: string;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityValue?: { now?: number };
    ref?: React.Ref<HTMLDivElement>;
  };

  const box = ({ children, testID, accessibilityRole, accessibilityValue, ref }: Props) =>
    createElement(
      "div",
      {
        ref,
        "data-testid": testID,
        role: accessibilityRole,
        "aria-valuenow": accessibilityValue?.now,
      },
      children,
    );

  const node = (value: React.ReactElement | React.ComponentType | null | undefined) =>
    !value ? null : isValidElement(value) ? value : createElement(value);

  return {
    ...reactNative,
    AccessibilityInfo: {
      ...reactNative.AccessibilityInfo,
      sendAccessibilityEvent: (shown: { textContent: string | null }, event: string) =>
        state.focus.push(`${event} ${shown.textContent ?? ""}`),
    },
    useWindowDimensions: () => state.window,
    View: box,
    ScrollView: box,
    Text: box,
    FlatList: <T>({
      data,
      renderItem,
      ListHeaderComponent,
      ListFooterComponent,
      ListEmptyComponent,
      onViewableItemsChanged,
      testID,
    }: {
      data: readonly T[];
      renderItem: (info: { item: T; index: number }) => React.ReactNode;
      ListHeaderComponent?: React.ReactElement | React.ComponentType;
      ListFooterComponent?: React.ReactElement | React.ComponentType;
      ListEmptyComponent?: React.ReactElement | React.ComponentType;
      testID?: string;
      onViewableItemsChanged?: (info: {
        viewableItems: { item: T; isViewable: boolean }[];
      }) => void;
    }) => {
      useEffect(() => {
        onViewableItemsChanged?.({
          viewableItems: data
            .slice(state.first, state.first + state.visible)
            .map((item) => ({ item, isViewable: true })),
        });
      }, [data, onViewableItemsChanged, state.first]);

      return createElement(
        "div",
        { "data-testid": testID },
        node(ListHeaderComponent),
        data.length
          ? data.map((item, index) =>
              createElement("div", { key: index }, renderItem({ item, index })),
            )
          : node(ListEmptyComponent),
        node(ListFooterComponent),
      );
    },
  };
});

const { LiveHome, LiveTab } = await import("../src/live-screen.tsx");
const { splitAt } = await import("../src/ui.tsx");
const { default: Home } = await import("../src/app/(tabs)/(home)/index.tsx");
const { ScheduleScreen, ProgrammeScreen, Programme } = await import("../src/guide-screen.tsx");
const { programmeRange, useLiveListings } = await import("../src/guide-ui.tsx");
let root: ReturnType<typeof createRoot>;
let container: ReturnType<typeof document.createElement>;
const at = new Date(2026, 9, 24, 12).getTime();

const current: Programme = {
  title: "Actual ocean programme",
  start: at - 30 * 60_000,
  stop: at + 30 * 60_000,
  description: "A real fixture description",
};

const next: Programme = {
  title: "Actual next programme",
  start: current.stop,
  stop: current.stop + 3600_000,
  description: null,
};

const owner = () => {
  if (!state.owner) throw new Error("Owner missing");

  return state.owner;
};

const fixture = () => {
  if (!state.fixture) throw new Error("Fixture missing");

  return state.fixture;
};

function part(id = "a", count = 3, catchupDays: number | null = null) {
  return finish(
    partSteps({
      subscriptionId: id,
      catalogue: {
        categories: [{ id: "news", name: "NL|News" }],
        channels: Array.from({ length: count }, (_, i) => ({
          id: `${i + 1}`,
          name: `Channel ${i + 1}`,
          categoryIds: ["news"],
          guideId: i === 1 ? null : `trusted-${i + 1}`,
          logoUrl: null,
          adult: false,
          number: null,
          catchupDays,
        })),
      },
    }),
  );
}

async function install(id = "a", count = 3, age = 0, catchupDays: number | null = null) {
  const p = part(id, count, catchupDays);
  fixture().control.activations.set(id, {
    lease: `lease-${id}`,
    generation: { id: `db-${id}`, fetchedAt: Date.now() - age, until: Date.now() + 7 * 86400_000 },
  });
  await owner().restore([id]);
  owner().setPart(p);
  state.catalogue = { kind: "ready", failing: [], library: combine([{ label: id, part: p }]) };
}

async function draw(node: React.ReactNode) {
  await React.act(async () => {
    root.render(node);
  });
}

async function settle() {
  await React.act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });
}

async function click(
  label: string,
  within: Pick<typeof container, "querySelectorAll"> = container,
) {
  const button = [...within.querySelectorAll("button")].find(
    (button) => button.textContent === label || button.getAttribute("data-testid") === label,
  );

  if (!button) throw new Error(`Missing button ${label}: ${container.textContent}`);
  await React.act(async () => button.click());
  await settle();
}

function answer(rows: readonly Programme[], more = false): Result<Query> {
  return { kind: "ok", value: { guideId: "trusted-1", rows, more } };
}

const tick = async () => {
  await React.act(async () => {
    vi.advanceTimersByTime(60_000);
  });
  await settle();
};

function holdQueries(reply: NonNullable<typeof state.answer>) {
  const releases: (() => void)[] = [];
  let holding = true;
  state.answer = (...args) =>
    holding
      ? new Promise((resolve, reject) =>
          releases.push(() => {
            void reply(...args).then(resolve, reject);
          }),
        )
      : reply(...args);

  return {
    release: async () => {
      await React.act(async () => {
        holding = false;
        releases.splice(0).forEach((release) => release());
      });
      await settle();
    },
  };
}

beforeEach(async () => {
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  vi.setSystemTime(at);

  for (const id of ["a", "b", "c"]) dropSource(id);
  state.focused = true;
  state.window = { width: 390, height: 844, fontScale: 1 };
  state.focus = [];
  state.stack = undefined;
  state.visible = 12;
  state.first = 0;
  state.params = {};
  state.did = [];
  state.queries = [];

  for (const id of ["a", "b", "c"]) await fixture().native.forget(id);
  fixture().control.activations.clear();
  state.answer = async (_mode, ids) =>
    ids[0] === "trusted-1" ? answer([current, next]) : answer([]);
  await install();
  owner().foreground();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await React.act(async () => root.unmount());
  container.remove();
  owner().background();
  vi.useRealTimers();
});

describe("selected A public guide UI with the real guide owner", () => {
  it("shows actual Home programmes and keeps tile preview separate from Schedule", async () => {
    await draw(React.createElement(Home));
    await settle();
    expect(container.textContent).toContain(current.title);
    expect(container.textContent).toContain(next.title);
    expect(container.querySelector('[data-testid="home-stage"]')?.textContent).toContain(
      current.title,
    );
    expect(container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
      "50",
    );
    await click("home-channel-a:1");
    expect(state.did).toContainEqual({ play: "a:1", watch: false });
    state.did = [];
    await click("home-schedule-a:1");
    expect(state.did).toEqual([{ pathname: "/schedule", params: { channel: "a:1" } }]);
  });

  it("shows actual Live programmes and category fallback, with Guide separate from Play", async () => {
    await draw(React.createElement(LiveHome));
    await settle();
    await click("All");
    expect(container.textContent).toContain(current.title);
    expect(container.querySelector('[data-testid="channel-a:2"]')?.textContent).toContain("News");
    state.did = [];
    await click("channel-a:1");
    expect(state.did).toEqual([{ play: "a:1", watch: true }]);
    await click("Guide");
    expect(container.textContent).toContain(current.title);
    state.did = [];
    await click("schedule-a:1");
    expect(state.did).toEqual([{ pathname: "/live/schedule", params: { channel: "a:1" } }]);
  });

  it("pages the schedule, inspects one programme and plays only through Watch live", async () => {
    state.params = { channel: "a:1" };
    state.answer = async (mode, _ids, _from, _until, after) =>
      mode === "detail" ? answer([current]) : after < 0 ? answer([current], true) : answer([next]);
    await draw(React.createElement(ScheduleScreen, { origin: "live" }));
    await settle();
    expect(state.did).toEqual([]);
    await click("Show more");
    expect(container.textContent).toContain(next.title);
    await click(`programme-${current.start}`);
    const route = state.did[0] as { pathname: string; params: { channel: string; detail: string } };
    expect(route.pathname).toBe("/live/programme");
    expect(route.params.detail).toMatch(/^g/);
    state.params = route.params;
    await draw(React.createElement(ProgrammeScreen, { origin: "live" }));
    await settle();
    expect(container.textContent).toContain(current.description);
    expect(state.did).toHaveLength(1);
    await click("Watch live");
    expect(state.did[1]).toEqual({ play: "a:1", watch: true });
    // Returning to the existing Schedule screen reads its original channel without playing.
    state.params = { channel: "a:1" };
    await draw(React.createElement(ScheduleScreen, { origin: "live" }));
    await settle();
    expect(container.textContent).toContain("Today");
    expect(state.did).toHaveLength(2);
  });

  it("retires a held day read on day changes and provider replacement, and settles unavailable reads", async () => {
    state.params = { channel: "a:1" };
    let release: ((value: Result<Query>) => void) | undefined;
    state.answer = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    await draw(React.createElement(ScheduleScreen, { origin: "home" }));
    await settle();
    const first = state.queries.at(-1)!;
    state.answer = async () => answer([]);
    await click("Next day");
    expect(state.queries.at(-1)!.from).toBe(first.until);
    await React.act(async () => {
      release?.(answer([current]));
    });
    await settle();
    expect(container.textContent).not.toContain(current.title);
    expect(container.textContent).toContain("No programme information");
    await React.act(async () => {
      await install("b");
    });
    await draw(React.createElement(ScheduleScreen, { origin: "home" }));
    expect(container.textContent).toContain("Channel unavailable");
    state.params = { channel: "b:1" };
    state.answer = async () => {
      throw new Error("private error must not escape");
    };

    await draw(React.createElement(ScheduleScreen, { origin: "home" }));
    await settle();
    expect(container.textContent).toContain("Guide unavailable");
    expect(container.textContent).not.toContain("private error");
  });

  it("keeps stale last-good programmes and has honest cold, gap and failed states", async () => {
    await install("a", 3, 7 * 3600_000);
    state.params = { channel: "a:1" };
    await draw(React.createElement(ScheduleScreen, { origin: "live" }));
    await settle();
    expect(container.textContent).toContain("Guide may be out of date");
    expect(container.textContent).toContain(current.title);
    state.answer = async () => answer([]);
    await React.act(async () => owner().foreground());
    await settle();
    expect(container.textContent).toContain(current.title);
    await React.act(async () => owner().forget("a"));
    await settle();
    expect(container.textContent).toContain("No programme information");
    expect(container.textContent).not.toContain("Loading schedule");
  });

  it("bounds Live to 40 visible keys and Home to 12, with no per-row clocks", async () => {
    await install("a", 75);
    state.visible = 60;
    await draw(React.createElement(LiveHome));
    await settle();
    await click("Guide");
    state.queries = [];
    await click("All");
    expect(state.queries.length).toBeLessThanOrEqual(52);
    expect(new Set(state.queries.flatMap((query) => query.ids))).toHaveLength(39);
    expect(state.queries.some((query) => query.ids.includes("trusted-41"))).toBe(false);
    state.queries = [];
    await draw(React.createElement(Home));
    await settle();
    expect(state.queries.length).toBeLessThanOrEqual(12);
    await React.act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    await settle();
    expect(state.queries.length).toBeLessThanOrEqual(24);
  });

  it("reconciles Today at midnight and issues local calendar bounds across DST", async () => {
    state.params = { channel: "a:1" };
    state.answer = async () => answer([]);
    vi.setSystemTime(new Date(2026, 9, 24, 23, 59, 30));
    await draw(React.createElement(ScheduleScreen, { origin: "live" }));
    await settle();
    const before = state.queries.at(-1)!;
    await React.act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    await settle();
    expect(state.queries.at(-1)!.from).toBe(before.until);
    expect(container.textContent).toContain("Today");
    const oldZone = process.env.TZ;
    process.env.TZ = "Europe/Amsterdam";

    try {
      vi.setSystemTime(new Date(2026, 9, 25, 12));
      await React.act(async () => owner().foreground());
      await settle();
      let query = state.queries.at(-1)!;
      expect(query.until - query.from).toBe(25 * 3600_000);
      vi.setSystemTime(new Date(2026, 2, 29, 12));
      await React.act(async () => owner().foreground());
      await settle();
      // Restore a currently usable fixture generation for the spring clock.
      await React.act(async () => install());
      await settle();
      query = state.queries.at(-1)!;
      expect(query.until - query.from).toBe(23 * 3600_000);
    } finally {
      if (oldZone === undefined) delete process.env.TZ;
      else process.env.TZ = oldZone;
    }
  });
  it("navigates real local day boundaries when midnight is skipped", async () => {
    const previous = process.env.TZ;
    process.env.TZ = "America/Santiago";

    try {
      vi.setSystemTime(new Date(2026, 8, 6, 12));
      state.params = { channel: "a:1" };
      state.answer = async () => answer([]);
      await install();
      await draw(React.createElement(ScheduleScreen, { origin: "live" }));
      await settle();
      const from = new Date(2026, 8, 6).getTime();
      const until = new Date(2026, 8, 7).getTime();
      expect(state.queries.at(-1)).toMatchObject({ from, until });
      expect(until - from).toBe(23 * 3600_000);
      expect(container.textContent).not.toContain("Guide unavailable");
      await click("Next day");
      expect(state.queries.at(-1)).toMatchObject({
        from: until,
        until: new Date(2026, 8, 8).getTime(),
      });
      await click("Previous day");
      expect(state.queries.at(-1)).toMatchObject({ from, until });
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });
  it("retires held listings on provider removal and never paints the old channel after replacement", async () => {
    const releases: ((value: Result<Query>) => void)[] = [];
    state.answer = (_mode, _ids, _from, _until, _after, lease) =>
      lease === "lease-a"
        ? new Promise((resolve) => {
            releases.push(resolve);
          })
        : Promise.resolve(answer([]));
    await draw(React.createElement(Home));
    await settle();
    await React.act(async () => {
      await owner().forget("a");
      await install("b");
    });
    state.answer = async () => answer([]);
    await draw(React.createElement(Home));
    await settle();
    await React.act(async () => {
      for (const release of releases) release(answer([current]));
    });
    await settle();
    expect(container.textContent).not.toContain(current.title);
    expect(container.querySelector('[data-testid="home-channel-b:1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="home-channel-a:1"]')).toBeNull();
  });

  it("uses the owner minute tick for progress and drops subscriptions and reads on blur", async () => {
    await draw(React.createElement(Home));
    await settle();
    expect(container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
      "50",
    );
    await React.act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    await settle();
    expect(container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
      "52",
    );
    state.focused = false;
    await draw(React.createElement(Home));
    await settle();
    const count = state.queries.length;
    await React.act(async () => {
      vi.advanceTimersByTime(120_000);
    });
    await settle();
    expect(state.queries).toHaveLength(count);
    state.focused = true;
    await draw(React.createElement(Home));
    await settle();
    expect(state.queries.length).toBeGreaterThan(count);
    expect(container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
      "55",
    );
  });

  it("shows a real next programme in a gap without fabricated progress and settles read-admission refusal", async () => {
    state.answer = async () => answer([next]);
    await draw(React.createElement(Home));
    await settle();
    expect(container.textContent).toContain(next.title);
    expect(container.querySelector('[data-testid="home-stage"]')?.textContent).toContain(
      next.title,
    );
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(container.textContent).toContain("News");
    fixture().native.revoke("a");
    state.params = { channel: "a:1" };
    await draw(React.createElement(ScheduleScreen, { origin: "live" }));
    await settle();
    expect(container.textContent).toContain("Guide unavailable");
    expect(container.textContent).not.toContain("No programme information for this day");
    expect(container.textContent).not.toContain("Loading schedule");
  });
  it("shows unavailable guide recovery through existing settings without inventing a retry queue", async () => {
    const restore = fixture().native.restore;

    try {
      fixture().native.restore = async () => {
        throw new Error("private native description");
      };

      await install("c");
      await draw(React.createElement(LiveHome));
      await settle();
      await click("Guide");
      expect(container.textContent).toContain("Guide unavailable");
      expect(container.textContent).not.toContain("private native description");
      await click("Provider settings");
      expect(state.did).toEqual(["/live/settings"]);
    } finally {
      fixture().native.restore = restore;
    }
  });

  it.each([
    ["Home", Home],
    ["Live", LiveHome],
  ] as const)(
    "keeps settled %s programmes mounted through a held minute read and failure",
    async (name, Screen) => {
      await draw(React.createElement(Screen));
      await settle();

      if (name === "Live") await click("All");

      const gate = holdQueries(async () =>
        answer([{ ...current, title: "Updated broadcast" }, next]),
      );

      await tick();
      expect(container.textContent).toContain(current.title);
      expect(container.textContent).not.toContain("Loading programme");
      await gate.release();
      expect(container.textContent).toContain("Updated broadcast");
      state.answer = async () => {
        throw new Error("private read failure");
      };

      await tick();
      expect(container.textContent).toContain("Updated broadcast");
      expect(container.textContent).not.toContain("private read failure");
    },
  );

  it("retains the represented schedule span across a held tick, mounted Programme and Back, then replaces both pages atomically", async () => {
    state.params = { channel: "a:1" };

    const pages = async (
      _mode: string,
      _ids: readonly string[],
      _from: number,
      _until: number,
      after: number,
    ) => (after < 0 ? answer([current], true) : answer([next]));

    state.answer = pages;
    let inspection = false;

    const stack = () =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement(
          state.focusContext!.Provider,
          { value: !inspection },
          React.createElement(ScheduleScreen, { origin: "home" }),
        ),
        inspection
          ? React.createElement(
              state.focusContext!.Provider,
              { value: true },
              React.createElement(ProgrammeScreen, { origin: "home" }),
            )
          : null,
      );

    await draw(stack());
    await settle();
    await click("Next day");
    const representedDay = state.queries.at(-1)!.from;
    await click("Show more");
    const schedule = container.querySelector('[data-testid="guide-schedule"]')!;
    const row = schedule.querySelector(`[data-testid="programme-${next.start}"]`);
    let gate = holdQueries(pages);
    await tick();
    expect(schedule.textContent).toContain(current.title);
    expect(schedule.textContent).toContain(next.title);
    expect(schedule.querySelector(`[data-testid="programme-${next.start}"]`)).toBe(row);
    await gate.release();
    expect(schedule.textContent).toContain(next.title);
    await click(`programme-${current.start}`);
    state.params = (state.did.at(-1) as { params: typeof state.params }).params;
    state.answer = async (mode, ids, from, until, after) =>
      mode === "detail" ? answer([current]) : pages(mode, ids, from, until, after);
    inspection = true;
    await draw(stack());
    await settle();
    expect(schedule.textContent).toContain(next.title);
    const dayReads = state.queries.filter((query) => query.mode === "day").length;
    await tick();
    expect(state.queries.filter((query) => query.mode === "day")).toHaveLength(dayReads);
    gate = holdQueries(pages);
    inspection = false;
    await draw(stack());
    await settle();
    expect(schedule.textContent).toContain(next.title);
    expect(schedule.textContent).not.toContain("Loading schedule");
    expect(state.queries.filter((query) => query.mode === "day").at(-1)!.from).toBe(representedDay);
    await gate.release();
    expect(schedule.textContent).toContain(next.title);
    let releaseSecond: (() => void) | undefined;
    state.answer = async (_mode, _ids, _from, _until, after) =>
      after < 0
        ? answer([{ ...current, title: "New first page" }], true)
        : new Promise((resolve) => {
            releaseSecond = () => resolve(answer([{ ...next, title: "New second page" }]));
          });
    const activation = fixture().control.activations.get("a")!;
    fixture().control.activations.set("a", {
      ...activation,
      generation: {
        id: "new-generation",
        fetchedAt: Date.now() + 1,
        until: Date.now() + 86400_000,
      },
    });
    await React.act(async () => {
      await owner().restore(["a"]);
    });
    await settle();
    expect(schedule.textContent).toContain(next.title);
    expect(schedule.textContent).not.toContain("New first page");
    expect(releaseSecond).toBeDefined();
    await React.act(async () => releaseSecond?.());
    await settle();
    expect(schedule.textContent).toContain("New first page");
    expect(schedule.textContent).toContain("New second page");
    expect(schedule.textContent).not.toContain(current.title);
    expect(schedule.textContent).not.toContain(next.title);
    state.answer = async () => {
      throw new Error("private refresh error");
    };

    await tick();
    expect(schedule.textContent).toContain("New second page");
    expect(schedule.textContent).toContain("Couldn't update schedule");
  });

  it("fences source replacement with the same catalogue and retires held answers from the previous login", async () => {
    const provider = xtreamProvider(
      { server: "https://fixture.test", username: "fixture", password: "canary" },
      { userAgent: "fixture" },
    );

    await React.act(async () => {
      setSource("a", { revision: 1, provider, login: [], secrets: NO_SECRETS });
      await owner().attach("a");
    });
    const catalogue = state.catalogue;
    const oldLease = fixture().control.activations.get("a")!.lease;
    await draw(React.createElement(Home));
    await settle();
    expect(container.textContent).toContain(current.title);

    const gate = holdQueries(async (_mode, _ids, _from, _until, _after, lease) =>
      answer([
        { ...current, title: lease === oldLease ? "Retired source title" : "New source title" },
      ]),
    );

    await tick();
    await React.act(async () => {
      setSource("a", { revision: 2, provider, login: [], secrets: NO_SECRETS });
      await owner().attach("a");
    });
    await settle();
    expect(state.catalogue).toBe(catalogue);
    expect(container.textContent).not.toContain(current.title);
    await gate.release();
    expect(container.textContent).toContain("New source title");
    expect(container.textContent).not.toContain("Retired source title");
    expect(currentSource("a")?.revision).toBe(2);
  });

  it.each([true, false])(
    "keeps separate provider lines on two providers, populated guide: %s",
    async (populated) => {
      const a = part("a"),
        b = part("b");

      state.answer = async () => answer(populated ? [current, next] : []);
      fixture().control.activations.set("b", {
        lease: "lease-b",
        generation: { id: "db-b", fetchedAt: Date.now(), until: Date.now() + 86400_000 },
      });
      await owner().restore(["a", "b"]);
      owner().setPart(a);
      owner().setPart(b);
      state.catalogue = {
        kind: "ready",
        failing: [],
        library: combine([
          { label: "line.alpha-tv.example", part: a },
          { label: "line.beta-tv.example", part: b },
        ]),
      };
      await draw(React.createElement(LiveHome));
      await settle();
      await click("All");
      state.did = [];

      for (const [id, label] of [
        ["a", "line.alpha-tv.example"],
        ["b", "line.beta-tv.example"],
      ] as const) {
        const row = container.querySelector(`[data-testid="channel-${id}:1"]`)!;

        if (populated) expect(row.textContent).toContain(current.title);
        expect(row.textContent).toContain(label);
        expect(row.getAttribute("aria-label")).toContain(label);
        expect(row.getAttribute("aria-label")!.split(label)).toHaveLength(2);

        if (populated) expect(row.getAttribute("aria-label")).toContain(current.title);
        await click(`channel-${id}:1`);
        expect(state.did).toContainEqual({ play: `${id}:1`, watch: true });
      }

      await click("Guide");

      for (const [id, label] of [
        ["a", "line.alpha-tv.example"],
        ["b", "line.beta-tv.example"],
      ] as const) {
        expect(
          container.querySelector(`[data-testid="schedule-${id}:1"]`)?.getAttribute("aria-label"),
        ).toContain(label);

        if (populated)
          expect(
            container
              .querySelector(`[data-testid="grid-${id}:1-${current.start}"]`)
              ?.getAttribute("aria-label"),
          ).toContain(label);
        await click(`schedule-${id}:1`);
        expect(state.did).toContainEqual({
          pathname: "/live/schedule",
          params: { channel: `${id}:1` },
        });
      }

      await draw(React.createElement(Home));
      await settle();
      state.did = [];

      for (const [id, label] of [
        ["a", "line.alpha-tv.example"],
        ["b", "line.beta-tv.example"],
      ] as const) {
        const tile = container.querySelector(`[data-testid="home-channel-${id}:1"]`)!;

        if (populated) expect(tile.textContent).toContain(current.title);
        expect(tile.textContent).toContain(label);
        expect([...tile.querySelectorAll("div")].some((line) => line.textContent === label)).toBe(
          true,
        );
        expect(tile.getAttribute("aria-label")).toContain(label);

        if (populated) expect(tile.getAttribute("aria-label")).toContain(current.title);
        expect(
          container
            .querySelector(`[data-testid="home-schedule-${id}:1"]`)
            ?.getAttribute("aria-label"),
        ).toContain(label);
        await click(`home-channel-${id}:1`);
        await click(`home-schedule-${id}:1`);
        expect(state.did).toContainEqual({ play: `${id}:1`, watch: false });
        expect(state.did).toContainEqual({ pathname: "/schedule", params: { channel: `${id}:1` } });
      }
    },
  );

  it("keeps inspected programme text mounted across a held minute read and settles retired details", async () => {
    state.params = { channel: "a:1" };
    state.answer = async () => answer([current]);
    await draw(React.createElement(ScheduleScreen, { origin: "live" }));
    await settle();
    await click(`programme-${current.start}`);
    state.params = (state.did.at(-1) as { params: typeof state.params }).params;
    await draw(React.createElement(ProgrammeScreen, { origin: "live" }));
    await settle();
    const detail = container.querySelector('[data-testid="guide-programme"]')!;
    const text = detail.textContent;
    const gate = holdQueries(async () => answer([current]));
    await tick();
    expect(detail.textContent).toBe(text);
    expect(detail.textContent).toContain(current.description);
    await gate.release();
    fixture().control.activations.set("a", {
      ...fixture().control.activations.get("a")!,
      generation: { id: "replacement", fetchedAt: Date.now() + 1, until: Date.now() + 86400_000 },
    });
    await React.act(async () => owner().restore(["a"]));
    await settle();
    expect(detail.textContent).toContain("Programme unavailable");
    expect(detail.textContent).not.toContain("Loading programme");
  });

  it("does not append a held Show more reply over a refresh and keeps known rows after failed pagination", async () => {
    state.params = { channel: "a:1" };

    const pages = async (
      _mode: string,
      _ids: readonly string[],
      _from: number,
      _until: number,
      after: number,
    ) => (after < 0 ? answer([current], true) : answer([next]));

    state.answer = pages;
    await draw(React.createElement(ScheduleScreen, { origin: "live" }));
    await settle();
    const gate = holdQueries(pages);
    await click("Show more");
    await tick();
    expect(container.textContent).toContain(current.title);
    await gate.release();
    expect(container.querySelectorAll(`[data-testid="programme-${current.start}"]`)).toHaveLength(
      1,
    );
    await click("Show more");
    expect(container.querySelectorAll(`[data-testid="programme-${next.start}"]`)).toHaveLength(1);
    // Start a new day so its own initial page has an independent valid cursor.
    await click("Next day");
    state.answer = async () => {
      throw new Error("private pagination error");
    };

    await click("Show more");
    expect(container.textContent).toContain(current.title);
    expect(container.textContent).toContain("Couldn't update schedule");
    expect(container.textContent).not.toContain("private pagination error");
  });
});

describe("a programme's catch-up", () => {
  /** The Programme screen's buttons, in order, for `programme` on a channel keeping `days`. */
  async function actions(programme: Programme, days: number | null) {
    await install("a", 3, 0, days);
    state.params = { channel: "a:1" };
    state.answer = async () => answer([programme]);
    await draw(React.createElement(ScheduleScreen, { origin: "live" }));
    await settle();
    await click(`programme-${programme.start}`);
    state.params = (state.did.at(-1) as { params: typeof state.params }).params;
    await draw(React.createElement(ProgrammeScreen, { origin: "live" }));
    await settle();

    return [...container.querySelectorAll("button")].map((button) => button.textContent);
  }

  const ended: Programme = { ...current, start: at - 3 * 3600_000, stop: at - 2 * 3600_000 };

  it("plays an ended programme the channel keeps from its start, before Watch live", async () => {
    expect(await actions(ended, 3)).toEqual(["Play from start", "Watch live"]);
    expect(container.textContent).toContain(`${programmeRange(ended)} ↺`);
    await click("Play from start");
    expect(state.did.at(-1)).toEqual({
      play: "a:1",
      watch: true,
      programme: expect.objectContaining({ start: ended.start, stop: ended.stop }),
    });
  });

  it("starts one still on over after Watch live", async () => {
    expect(await actions(current, 3)).toEqual(["Watch live", "Play from start"]);
    await click("Play from start");
    expect(state.did.at(-1)).toMatchObject({ programme: { start: current.start } });
  });

  it("offers one still to come a reminder after Watch live, and no catch-up", async () => {
    expect(await actions(next, 3)).toEqual(["Watch live", "Remind me"]);
    expect(container.textContent).not.toContain("↺");
  });

  it.each([
    { days: null, programme: current, says: null },
    { days: null, programme: ended, says: "This channel has no catch-up." },
    {
      days: 1,
      programme: { ...ended, start: at - 2 * 86400_000, stop: at - 2 * 86400_000 + 3600_000 },
      says: "Catch-up on this channel goes back 1 day.",
    },
    { days: 3, programme: { ...ended, stop: ended.start }, says: null },
    { days: 3, programme: { ...ended, stop: ended.start - 3600_000 }, says: null },
  ])("watches live only, saying why: $says", async ({ days, programme, says }) => {
    expect(await actions(programme, days)).toEqual(["Watch live"]);
    expect(container.textContent).not.toContain("↺");

    if (says) expect(container.textContent).toContain(says);
    else expect(container.textContent).not.toContain("catch-up");
  });
});

describe("Live on iPad and Duo windows", () => {
  const detail = () => container.querySelector('[data-testid="live-detail"]');

  const pushes = () =>
    state.did.filter(
      (did) => arkType.keywords.object.root.allows(did) && !isCallable(did) && did && "type" in did,
    );

  afterEach(async () => {
    const { closeDetail } = await import("../src/live-screen.tsx");

    while (closeDetail());
  });

  it("splits by window width alone: from 700 points, or 1000 at accessibility text sizes", () => {
    // iPhone, Duo outer, Duo inner portrait and an iPad half-width window stay compact.
    for (const width of [402, 466, 669, 684]) expect(splitAt(width, 1)).toBe(false);

    // Duo inner landscape and iPad portrait and landscape split.
    for (const width of [700, 951, 1032, 1376]) expect(splitAt(width, 1)).toBe(true);
    expect(splitAt(951, 1.786)).toBe(false);
    expect(splitAt(1032, 1.786)).toBe(true);
  });

  it("shows a Schedule and its programme beside the list, keeping the day, without navigating", async () => {
    state.window = { width: 1032, height: 1376, fontScale: 1 };
    state.answer = async (mode, ids) =>
      mode === "detail" || ids[0] === "trusted-1" ? answer([current, next]) : answer([]);
    await draw(React.createElement(LiveTab));
    await settle();
    expect(detail()?.textContent).toBe("Choose a channel's Schedule");
    await click("Guide");
    state.did = [];
    await click("schedule-a:1");
    expect(detail()?.textContent).toContain("Channel 1");
    expect(state.focus).toEqual(["focus Channel 1"]);
    expect(detail()?.textContent).toContain("Today");
    await click("Next day", detail()!);

    const tomorrow = new Date(at + 86400_000).toLocaleDateString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
    });

    expect(detail()?.textContent).toContain(tomorrow);
    // Its Schedule pressed again keeps the day shown.
    await click("schedule-a:1");
    expect(detail()?.textContent).toContain(tomorrow);
    await click(`programme-${current.start}`);
    expect(detail()?.textContent).toContain(current.description);
    state.focus = [];
    await click("Back to Schedule");
    expect(detail()?.textContent).not.toContain(current.description);
    expect(state.focus).toEqual(["focus Channel 1"]);
    expect(detail()?.textContent).toContain(tomorrow);
    // The list and the column changed; no screen was pushed and nothing played.
    expect(state.did).toEqual([]);

    // Narrowed at the list, the Schedule goes on Live's stack on the day it showed.
    state.stack = { key: "live-stack", index: 0, routes: [{ name: "index" }] };
    state.window = { width: 669, height: 951, fontScale: 1 };
    await draw(React.createElement(LiveTab));
    await settle();
    expect(state.did).toEqual([
      {
        type: "PUSH",
        payload: {
          name: "schedule",
          params: { channel: "a:1", day: String(new Date(2026, 9, 25).getTime()) },
        },
        target: "live-stack",
      },
    ]);
  });

  it("takes a reminder's programme, opened by its start, into the column and back", async () => {
    state.answer = async (mode, _ids, _from, _until, after) =>
      mode === "detail" && after === next.start ? answer([next]) : answer([current, next]);
    state.stack = {
      key: "live-stack",
      index: 1,
      routes: [
        { name: "index" },
        { name: "programme", params: { channel: "a:1", start: String(next.start) } },
      ],
    };
    state.window = { width: 951, height: 669, fontScale: 1 };
    await draw(React.createElement(LiveTab));
    await settle();
    expect(pushes()).toEqual([{ type: "POP_TO_TOP", target: "live-stack" }]);
    state.stack = { key: "live-stack", index: 0, routes: [{ name: "index" }] };
    await draw(React.createElement(LiveTab));
    await settle();
    expect(detail()?.textContent).toContain(next.title);
    state.did = [];
    state.window = { width: 390, height: 844, fontScale: 1 };
    await draw(React.createElement(LiveTab));
    await settle();
    expect(pushes()).toEqual([
      {
        type: "PUSH",
        payload: { name: "programme", params: { channel: "a:1", start: String(next.start) } },
        target: "live-stack",
      },
    ]);
  });

  it("moves a pushed Schedule into the column as the window widens, and back as it narrows", async () => {
    const day = new Date(2026, 9, 25).getTime();
    state.answer = async (mode) => (mode === "detail" ? answer([current]) : answer([next]));
    state.stack = {
      key: "live-stack",
      index: 2,
      routes: [
        { name: "index" },
        { name: "schedule", params: { channel: "a:1", day: String(day) } },
        { name: "programme", params: { channel: "a:1", detail: "g-detail" } },
      ],
    };
    state.window = { width: 951, height: 669, fontScale: 1 };
    await draw(React.createElement(LiveTab));
    await settle();
    expect(pushes()).toEqual([{ type: "POP_TO_TOP", target: "live-stack" }]);
    state.stack = { key: "live-stack", index: 0, routes: [{ name: "index" }] };
    await draw(React.createElement(LiveTab));
    await settle();
    // The programme shows over its Schedule, which stays on the day the stack had.
    expect(container.querySelector('[data-testid="guide-programme"]')).not.toBeNull();
    await click("Back to Schedule");
    expect(container.querySelector('[data-testid="guide-programme"]')).toBeNull();
    expect(detail()?.textContent).toContain(next.title);
    expect(detail()?.textContent).toContain(
      new Date(day).toLocaleDateString(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
      }),
    );
    await click(`programme-${next.start}`);

    // A fold back to the outer display puts both screens back on Live's stack, on the same day.
    state.did = [];
    state.window = { width: 466, height: 678, fontScale: 1 };
    await draw(React.createElement(LiveTab));
    await settle();
    expect(detail()).toBeNull();
    const [schedule, programme] = pushes();
    expect(schedule).toEqual({
      type: "PUSH",
      payload: { name: "schedule", params: { channel: "a:1", day: String(day) } },
      target: "live-stack",
    });
    expect(programme).toEqual({
      type: "PUSH",
      payload: {
        name: "programme",
        params: { channel: "a:1", detail: expect.stringMatching(/^g/) },
      },
      target: "live-stack",
    });
  });

  it("moves a Schedule only while it, or the list, is the top of Live's stack", async () => {
    state.stack = {
      key: "live-stack",
      index: 2,
      routes: [
        { name: "index" },
        { name: "schedule", params: { channel: "a:1" } },
        { name: "settings" },
      ],
    };
    state.window = { width: 1376, height: 1032, fontScale: 1 };
    await draw(React.createElement(LiveTab));
    await settle();
    expect(pushes()).toEqual([]);
    state.stack = { ...state.stack, index: 1, routes: state.stack.routes.slice(0, 2) };
    await draw(React.createElement(LiveTab));
    await settle();
    expect(pushes()).toEqual([{ type: "POP_TO_TOP", target: "live-stack" }]);

    // Narrowed with Settings over the list, the column closes: Back returns to the list alone.
    state.did = [];
    state.stack = {
      key: "live-stack",
      index: 1,
      routes: [{ name: "index" }, { name: "settings" }],
    };
    state.window = { width: 684, height: 1032, fontScale: 1 };
    await draw(React.createElement(LiveTab));
    await settle();
    expect(pushes()).toEqual([]);
    state.stack = { key: "live-stack", index: 0, routes: [{ name: "index" }] };
    await draw(React.createElement(LiveTab));
    await settle();
    expect(pushes()).toEqual([]);
  });

  it("moves VoiceOver to a column programme's channel once the channel is there", async () => {
    const ready = state.catalogue;
    state.catalogue = { kind: "loading" };

    const column = () =>
      React.createElement(Programme, {
        channel: "a:1",
        detail: "g-detail",
        origin: "live",
        onBack: () => {},
      });

    await draw(column());
    await settle();
    expect(state.focus).toEqual([]);
    state.catalogue = ready;
    await draw(column());
    await settle();
    expect(state.focus).toEqual(["focus Channel 1"]);
  });

  it("keeps a pushed Schedule's chosen day in its route, for the column to take over", async () => {
    state.params = { channel: "a:1" };
    await draw(React.createElement(ScheduleScreen, { origin: "live" }));
    await settle();
    await click("Next day");
    await click("Today");
    expect(state.did).toEqual([
      { setParams: { day: String(new Date(2026, 9, 25).getTime()) } },
      { setParams: { day: undefined } },
    ]);
  });

  it("keeps the compact layout at accessibility text sizes below 1000 points", async () => {
    state.window = { width: 951, height: 669, fontScale: 2.143 };
    await draw(React.createElement(LiveTab));
    await settle();
    await click("Guide");
    state.did = [];
    await click("schedule-a:1");
    expect(detail()).toBeNull();
    expect(state.did).toEqual([{ pathname: "/live/schedule", params: { channel: "a:1" } }]);
  });
});

describe("a source whose id has a colon", () => {
  it("takes its listings, grid row and day away once its login changes", async () => {
    const { useGuideGrid, useGuideListings, useGuideSchedule, localDay } =
      await import("../src/guide-ui.tsx");

    const provider = xtreamProvider(
      { server: "https://fixture.test", username: "fixture", password: "canary" },
      { userAgent: "fixture" },
    );

    const id = "xtream:abc";
    const key = `${id}:1`;
    await install(id);

    if (state.catalogue.kind !== "ready") throw new Error("Catalogue missing");
    const catalogue = state.catalogue.library;
    const day = localDay(at);

    function Reads() {
      const listings = useGuideListings([key], catalogue);
      const grid = useGuideGrid([key], day, catalogue);
      const schedule = useGuideSchedule(key, day, catalogue);

      return React.createElement(
        "p",
        null,
        `Listing: ${listings.value?.get(key)?.now?.title ?? "none"}. `,
        `Row: ${grid.rows.get(key)?.programmes[0]?.title ?? "none"}. `,
        `Day: ${schedule.page?.programmes[0]?.title ?? "none"}.`,
      );
    }

    try {
      await React.act(async () => {
        setSource(id, { revision: 1, provider, login: [], secrets: NO_SECRETS });
        await owner().attach(id);
      });
      await draw(React.createElement(Reads));
      await settle();
      const shown = current.title;
      expect(container.textContent).toBe(`Listing: ${shown}. Row: ${shown}. Day: ${shown}.`);
      const gate = holdQueries(async () => answer([]));
      await React.act(async () =>
        setSource(id, { revision: 2, provider, login: [], secrets: NO_SECRETS }),
      );
      expect(container.textContent).toBe("Listing: none. Row: none. Day: none.");
      await gate.release();
    } finally {
      dropSource(id);
      await owner().forget(id);
    }
  });
});

describe("Live's channel list as it scrolls", () => {
  /** Channels `from` to `to` by their own guide ids, which `state.queries` names them by. */
  const trusted = (from: number, to = from) =>
    Array.from({ length: to - from + 1 }, (_, i) => `trusted-${from + i}`);

  const asked = () => state.queries.flatMap((query) => query.ids);

  const row = (n: number, id = "a") =>
    container.querySelector(`[data-testid="channel-${id}:${n}"]`)?.textContent;

  /** What each guide id has on now, then next, as titles that name it. */
  const named = (ids: readonly string[], word = "On", from = current, then = next) =>
    answer([
      { ...from, title: `${word} ${ids[0]}` },
      { ...then, title: `After ${word} ${ids[0]}` },
    ]);

  /** Scrolls so channel `first` is the top of the eight in view, and lets its reads land. */
  async function scrollTo(first: number) {
    state.first = first - 1;
    await draw(React.createElement(LiveHome));
    await settle();
  }

  /** Live's All tab at channels 3 to 10, read; `state.queries` then has only what follows. */
  async function open() {
    state.visible = 8;
    state.first = 2;
    await draw(React.createElement(LiveHome));
    await settle();
    await click("All");
    state.queries = [];
  }

  beforeEach(async () => {
    await install("a", 40);
    state.answer = async (_mode, ids) => named(ids);
  });

  // Every test has the same guide owner, which `install` leaves its mappings and added guides.
  afterEach(async () => {
    await React.act(async () => owner().configure(new Map(), new Map()));
  });

  it("keeps the programmes of rows still in view while the row that came in is read", async () => {
    await open();
    expect(row(3)).toContain("On trusted-3");
    const gate = holdQueries(async (_mode, ids) => named(ids));
    await scrollTo(4);

    for (let n = 4; n <= 10; n++) {
      expect(row(n)).toContain(`On trusted-${n}`);
      expect(row(n)).toContain(`After On trusted-${n}`);
    }

    expect(row(11)).not.toContain("On trusted-11");
    expect(asked()).toEqual(trusted(11));
    await gate.release();

    for (let n = 4; n <= 11; n++) expect(row(n)).toContain(`On trusted-${n}`);
  });

  it("reads each channel once over thirty scrolls of a row", async () => {
    await open();

    for (let first = 4; first <= 33; first++) await scrollTo(first);
    expect(asked()).toEqual(trusted(11, 40));

    for (let n = 33; n <= 40; n++) expect(row(n)).toContain(`On trusted-${n}`);
  });

  it("goes on reading rows still in view as others come in, and stops those that left", async () => {
    await open();
    const gate = holdQueries(async (_mode, ids) => named(ids));
    await scrollTo(11);
    expect(asked()).toEqual(trusted(11, 12));
    await scrollTo(12);
    // Row 11's read gives its place to the next one waiting; row 12's goes on.
    expect(asked()).toEqual(trusted(11, 13));
    await scrollTo(30);
    expect(asked()).toEqual([...trusted(11, 13), ...trusted(30, 31)]);
    await gate.release();
    expect(asked()).toEqual([...trusted(11, 13), ...trusted(30, 37)]);

    for (let n = 30; n <= 37; n++) expect(row(n)).toContain(`On trusted-${n}`);
  });

  it("goes on with the reads that replaced older ones as others come in", async () => {
    await open();
    const gate = holdQueries(async (_mode, ids) => named(ids, "New"));
    await tick();
    await tick();
    state.queries = [];
    await scrollTo(4);
    // Row 3's read gives its place to the next one waiting; row 4's goes on.
    expect(asked()).toEqual(trusted(5));
    await gate.release();
    expect(asked()).toEqual(trusted(5, 11));

    for (let n = 4; n <= 11; n++) expect(row(n)).toContain(`New trusted-${n}`);
  });

  it.each<[string, () => void, () => Promise<Result<Query>>]>([
    [
      "a mapping",
      () => owner().configure(new Map(), new Map([["a:39", "trusted-1"]])),
      async () => answer([current]),
    ],
    [
      "another return to the app",
      () => owner().foreground(),
      async () => {
        throw new Error("private read failure");
      },
    ],
  ])("keeps what rows show when %s overtakes their read", async (_change, change, reply) => {
    await open();
    const releases: (() => void)[] = [];
    state.answer = () =>
      new Promise((resolve, reject) => releases.push(() => void reply().then(resolve, reject)));
    await tick();
    const gate = holdQueries(async (_mode, ids) => named(ids, "New"));
    await React.act(async () => {
      releases.forEach((release) => release());
      change();
    });
    await settle();

    for (let n = 3; n <= 10; n++) expect(row(n)).toContain(`On trusted-${n}`);
    await gate.release();

    for (let n = 3; n <= 10; n++) expect(row(n)).toContain(`New trusted-${n}`);
  });

  it.each<[string, () => void]>([
    ["a mapping", () => owner().configure(new Map(), new Map([["a:39", "trusted-1"]]))],
    ["the app's return", () => owner().foreground()],
    ["the background", () => owner().background()],
    ["new guide contents", () => owner().setPart(part("a", 40))],
    ["a guide restored", () => void owner().restore(["a"])],
  ])(
    "keeps what a suspended screen's rows showed when %s overtakes their reads",
    async (_change, change) => {
      if (state.catalogue.kind !== "ready") throw new Error("Catalogue missing");
      const catalogue = state.catalogue.library;
      const keys = ["a:3", "a:4"];
      let resume = () => {};
      let waiting: Promise<void> | null = null;

      function Rows() {
        const { value } = useLiveListings(keys, catalogue);

        if (waiting) throw waiting;

        return keys.map((key) => value.get(key)?.now?.title ?? "none").join();
      }

      const show = () =>
        draw(
          React.createElement(React.Suspense, { fallback: "Waiting" }, React.createElement(Rows)),
        );

      await show();
      await settle();
      expect(container.textContent).toBe("On trusted-3,On trusted-4");
      const releases: (() => void)[] = [];
      // One the native guide refuses, as when it is cancelled.
      state.answer = () =>
        new Promise((resolve) => releases.push(() => resolve({ kind: "cancelled" })));
      await tick();
      expect(releases).toHaveLength(2);
      waiting = new Promise((go) => {
        resume = go;
      });
      await show();
      // Suspended, the screen draws nothing of the change, so nothing stops its reads.
      await React.act(async () => {
        change();
        releases.forEach((release) => release());
      });
      await settle();
      const gate = holdQueries(async (_mode, ids) => named(ids, "New"));
      waiting = null;
      await React.act(async () => resume());
      await show();
      await settle();
      expect(container.textContent).toBe("On trusted-3,On trusted-4");
      await React.act(async () => owner().foreground());
      await gate.release();
      expect(container.textContent).toBe("New trusted-3,New trusted-4");
    },
  );

  const soon = at + 20_000;

  it.each<[string, () => Promise<Result<Query>>, number]>([
    ["failed", async () => ({ kind: "failed", error: "disk" }), at],
    ["had its programme end", async () => answer([{ ...current, stop: soon }]), soon],
    ["had its next programme begin", async () => answer([{ ...next, start: soon }]), soon],
    ["was read a minute ago", async () => answer([current]), at + 60_000],
  ])(
    "reads a row that %s again on a scroll while another is still being read",
    async (_what, reply, later) => {
      let release = () => {};

      const held = new Promise<Result<Query>>((resolve) => {
        release = () => resolve(named(trusted(10)));
      });

      state.answer = async (_mode, ids) =>
        ids[0] === "trusted-10" ? held : ids[0] === "trusted-4" ? reply() : named(ids);
      await open();
      vi.setSystemTime(later);
      state.answer = async (_mode, ids) => named(ids, "Later");
      await scrollTo(4);
      expect(asked().filter((id) => id === "trusted-4")).toHaveLength(1);
      expect(asked()).not.toContain("trusted-10");
      expect(row(4)).toContain("Later trusted-4");
      await React.act(async () => release());
      await settle();
      expect(row(10)).toContain("On trusted-10");
      expect(row(4)).toContain("Later trusted-4");
    },
  );

  it("reads no row again on a scroll while another is still being read", async () => {
    state.answer = async (_mode, ids) =>
      ids[0] === "trusted-10" ? new Promise(() => {}) : named(ids);
    await open();
    await scrollTo(4);
    expect(asked()).toEqual(trusted(11));

    for (const n of [4, 5, 6, 7, 8, 9, 11]) expect(row(n)).toContain(`On trusted-${n}`);
  });

  it("never shows a batch's out-of-date row while a scroll reads it again", async () => {
    await open();
    const starts = at + 80_000;
    let release = () => {};

    const held = new Promise<Result<Query>>((resolve) => {
      release = () => resolve(named(trusted(10), "New"));
    });

    // Row 4's next programme starts before row 10, the last of the batch, is read.
    state.answer = async (_mode, ids) =>
      ids[0] === "trusted-10"
        ? held
        : ids[0] === "trusted-4"
          ? answer([{ ...next, start: starts }])
          : named(ids, "New");
    await tick();
    vi.setSystemTime(starts);
    const gate = holdQueries(async (_mode, ids) => named(ids, "Later"));
    state.queries = [];
    await scrollTo(4);
    expect(asked()).toEqual(trusted(4));
    await React.act(async () => release());
    await settle();
    expect(row(4)).toContain("On trusted-4");

    for (let n = 5; n <= 10; n++) expect(row(n)).toContain(`New trusted-${n}`);
    await gate.release();
    expect(row(4)).toContain("Later trusted-4");
    expect(row(11)).toContain("Later trusted-11");
  });

  it("never shows what a batch read before a change that stops the rest of it", async () => {
    await open();
    // Row 4 has nothing on any more, which waits to be shown until row 10 is read too.
    state.answer = async (_mode, ids) =>
      ids[0] === "trusted-10"
        ? new Promise(() => {})
        : ids[0] === "trusted-4"
          ? answer([])
          : named(ids, "Unseen");
    await tick();

    for (let n = 3; n <= 10; n++) expect(row(n)).toContain(`On trusted-${n}`);

    const gate = holdQueries(async (_mode, ids) =>
      ids[0] === "trusted-4" ? { kind: "failed", error: "disk" } : named(ids, "New"),
    );

    await React.act(async () => owner().configure(new Map(), new Map([["a:39", "trusted-1"]])));
    await settle();
    expect(row(4)).toContain("On trusted-4");

    for (let n = 3; n <= 10; n++) expect(row(n)).toContain(`On trusted-${n}`);
    await gate.release();

    // Row 4 couldn't be read since, so it keeps what it last showed.
    for (let n = 3; n <= 10; n++)
      expect(row(n)).toContain(`${n === 4 ? "On" : "New"} trusted-${n}`);
  });

  it("reads each of up to 40 channels once, however often its list names them or is made anew", async () => {
    await install("a", 60);

    if (state.catalogue.kind !== "ready") throw new Error("Catalogue missing");
    const catalogue = state.catalogue.library;

    function Rows() {
      const named = Array.from({ length: 50 }, (_, i) => `a:${i + 3}`);
      const { value } = useLiveListings([...named.slice(0, 5), ...named], catalogue);

      return `${value.size} read`;
    }

    state.answer = async (_mode, ids) =>
      ids[0] === "trusted-9" ? { kind: "failed", error: "disk" } : named(ids);
    await draw(React.createElement(Rows));
    await settle();
    expect(asked()).toEqual(trusted(3, 42));
    expect(container.textContent).toBe("39 read");
    // An unrelated draw is no scroll: the row that failed waits for one.
    await draw(React.createElement(Rows));
    await settle();
    expect(asked()).toHaveLength(40);
  });

  it("draws nothing for a change to the guide's contents under another screen", async () => {
    if (state.catalogue.kind !== "ready") throw new Error("Catalogue missing");
    const catalogue = state.catalogue.library;
    const keys = ["a:3"];
    let draws = 0;

    function Rows() {
      draws++;

      return useLiveListings(keys, catalogue).value.get("a:3")?.now?.title ?? "none";
    }

    await draw(React.createElement(Rows));
    await settle();
    state.focused = false;
    await draw(React.createElement(Rows));
    await settle();
    draws = 0;
    state.queries = [];
    await React.act(async () => owner().setPart(part("a", 40)));
    expect(draws).toBe(0);
    state.focused = true;
    await draw(React.createElement(Rows));
    await settle();
    expect(asked()).toEqual(trusted(3));
  });

  const provider = xtreamProvider(
    { server: "https://fixture.test", username: "fixture", password: "canary" },
    { userAgent: "fixture" },
  );

  it.each<[string, () => Promise<void>]>([
    [
      "a channel mapping",
      () => React.act(async () => owner().configure(new Map(), new Map([["a:39", "trusted-1"]]))),
    ],
    [
      "guide contents with no change of status",
      () => React.act(async () => owner().setPart(part("a", 40))),
    ],
    [
      "a guide downloaded again",
      async () => {
        const activation = fixture().control.activations.get("a")!;
        fixture().control.activations.set("a", {
          ...activation,
          generation: { id: "newer", fetchedAt: Date.now() + 1, until: Date.now() + 86400_000 },
        });
        await React.act(async () => owner().restore(["a"]));
      },
    ],
    [
      "the app's return",
      async () => {
        await React.act(async () => owner().background());
        await React.act(async () => owner().foreground());
      },
    ],
    [
      "the screen's return",
      async () => {
        state.focused = false;
        await draw(React.createElement(LiveHome));
        state.focused = true;
        await draw(React.createElement(LiveHome));
      },
    ],
  ])("reads every row in view again after %s, keeping what they show", async (_change, change) => {
    await open();
    const gate = holdQueries(async (_mode, ids) => named(ids, "New"));
    await change();
    await settle();

    for (let n = 3; n <= 10; n++) expect(row(n)).toContain(`On trusted-${n}`);
    await gate.release();
    expect(new Set(asked())).toEqual(new Set(trusted(3, 10)));

    for (let n = 3; n <= 10; n++) expect(row(n)).toContain(`New trusted-${n}`);
    state.queries = [];
    await scrollTo(4);
    expect(asked()).toEqual(trusted(11));
  });

  it("shows a channel's new mapping, and what an added guide has for it", async () => {
    await open();
    await React.act(async () => owner().configure(new Map(), new Map([["a:5", "trusted-30"]])));
    await settle();
    expect(row(5)).toContain("On trusted-30");
    const link = "guide-1";
    fixture().control.activations.set(link, {
      lease: `lease-${link}`,
      generation: { id: `db-${link}`, fetchedAt: Date.now(), until: Date.now() + 86400_000 },
    });

    state.answer = async (_mode, ids, _from, _until, _after, lease) =>
      lease !== `lease-a`
        ? named(ids, "Added")
        : ids[0] === "trusted-6"
          ? { kind: "ok", value: { guideId: null, rows: [], more: false } }
          : named(ids);

    await React.act(async () => {
      await owner().restore(["a", link]);
      owner().configure(new Map([[link, undefined]]), new Map());
    });
    await settle();
    expect(row(5)).toContain("On trusted-5");
    expect(row(6)).toContain("Added trusted-6");
  });

  it("takes programmes away at once with their login or catalogue, never showing an old answer", async () => {
    await React.act(async () => {
      setSource("a", { revision: 1, provider, login: [], secrets: NO_SECRETS });
      await owner().attach("a");
    });
    await open();
    const lease = fixture().control.activations.get("a")!.lease;

    const reply: NonNullable<typeof state.answer> = async (_mode, ids, _from, _until, _after, by) =>
      named(ids, by === lease ? "Retired" : "New");

    let gate = holdQueries(reply);
    await scrollTo(4);
    await React.act(async () =>
      setSource("a", { revision: 2, provider, login: [], secrets: NO_SECRETS }),
    );

    for (let n = 4; n <= 11; n++) expect(row(n)).not.toContain("trusted-");
    await React.act(async () => owner().attach("a"));
    await settle();

    for (let n = 4; n <= 11; n++) expect(row(n)).not.toContain("trusted-");
    await gate.release();

    for (let n = 4; n <= 11; n++) expect(row(n)).toContain(`New trusted-${n}`);
    gate = holdQueries(async (_mode, ids) => named(ids, "Newest"));
    await React.act(async () => {
      await install("a", 41);
      await owner().attach("a");
    });
    await draw(React.createElement(LiveHome));
    await settle();

    for (let n = 4; n <= 11; n++) expect(row(n)).not.toContain("trusted-");
    await gate.release();

    for (let n = 4; n <= 11; n++) expect(row(n)).toContain(`Newest trusted-${n}`);
  });

  it("keeps one provider's rows while another's guide goes", async () => {
    const a = part("a", 5),
      b = part("b", 5);

    fixture().control.activations.set("b", {
      lease: "lease-b",
      generation: { id: "db-b", fetchedAt: Date.now(), until: Date.now() + 86400_000 },
    });
    await owner().restore(["a", "b"]);
    owner().setPart(a);
    owner().setPart(b);
    state.catalogue = {
      kind: "ready",
      failing: [],
      library: combine([
        { label: "a", part: a },
        { label: "b", part: b },
      ]),
    };
    await open();
    expect(row(3)).toContain("On trusted-3");
    expect(row(3, "b")).toContain("On trusted-3");
    const gate = holdQueries(async (_mode, ids) => named(ids));
    await React.act(async () => {
      await owner().forget("b");
    });
    await settle();
    expect(row(3)).toContain("On trusted-3");
    expect(row(3, "b")).not.toContain("trusted-");
    await gate.release();
  });

  it("reads a row again on a scroll once its programme is over, its next one begins, or its minute ends", async () => {
    const soon = at + 20_000;

    state.answer = async (_mode, ids) =>
      ids[0] === "trusted-5"
        ? named(ids, "On", { ...current, stop: soon }, { ...next, start: at + 40_000 })
        : ids[0] === "trusted-6"
          ? answer([{ ...next, title: "Starts soon", start: soon }])
          : named(ids);
    await open();
    vi.setSystemTime(soon - 1);
    await scrollTo(4);
    expect(asked()).toEqual(trusted(11));
    state.queries = [];
    vi.setSystemTime(soon);
    state.answer = async (_mode, ids) => named(ids, "Later");
    await scrollTo(5);
    expect(asked().sort()).toEqual([...trusted(5, 6), ...trusted(12)].sort());
    expect(row(5)).toContain("Later trusted-5");
    expect(row(6)).toContain("Later trusted-6");
    expect(row(7)).toContain("On trusted-7");
    state.queries = [];
    vi.setSystemTime(at + 60_000);
    await scrollTo(6);
    expect(asked()).toEqual(trusted(6, 13));
  });

  it("reads a row that failed again on the next scroll, keeping what it last showed", async () => {
    const failing = new Set(["trusted-5"]);
    let word = "On";

    state.answer = async (_mode, ids) => {
      if (failing.has(ids[0] ?? "")) throw new Error("private read failure");

      return named(ids, word);
    };

    await open();
    expect(row(4)).toContain("On trusted-4");
    expect(row(5)).not.toContain("trusted-");
    await scrollTo(4);
    expect(asked()).toEqual([...trusted(5), ...trusted(11)]);
    state.queries = [];
    failing.clear();
    await scrollTo(5);
    expect(asked()).toEqual([...trusted(5), ...trusted(12)]);
    expect(row(5)).toContain("On trusted-5");
    failing.add("trusted-7");
    word = "New";
    await tick();
    expect(row(6)).toContain("New trusted-6");
    expect(row(7)).toContain("On trusted-7");
    state.queries = [];
    failing.clear();
    await scrollTo(6);
    expect(asked()).toEqual([...trusted(7), ...trusted(13)]);
    expect(row(7)).toContain("New trusted-7");
  });

  it("reads nothing in the background, nor under another screen", async () => {
    await open();
    await React.act(async () => owner().background());
    await scrollTo(4);
    expect(asked()).toEqual([]);
    expect(row(5)).toContain("On trusted-5");
    await React.act(async () => owner().foreground());
    await settle();
    expect(asked()).toEqual(trusted(4, 11));
    state.queries = [];
    state.focused = false;
    await scrollTo(5);
    expect(asked()).toEqual([]);
  });
});

describe("Live's Guide grid", () => {
  it("keeps a visible row when a different row's render is suspended", async () => {
    const { useGuideGrid, localDay } = await import("../src/guide-ui.tsx");

    if (state.catalogue.kind !== "ready") throw new Error("Catalogue missing");
    const catalogue = state.catalogue.library;
    const waiting = new Promise<void>(() => {});
    let suspended = false;

    function Grid({ keys, suspend }: { keys: string[]; suspend: boolean }) {
      const { rows } = useGuideGrid(keys, localDay(at), catalogue);

      if (suspend) {
        suspended = true;
        throw waiting;
      }

      return React.createElement(
        "div",
        null,
        [...rows.values()].flatMap((row) => row.programmes.map((programme) => programme.title)),
      );
    }

    const screen = (keys: string[], suspend = false) =>
      React.createElement(
        React.Suspense,
        { fallback: "Loading" },
        React.createElement(Grid, { keys, suspend }),
      );

    const gate = holdQueries(async () => answer([current]));
    await draw(screen(["a:1"]));
    await React.act(async () => {
      React.startTransition(() => root.render(screen(["a:3"], true)));
    });
    expect(suspended).toBe(true);
    await gate.release();
    expect(container.textContent).toContain(current.title);
  });

  const cell = (key: string, programme: Programme) =>
    container.querySelector(`[data-testid="grid-${key}-${programme.start}"]`);

  const detail = () => container.querySelector('[data-testid="live-detail"]');

  /** Live on its Guide, around now. */
  async function guide(screen: React.ComponentType = LiveTab) {
    await draw(React.createElement(screen));
    await settle();
    await click("Guide");

    if (container.textContent?.includes("Now")) await click("Now");
  }

  afterEach(async () => {
    const { closeDetail } = await import("../src/live-screen.tsx");

    while (closeDetail());

    // Live keeps the grid's day and window from one test to the next.
    state.focused = true;
    await guide(LiveHome);
  });

  it("reads the rows in view and reads each programme to VoiceOver with its channel, time and now", async () => {
    await install("a", 40);
    state.visible = 40;
    await guide();
    expect(cell("a:1", current)?.getAttribute("data-role")).toBe("button");
    expect(cell("a:1", current)?.getAttribute("aria-label")).toBe(
      `Channel 1, ${programmeRange(current)}, ${current.title}, now`,
    );
    expect(cell("a:1", next)?.getAttribute("aria-label")).toBe(
      `Channel 1, ${programmeRange(next)}, ${next.title}`,
    );
    expect(container.querySelector('[data-testid="live-guide"]')?.textContent).toContain(
      "No programme information",
    );

    const read = new Set(
      state.queries.filter((query) => query.mode === "day").flatMap((query) => query.ids),
    );

    expect(read.size).toBeLessThanOrEqual(24);
    expect(read.has("trusted-30")).toBe(false);
  });

  it.each([
    ["default text", 390, 1, true],
    ["one size above default", 402, 1.118, false],
    ["a larger text size on a narrow phone", 375, 1.353, false],
    ["a larger text size in a narrow window", 320, 1.235, false],
    ["large text", 390, 1.786, false],
  ])(
    "titles each quarter-hour programme's cell at %s, in an hour's window or 45 minutes",
    async (_size, width, fontScale, hour) => {
      state.window = { width, height: 844, fontScale };

      const short = ["Field Notes", "Weather Watch", "Tide Tables", "Kids Club"].map(
        (title, i) => ({
          title,
          start: at + (i - 1) * 15 * 60_000,
          stop: at + i * 15 * 60_000,
          description: null,
        }),
      );

      state.answer = async () => answer(short);
      await guide();

      // Around noon the window starts at 11:45, so Kids Club, 12:30 to 12:45, is in an hour only.
      for (const programme of short.slice(0, 3))
        expect(cell("a:1", programme)?.textContent).toContain(programme.title);
      expect(cell("a:1", short[3]!) !== null).toBe(hour);
    },
  );

  it("shows a programme too short for its title by the initials of its words, or its emoji", async () => {
    const brief = (title: string, start: number) => ({
      title,
      start,
      stop: start + 10 * 60_000,
      description: null,
    });

    const words = brief("👩‍🚀 launch Night", at);
    const emoji = brief("⚽️ 🏆", at + 10 * 60_000);
    state.answer = async () => answer([words, emoji]);
    await guide();
    expect(cell("a:1", words)?.textContent).toBe("LN");
    expect(cell("a:1", emoji)?.textContent).toBe("⚽️ 🏆");
  });

  it("moves its window by Earlier and Later, and its day, back to now", async () => {
    await guide();
    await click("Later");
    await click("Later");
    expect(cell("a:1", current)).toBeNull();
    expect(cell("a:1", next)).not.toBeNull();
    await click("Earlier");
    await click("Earlier");
    await click("Earlier");
    expect(cell("a:1", current)).not.toBeNull();
    expect(cell("a:1", next)).toBeNull();
    state.queries = [];
    await click("Next day");
    expect(state.queries.at(-1)?.from).toBe(new Date(2026, 9, 25).getTime());
    expect(container.textContent).toContain(
      new Date(2026, 9, 25).toLocaleDateString(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
      }),
    );
    await click("Now");
    expect(container.textContent).toContain("Today");
    expect(cell("a:1", current)).not.toBeNull();
    expect(cell("a:1", next)).not.toBeNull();
    expect(container.textContent).not.toContain("Now");
  });

  it("reads an empty day again on the owner's next minute, so a refused read recovers", async () => {
    state.answer = async () => answer([]);
    await guide();
    expect(cell("a:1", current)).toBeNull();
    expect(container.querySelector('[data-testid="live-guide"]')?.textContent).toContain(
      "No programme information",
    );
    state.answer = async (_mode, ids) =>
      ids[0] === "trusted-1" ? answer([current, next]) : answer([]);
    await tick();
    expect(cell("a:1", current)).not.toBeNull();
  });

  it("says where a window past the pages read, or between programmes, has gone", async () => {
    // Every page says there is more, so the grid stops after its own pages, before noon.
    state.answer = async (_mode, _ids, _from, _until, after) => {
      const start = Math.max(after, current.start - 6 * 3600_000) + 60_000;

      return answer([{ ...current, start, stop: start + 60_000 }], true);
    };

    await guide();
    expect(container.textContent).toContain("More in Schedule");
    state.answer = async () => answer([current]);
    await install();
    await guide();
    await click("Later");
    await click("Later");
    expect(container.textContent).toContain("Nothing in this window");
  });

  it("reads its rows again after the app returns from the background, so their cells still open", async () => {
    state.window = { width: 1032, height: 1376, fontScale: 1 };
    state.answer = async (mode, ids) =>
      mode === "detail" || ids[0] === "trusted-1" ? answer([current, next]) : answer([]);
    await guide();
    state.queries = [];
    await React.act(async () => owner().background());
    await settle();
    expect(state.queries).toEqual([]);
    await React.act(async () => owner().foreground());
    await settle();
    await click(`grid-a:1-${current.start}`);
    expect(detail()?.textContent).toContain(current.title);
    expect(detail()?.textContent).not.toContain("Programme unavailable");
  });

  it("reads a row again once another read evicts its tokens, so its cells still open", async () => {
    state.window = { width: 1032, height: 1376, fontScale: 1 };
    const base = state.answer!;
    state.answer = async (mode, ids, ...rest) =>
      mode === "detail" ? answer([current]) : base(mode, ids, ...rest);
    await guide();

    // Another screen reads a day of more programmes than the owner keeps tokens for.
    const many = Array.from({ length: 8200 }, (_, i) => ({
      title: `Filler ${i}`,
      start: current.start + i,
      stop: current.start + i + 1,
      description: null,
    }));

    // That read only: a native page holds at most 128, so a grid row never holds this many.
    const withMany = state.answer;
    state.answer = async (mode, ids, ...rest) => {
      if (ids[0] !== "trusted-3") return withMany(mode, ids, ...rest);
      state.answer = withMany;

      return answer(many);
    };

    await React.act(async () => {
      await owner().schedule("a:3", {
        from: new Date(2026, 9, 24).getTime(),
        until: new Date(2026, 9, 25).getTime(),
      });
    });
    await settle();
    await click(`grid-a:1-${current.start}`);
    expect(detail()?.textContent).toContain(current.description);
  });

  it("reads each row of a new day once, while its tokens evict the last day's", async () => {
    await install("a", 20);
    state.visible = 20;
    // 400 programmes a row through the day, so a day's rows hold most of the owner's tokens.
    state.answer = async (_mode, _ids, from) =>
      answer(
        Array.from({ length: 400 }, (_, i) => ({
          title: `Programme ${i}`,
          start: from + i * 216_000,
          stop: from + (i + 1) * 216_000,
          description: null,
        })),
      );
    await guide();
    state.queries = [];
    await click("Next day");

    const reads = state.queries
      .filter((query) => query.mode === "day")
      .map((query) => query.ids.join());

    // Channel 2 names no guide id, so no guide is asked for it.
    expect(reads).toHaveLength(19);
    expect(new Set(reads).size).toBe(19);

    for (let i = 1; i <= 20; i++)
      if (i !== 2) expect(container.querySelector(`[data-testid^="grid-a:${i}-"]`)).not.toBeNull();
  });

  it("shows rows scrolled ten away and back at once, without reading them again", async () => {
    await install("a", 40);
    state.visible = 10;
    state.answer = async () => answer([current, next]);
    await guide();

    for (const first of [10, 0]) {
      state.queries = [];
      state.first = first;
      await draw(React.createElement(LiveTab));
      await settle();
    }

    expect(state.queries).toEqual([]);

    // Channel 2 names no guide id, so it has no programmes.
    for (const n of [1, 3, 4, 5, 6, 7, 8, 9, 10]) expect(cell(`a:${n}`, current)).not.toBeNull();
  });

  it("starts no more reads in the background, even of a day being read", async () => {
    await guide();
    const gate = holdQueries(state.answer!);
    await click("Next day");
    await React.act(async () => owner().background());
    state.queries = [];
    await gate.release();
    expect(state.queries).toEqual([]);
    await React.act(async () => owner().foreground());
    await settle();
    expect(state.queries.filter((query) => query.mode === "day")).not.toEqual([]);
  });

  it("reads a new day's rows at once while the last day's reads still hang", async () => {
    await guide();
    const gate = holdQueries(state.answer!);
    await click("Next day");
    state.queries = [];
    await click("Next day");
    expect(state.queries.map((query) => query.from)).toContain(new Date(2026, 9, 26).getTime());
    await gate.release();
  });

  it("keeps one provider's rows reading while another provider changes", async () => {
    const a = part("a"),
      b = part("b");

    fixture().control.activations.set("b", {
      lease: "lease-b",
      generation: { id: "db-b", fetchedAt: Date.now(), until: Date.now() + 86400_000 },
    });
    await owner().restore(["a", "b"]);
    owner().setPart(a);
    owner().setPart(b);
    state.catalogue = {
      kind: "ready",
      failing: [],
      library: combine([
        { label: "a", part: a },
        { label: "b", part: b },
      ]),
    };
    const base = state.answer!;
    const held: (() => void)[] = [];
    let readsOfB = 0;
    state.answer = (mode, ids, from, until, after, lease) => {
      if (lease !== "lease-b") return base(mode, ids, from, until, after, lease);

      if (mode === "day" && ids[0] === "trusted-1" && from === new Date(2026, 9, 24).getTime())
        readsOfB++;

      return new Promise((resolve) =>
        held.push(() => void base(mode, ids, from, until, after, lease).then(resolve)),
      );
    };

    await guide();
    expect(readsOfB).toBe(1);
    // Provider a signs in again while b's rows are still being read.
    await React.act(async () => {
      setSource("a", {
        revision: 1,
        provider: xtreamProvider(
          { server: "https://fixture.test", username: "fixture", password: "canary" },
          { userAgent: "fixture" },
        ),
        login: [],
        secrets: NO_SECRETS,
      });
    });
    await settle();

    while (held.length) {
      await React.act(async () => held.splice(0).forEach((release) => release()));
      await settle();
    }

    expect(cell("b:1", current)).not.toBeNull();
    expect(readsOfB).toBe(1);
  });

  it("says a refused later page is in the Schedule, and reads it again in the next minute", async () => {
    let refuse = true;
    state.answer = async (_mode, _ids, _from, _until, after) =>
      after < 0
        ? answer(
            [
              {
                ...current,
                start: current.start - 6 * 3600_000,
                stop: current.start - 5 * 3600_000,
              },
            ],
            true,
          )
        : refuse
          ? { kind: "failed", error: "busy" }
          : answer([current]);
    await guide();
    expect(container.textContent).toContain("More in Schedule");
    refuse = false;
    await tick();
    expect(cell("a:1", current)).not.toBeNull();
  });

  it("opens a channel's Schedule over a grid programme, with Back to that Schedule", async () => {
    state.window = { width: 1032, height: 1376, fontScale: 1 };
    await guide();
    await click(`grid-a:1-${current.start}`);
    expect(detail()?.textContent).toContain("Back to Guide");
    await click("schedule-a:1");
    expect(detail()?.querySelector('[data-testid="guide-schedule"]')).not.toBeNull();
    await click(`programme-${current.start}`);
    expect(detail()?.textContent).toContain("Back to Schedule");
  });

  it("keeps a window moved by Earlier or Later on its day past midnight", async () => {
    await guide();
    await click("Later");
    await React.act(async () => {
      vi.setSystemTime(new Date(2026, 9, 25, 0, 1).getTime());
    });
    await tick();
    expect(container.textContent).not.toContain("Today");
    expect(cell("a:1", next)).not.toBeNull();
  });

  it("moves a 45-minute window by half an hour at large text", async () => {
    state.window = { width: 390, height: 844, fontScale: 1.786 };

    const quarter = (minutes: number) => ({
      title: `At ${minutes}`,
      start: at + minutes * 60_000,
      stop: at + (minutes + 15) * 60_000,
      description: null,
    });

    const [noon, one] = [quarter(0), quarter(60)];
    state.answer = async () => answer([noon, one]);
    await guide();
    expect(cell("a:1", noon)).not.toBeNull();
    // 12:15 to 13:00.
    await click("Later");
    expect(cell("a:1", noon)).toBeNull();
    expect(cell("a:1", one)).toBeNull();
    // 12:45 to 13:30.
    await click("Later");
    expect(cell("a:1", one)).not.toBeNull();
  });

  it("opens a programme on Live's stack and keeps the day, window and the programme marked when it returns", async () => {
    await guide();
    state.did = [];
    await click(`grid-a:1-${current.start}`);
    expect(state.did).toEqual([
      {
        pathname: "/live/programme",
        params: { channel: "a:1", detail: expect.stringMatching(/^g/) },
      },
    ]);
    await click("Later");
    await click("Later");
    // Another screen and back, as Back, a tab or a resize can remount it.
    await draw(React.createElement(Home));
    await draw(React.createElement(LiveTab));
    await settle();
    expect(cell("a:1", current)).toBeNull();
    await click("Earlier");
    await click("Earlier");
    expect(cell("a:1", current)?.getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps a programme open beside it while many rows scroll by and a minute passes", async () => {
    state.window = { width: 1032, height: 1376, fontScale: 1 };
    await install("a", 80);

    // A realistic day, 48 programmes a row, so the rows read mint thousands of detail tokens.
    const day = [
      current,
      ...Array.from({ length: 47 }, (_, i) => ({
        title: `Later programme ${i}`,
        start: current.stop + i * 60_000,
        stop: current.stop + (i + 1) * 60_000,
        description: null,
      })),
    ];

    state.answer = async (mode) => (mode === "detail" ? answer([current]) : answer(day));
    state.visible = 16;
    await guide();
    state.did = [];
    await click(`grid-a:1-${current.start}`);
    expect(detail()?.textContent).toContain(current.description);

    for (const first of [16, 32, 48, 64]) {
      state.first = first;
      await draw(React.createElement(LiveTab));
      await settle();
    }

    expect(state.queries.some((query) => query.ids.includes("trusted-75"))).toBe(true);
    await tick();
    expect(detail()?.textContent).toContain(current.description);
    // Scrolled back, its row is read again with the programme still marked.
    state.first = 0;
    await draw(React.createElement(LiveTab));
    await settle();
    expect(cell("a:1", current)?.getAttribute("aria-pressed")).toBe("true");
    expect(state.did).toEqual([]);
    await click("Back to Guide");
    expect(detail()?.textContent).toBe("Choose a channel's Schedule");
  });

  it("shows a retryable read failure on Schedule when native reads fail by disk error, 2-second timeout, or refusal, and recovers on retry", async () => {
    state.params = { channel: "a:1" };

    // 1. Disk error with nothing shown before it.
    state.answer = async () => ({ kind: "failed", error: "disk" });
    await draw(React.createElement(ScheduleScreen, { origin: "live" }));
    await settle();
    expect(container.textContent).toContain("Guide unavailable");
    expect(container.textContent).not.toContain("No programme information for this day");
    state.answer = async () => answer([current]);
    await click("Try again");
    expect(container.textContent).toContain(current.title);
    expect(container.textContent).not.toContain("Guide unavailable");

    // 2. Refresh fails after a valid read: keep existing programmes visible with retry.
    state.answer = async () => ({ kind: "failed", error: "disk" });
    await tick();
    expect(container.textContent).toContain(current.title);
    expect(container.textContent).toContain("Couldn't update schedule");
    state.answer = async () => answer([current, next]);
    await click("Try again");
    expect(container.textContent).toContain(next.title);
    expect(container.textContent).not.toContain("Couldn't update schedule");

    // 3. 2-second timeout with nothing shown before it (new day).
    let releaseTimeout: (() => void) | undefined;
    state.answer = () =>
      new Promise((resolve) => {
        releaseTimeout = () => resolve({ kind: "cancelled" });
      });
    await click("Next day");
    await React.act(async () => {
      vi.advanceTimersByTime(2001);
    });
    await React.act(async () => releaseTimeout?.());
    await settle();
    expect(container.textContent).toContain("Guide unavailable");
    expect(container.textContent).not.toContain("No programme information for this day");

    // 4. Job refusal with nothing shown before it (another new day).
    const begin = fixture().native.begin;
    fixture().native.begin = () => false;

    try {
      await click("Next day");
      expect(container.textContent).toContain("Guide unavailable");
      expect(container.textContent).not.toContain("No programme information for this day");
    } finally {
      fixture().native.begin = begin;
    }

    state.answer = async () => answer([next]);
    await click("Try again");
    expect(container.textContent).toContain(next.title);
  });

  it("localizes Schedule read failure and retry copy across all five iOS locales", async () => {
    state.params = { channel: "a:1" };
    state.answer = async () => ({ kind: "failed", error: "disk" });

    const expected: readonly [Locale, string, string][] = [
      ["en-US", "Guide unavailable", "Try again"],
      ["nl-NL", "Gids niet beschikbaar", "Opnieuw proberen"],
      ["fr-FR", "Guide indisponible", "Réessayer"],
      ["de-DE", "Programmführer nicht verfügbar", "Erneut versuchen"],
      ["es-ES", "Guía no disponible", "Reintentar"],
    ];

    try {
      await draw(React.createElement(ScheduleScreen, { origin: "live" }));
      await settle();

      for (const [locale, headline, retryLabel] of expected) {
        await React.act(async () => setLanguage({ locale, formats: locale }));
        expect(container.textContent, locale).toContain(headline);
        expect(
          [...container.querySelectorAll("button")].some(
            (button) => button.textContent === retryLabel,
          ),
          locale,
        ).toBe(true);
      }
    } finally {
      await React.act(async () => setLanguage({ locale: "en-US", formats: "en-US" }));
    }
  });

  it("shows retryable error on Programme when native detail read fails and keeps a shown programme on refresh failure", async () => {
    state.params = { channel: "a:1" };
    state.answer = async () => answer([current]);
    await draw(React.createElement(ScheduleScreen, { origin: "live" }));
    await settle();
    await click(`programme-${current.start}`);
    state.params = (state.did.at(-1) as { params: typeof state.params }).params;

    // Initial detail read fails with a disk error.
    state.answer = async () => ({ kind: "failed", error: "disk" });
    await draw(React.createElement(ProgrammeScreen, { origin: "live" }));
    await settle();
    expect(container.textContent).toContain("Guide unavailable");
    expect(container.textContent).not.toContain("Programme unavailable");

    // Retry once reads recover.
    state.answer = async () => answer([current]);
    await click("Try again");
    expect(container.textContent).toContain(current.description);

    // Refresh fails after the programme is already shown: keep existing details mounted with retry.
    state.answer = async () => ({ kind: "failed", error: "disk" });
    await tick();
    expect(container.textContent).toContain(current.description);
    expect(container.textContent).toContain("Guide unavailable");
    state.answer = async () => answer([current]);
    await click("Try again");
    expect(container.textContent).toContain(current.description);
    expect(container.textContent).not.toContain("Guide unavailable");

    // Reminder/start route (`programmeAt`) also surfaces retryable guide error instead of unavailable.
    state.params = { channel: "a:1" };
    state.answer = async () => ({ kind: "failed", error: "disk" });
    await draw(
      React.createElement(Programme, {
        channel: "a:1",
        detail: "",
        start: current.start,
        origin: "live",
      }),
    );
    await settle();
    expect(container.textContent).toContain("Guide unavailable");
    expect(container.textContent).not.toContain("Programme unavailable");
    state.answer = async () => answer([current]);
    await click("Try again");
    expect(container.textContent).toContain(current.description);
  });

  it("retries failed Schedule pagination by fetching the missing next page", async () => {
    state.params = { channel: "a:1" };
    let failSecond = true;

    state.answer = async (_mode, _ids, _from, _until, after) => {
      if (after < 0) return answer([current], true);

      if (failSecond) return { kind: "failed", error: "disk" };

      return answer([next]);
    };

    await draw(React.createElement(ScheduleScreen, { origin: "live" }));
    await settle();
    expect(container.textContent).toContain(current.title);
    expect(container.textContent).not.toContain(next.title);

    await click("Show more");
    expect(container.textContent).toContain(current.title);
    expect(container.textContent).toContain("Couldn't update schedule");

    failSecond = false;
    await click("Try again");
    expect(container.textContent).toContain(current.title);
    expect(container.textContent).toContain(next.title);
    expect(container.textContent).not.toContain("Couldn't update schedule");
  });

  it("says nothing of the provider's own guide beside programmes an added guide answers", async () => {
    // The provider's guide couldn't be opened; the added one lists its channel.
    fixture().control.activations.set("xmltv-1", {
      lease: "added",
      generation: { id: "db-x", fetchedAt: Date.now(), until: Date.now() + 7 * 86400_000 },
    });
    const restore = fixture().native.restore;
    fixture().native.restore = async (ids, kept) =>
      (await restore(ids, kept)).map((each) =>
        each.subscriptionId === "a" ? { subscriptionId: "a", error: "unavailable" } : each,
      );

    try {
      await owner().restore(["a", "xmltv-1"]);
      owner().configure(new Map([["xmltv-1", undefined]]), new Map());
      state.params = { channel: "a:1" };
      await draw(React.createElement(ScheduleScreen, { origin: "live" }));
      await settle();
      expect(container.textContent).toContain(current.title);
      expect(container.textContent).not.toContain("Guide unavailable");
      expect(container.textContent).not.toContain("Guide may be out of date");
      await click(`programme-${current.start}`);
      state.params = (state.did.at(-1) as { params: typeof state.params }).params;
      await draw(React.createElement(ProgrammeScreen, { origin: "live" }));
      await settle();
      expect(container.textContent).toContain(current.description);
      expect(container.textContent).not.toContain("Guide unavailable");
      state.visible = 1;
      await draw(React.createElement(LiveHome));
      await settle();
      await click("Guide");
      expect(container.textContent).toContain(current.title);
      expect(container.textContent).not.toContain("Guide unavailable");

      // Six hours on, the guide that answers is the one that is out of date.
      vi.setSystemTime(at + 7 * 3600_000);
      state.answer = async () => answer([{ ...current, stop: at + 8 * 3600_000 }]);
      state.params = { channel: "a:1" };
      await draw(React.createElement(ScheduleScreen, { origin: "live" }));
      await tick();
      expect(container.textContent).toContain("Guide may be out of date");
    } finally {
      fixture().native.restore = restore;
      owner().configure(new Map(), new Map());
      await owner().forget("xmltv-1");
    }
  });

  it("shows Guide unavailable on a Guide grid row whose first-page read fails, then recovers on the next minute", async () => {
    state.answer = async () => ({ kind: "failed", error: "disk" });
    await draw(React.createElement(LiveHome));
    await settle();
    await click("Guide");
    expect(container.textContent).toContain("Channel 1Guide unavailable");
    expect(container.textContent).not.toContain("Channel 1No programme information");

    state.answer = async () => answer([current, next]);
    await tick();
    expect(container.textContent).toContain(current.title);
    expect(container.textContent).not.toContain("Channel 1Guide unavailable");
  });
});

describe("Live's Guide grid as it scrolls", () => {
  const today = { from: new Date(2026, 9, 24).getTime(), until: new Date(2026, 9, 25).getTime() };
  const tomorrow = { from: today.until, until: new Date(2026, 9, 26).getTime() };

  /** The keys of `count` channels from the `first`. Channel 2 has no guide id, so none starts there. */
  const rows = (first: number, count = 8) =>
    Array.from({ length: count }, (_, i) => `a:${first + i}`);

  /** The channels whose day was read, by key, a page each. */
  const asked = () =>
    state.queries
      .filter((query) => query.mode === "day")
      .map((query) => query.ids.join().replace("trusted-", "a:"));

  /** `count` programmes through the day, each named by `word` and the guide id it is on. */
  const programmes = (ids: readonly string[], from: number, count: number, word = "On") =>
    Array.from({ length: count }, (_, i) => ({
      title: `${word} ${ids.join()}`,
      start: from + i * 60_000,
      stop: from + (i + 1) * 60_000,
      description: null,
    }));

  /** What the native guide has for a channel, under the id it was asked by. */
  const reply = (
    ids: readonly string[],
    found: readonly Programme[],
    more = false,
  ): Result<Query> => ({ kind: "ok", value: { guideId: ids[0] ?? null, rows: found, more } });

  /** A day of `count` programmes in native pages of 128. */
  const paged =
    (count: number, word?: string): NonNullable<typeof state.answer> =>
    async (_mode, ids, from, _until, after) => {
      const left = programmes(ids, from, count, word).filter((each) => each.start > after);

      return reply(ids, left.slice(0, 128), left.length > 128);
    };

  /** What each draw of the grid showed: the titles of the rows in view, or null for a blank one. */
  let draws: Map<string, string | null>[] = [];
  /** The most programmes any draw since `draws` was cleared had of rows out of view. */
  let kept = 0;
  let day = today;
  let Grid: React.ComponentType<{ keys: readonly string[]; on: typeof today }>;

  /** Scrolls to `keys` and lets their reads land. The draws and reads are of this scroll alone. */
  async function scrollTo(keys: readonly string[]) {
    draws = [];
    kept = 0;
    state.queries = [];
    await draw(React.createElement(Grid, { keys, on: day }));
    await settle();
  }

  /** The rows in view that the draw at `index` of the last scroll left blank. */
  const blank = (index: number) =>
    [...(draws.at(index) ?? [])].flatMap(([key, title]) => (title === null ? [key] : []));

  beforeEach(async () => {
    const { useGuideGrid } = await import("../src/guide-ui.tsx");
    day = today;

    Grid = ({ keys, on }) => {
      if (state.catalogue.kind !== "ready") throw new Error("Catalogue missing");
      const read = useGuideGrid(keys, on, state.catalogue.library);
      draws.push(
        new Map(keys.map((key) => [key, read.rows.get(key)?.programmes[0]?.title ?? null])),
      );
      kept = Math.max(
        kept,
        [...read.rows].reduce(
          (n, [key, row]) => n + (keys.includes(key) ? 0 : row.programmes.length),
          0,
        ),
      );

      return null;
    };

    await install("a", 90);
    state.answer = paged(4);
  });

  // Every test has the same guide owner, which `install` leaves its mappings.
  afterEach(async () => {
    await React.act(async () => owner().configure(new Map(), new Map()));
  });

  it("shows rows scrolled ten away and back, or a row, on the first draw without reading them", async () => {
    await scrollTo(rows(3, 10));
    expect(asked()).toEqual(rows(3, 10));
    await scrollTo(rows(13, 10));
    expect(asked()).toEqual(rows(13, 10));

    for (const first of [3, 4, 3]) {
      await scrollTo(rows(first, 10));
      expect(blank(0)).toEqual([]);
      expect(asked()).toEqual([]);
    }
  });

  it("reads 16 channels once each over five screens of eight between them", async () => {
    const reads: string[] = [];

    for (const first of [3, 11, 3, 11, 3]) {
      await scrollTo(rows(first));
      reads.push(...asked());
    }

    expect(reads).toEqual(rows(3, 16));
  });

  it("keeps the rows out of view seen last, not read last, up to 1536 programmes", async () => {
    // 16 rows of 96 are kept, two screens of eight.
    state.answer = paged(96);

    for (const first of [3, 11, 19, 3, 27]) await scrollTo(rows(first));

    // Channels 3 to 10 were read first and seen again since; 11 to 18 were seen longest ago.
    await scrollTo(rows(3));
    expect(asked()).toEqual([]);
    await scrollTo(rows(19));
    expect(asked()).toEqual([]);
    await scrollTo(rows(11));
    expect(asked()).toEqual(rows(11));
  });

  it("keeps every row in view, however many programmes, and six rows of 256 out of view", async () => {
    state.answer = paged(256);
    await scrollTo(rows(30, 24));
    const evictions = owner().withdrawals.get();

    for (let first = 31; first <= 37; first++) await scrollTo(rows(first, 24));
    expect(blank(-1)).toEqual([]);
    expect(owner().withdrawals.get()).toBe(evictions);
    await scrollTo(rows(30, 24));
    // The seventh back, which was seen longest ago, is read again, in two pages.
    expect(blank(0)).toEqual(["a:30"]);
    expect(asked()).toEqual(["a:30", "a:30"]);
  });

  it("gives a withdrawn row's room to the rows seen before it", async () => {
    const parts = ["a", "b"].map((id) => part(id, 40));

    for (const { subscriptionId: id } of parts)
      fixture().control.activations.set(id, {
        lease: `lease-${id}`,
        generation: { id: `db-${id}`, fetchedAt: Date.now(), until: Date.now() + 86400_000 },
      });
    await owner().restore(["a", "b"]);
    parts.forEach((each) => owner().setPart(each));
    const library = combine(parts.map((each) => ({ label: each.subscriptionId, part: each })));
    state.catalogue = { kind: "ready", failing: [], library };
    state.answer = paged(96);
    await scrollTo(rows(3));
    await scrollTo(rows(3).map((key) => key.replace("a:", "b:")));
    await scrollTo(rows(11));
    await React.act(async () => owner().setPart(parts[1]!));
    await scrollTo(rows(19));
    await scrollTo(rows(3));
    expect(blank(0)).toEqual([]);
    expect(asked()).toEqual([]);
  });

  it.each([
    ["fewer rows", 8],
    ["as many rows", 24],
  ])("keeps rows shown without a read when %s then read two more", async (_view, count) => {
    // 30 rows of 256 programmes hold most of the tokens the owner keeps.
    state.answer = paged(256);

    for (const first of [30, 36, 30]) await scrollTo(rows(first, 24));
    expect(asked()).toEqual([]);
    await scrollTo(rows(28, count));

    for (const index of draws.keys())
      expect(blank(index).filter((key) => !["a:28", "a:29"].includes(key))).toEqual([]);
    expect(blank(-1)).toEqual([]);
    // Two pages each.
    expect(asked().sort()).toEqual(["a:28", "a:28", "a:29", "a:29"]);
  });

  it("never blanks a full screen's rows over a long scroll down and back up past its start", async () => {
    state.answer = paged(256);
    let before: readonly string[] = [];

    const steps = [
      ...Array.from({ length: 31 }, (_, i) => 35 + i),
      ...Array.from({ length: 42 }, (_, i) => 64 - i),
    ];

    for (const first of steps) {
      const keys = rows(first, 24);
      await scrollTo(keys);
      const stayed = before.filter((key) => keys.includes(key));
      expect(
        draws.flatMap((_, index) => blank(index)).filter((key) => stayed.includes(key)),
      ).toEqual([]);
      expect(blank(-1)).toEqual([]);
      before = keys;
    }
  });

  it("keeps at most 1536 programmes out of view on every draw, though no read lands", async () => {
    state.answer = paged(256);
    await scrollTo(rows(3));
    // One row of the eight stays, as in a window made short: six of the other seven are kept.
    await scrollTo(rows(3, 1));
    expect(kept).toBe(1536);
    expect(asked()).toEqual([]);
    await scrollTo(rows(3));
    expect(blank(-1)).toEqual([]);
    const gate = holdQueries(paged(256));

    for (const first of [11, 19, 27, 35]) {
      await scrollTo(rows(first));
      expect(kept).toBe(1536);
    }

    await gate.release();
    expect(blank(-1)).toEqual([]);
    expect(kept).toBe(1536);
  });

  it("reads an empty, failed or refused row again once back in view, and none of the rest", async () => {
    const base = paged(4);
    let broken = true;
    state.answer = async (mode, ids, from, until, after, lease) => {
      const id = broken ? ids[0] : undefined;

      if (id === "trusted-3") return reply(ids, []);

      if (id === "trusted-4") return { kind: "failed", error: "disk" };

      if (id === "trusted-5")
        return after < 0
          ? reply(ids, programmes(ids, from, 4), true)
          : { kind: "failed", error: "busy" };

      return base(mode, ids, from, until, after, lease);
    };

    await scrollTo(rows(3));
    await scrollTo(rows(11));
    await scrollTo(rows(3));
    // Channel 5's second page is refused again.
    expect(asked().sort()).toEqual(["a:3", "a:4", "a:5", "a:5"]);
    expect(blank(0)).toEqual(["a:3", "a:4", "a:5"]);
    // Nothing is read on the way this time, so nothing lands to drop them.
    await scrollTo(rows(11));
    expect(asked()).toEqual([]);
    broken = false;
    await scrollTo(rows(3));
    expect(blank(0)).toEqual(["a:3", "a:4", "a:5"]);
    expect(asked().sort()).toEqual(["a:3", "a:4", "a:5"]);
    expect(blank(-1)).toEqual([]);
    await scrollTo(rows(11));
    await scrollTo(rows(3));
    expect(asked()).toEqual([]);
  });

  it("reads a failed row that came back into view under another screen, once that closes", async () => {
    const base = paged(4);
    state.answer = async (mode, ids, ...rest) =>
      ids[0] === "trusted-4" ? { kind: "failed", error: "disk" } : base(mode, ids, ...rest);
    await scrollTo(rows(11));
    await scrollTo(rows(3));
    expect(blank(-1)).toEqual(["a:4"]);
    state.answer = base;
    state.focused = false;
    await scrollTo(rows(11));
    await scrollTo(rows(3));
    expect(asked()).toEqual([]);
    state.focused = true;
    await scrollTo(rows(3));
    expect(asked()).toEqual(["a:4"]);
    expect(blank(-1)).toEqual([]);
  });

  it("shows no row of another day, even before that day's are read", async () => {
    // A provider of this test's own: none of its days was withdrawn, so only the day tells them apart.
    await install("days", 20);
    const [near, far] = [3, 11].map((first) => rows(first).map((key) => key.replace("a", "days")));
    await scrollTo(near!);
    await scrollTo(far!);

    for (const other of [tomorrow, today]) {
      const gate = holdQueries(paged(4, "New"));
      day = other;
      await scrollTo(far!);
      await scrollTo(near!);
      expect(blank(0)).toEqual(near);
      expect(blank(-1)).toEqual(near);
      await gate.release();
      expect(blank(-1)).toEqual([]);
      expect(asked()).toEqual(rows(3));
      expect(new Set(state.queries.map((query) => query.from))).toEqual(new Set([other.from]));
      await scrollTo(far!);
    }
  });

  const provider = xtreamProvider(
    { server: "https://fixture.test", username: "fixture", password: "canary" },
    { userAgent: "fixture" },
  );

  it.each<[string, () => Promise<void>]>([
    [
      "a guide downloaded again",
      async () => {
        const activation = fixture().control.activations.get("a")!;
        fixture().control.activations.set("a", {
          ...activation,
          generation: { id: "newer", fetchedAt: Date.now() + 1, until: Date.now() + 86400_000 },
        });
        await owner().restore(["a"]);
      },
    ],
    ["new guide contents with no change of status", async () => owner().setPart(part("a", 90))],
    [
      "a channel mapping",
      async () => owner().configure(new Map(), new Map([["a:80", "trusted-1"]])),
    ],
    [
      "a new login",
      async () => {
        setSource("a", { revision: 2, provider, login: [], secrets: NO_SECRETS });
        await owner().attach("a");
      },
    ],
    [
      "another catalogue",
      async () => {
        const library = combine([{ label: "a", part: part("a", 90) }]);
        state.catalogue = { kind: "ready", failing: [], library };
      },
    ],
    [
      "the background and back",
      async () => {
        owner().background();
        owner().foreground();
      },
    ],
    [
      "another read that evicts their tokens",
      async () => {
        const base = state.answer!;
        state.answer = async (_mode, ids, from) => reply(ids, programmes(ids, from, 8200));
        await owner().schedule("a:80", today);
        state.answer = base;
      },
    ],
  ])("shows no row kept out of view after %s, and reads it again", async (_change, change) => {
    await scrollTo(rows(3));
    await scrollTo(rows(11));
    // Nothing read since the change lands before the scroll back.
    const gate = holdQueries(paged(4, "New"));
    await React.act(change);
    await settle();
    await scrollTo(rows(3));
    expect(blank(0)).toEqual(rows(3));
    expect(blank(-1)).toEqual(rows(3));
    await gate.release();
    expect(asked()).toEqual(rows(3));
    expect([...draws.at(-1)!.values()]).toEqual(
      rows(3).map((key) => `New ${key.replace("a:", "trusted-")}`),
    );
  });
});
