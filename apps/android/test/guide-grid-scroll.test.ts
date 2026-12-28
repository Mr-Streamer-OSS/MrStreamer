import { mount, ui } from "./guide-grid-fixture.ts";
import { act, createElement as h, useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Query, Result } from "@mrstreamer/mobile/guide/native";
import { guideFixture } from "./guide-fixture.ts";
import type { GuideNative } from "../src/guide/guide-native.ts";
import type { GuideOrigin } from "../src/guide/guide.ts";

// The Guide grid over the app's real guide owner and hooks: only the native module, and the list,
// which mounts the rows near the screen, are stand-ins.

const NOON = new Date(2026, 9, 24, 12).getTime();

// Before the guide owner loads, which keeps the clock it finds.
vi.useFakeTimers({ toFake: ["Date"], now: NOON });

const { native: phone, control } = guideFixture();

/** Begins each programme's title, so one read since it changed shows. */
let word = "On";

vi.doMock("../src/guide/guide-native.ts", () => ({ nativeGuide: () => phone }));

vi.doUnmock("../src/guide/hooks.ts");

vi.doMock("../src/guide/runtime.ts", async () => {
  const { guide } = await import("../src/guide/guide.ts");
  const { store } = await import("../src/platform/store.ts");

  return {
    guide,
    catalogueFailures: store(new Set<string>()),
    retryGuideChannels() {},
    startGuide: async () => {},
    useGuideStatus: () => useSyncExternalStore(guide.subscribe, guide.getSnapshot),
  };
});

const { GuideGrid } = await import("../src/guide/grid.tsx");
const { guide, localDay, origins } = await import("../src/guide/guide.ts");

const CHANNELS = 120;
const SCREEN = 8;
const PAGE = 128;

type Ask = Parameters<GuideNative["query"]>;

/** The channel keys from `first`, a screen of them unless told. */
const rows = (first: number, count = SCREEN) =>
  Array.from({ length: count }, (_, i) => `a:${first + i}`);

const reply = (id: string, found: Query["rows"] = [], more = false): Result<Query> => ({
  kind: "ok",
  value: { guideId: id, rows: found, more },
});

/** A channel's day of `count` programmes end to end, in the native guide's pages. */
const day =
  (count: number) =>
  async (...[, , , ids, , , from, until, after]: Ask) => {
    const id = ids[0]!;
    const length = (until - from) / count;

    const left = Array.from({ length: count }, (_, i) => ({
      title: `${word} ${id}`,
      start: from + i * length,
      stop: from + (i + 1) * length,
      description: null,
    })).filter((programme) => programme.start > after);

    return reply(id, left.slice(0, PAGE), left.length > PAGE);
  };

/** What the native guide answers a day's page with. */
let answer = day(48);

/** The channels whose day was asked of the native guide, a page each. */
let asked: string[] = [];

/** Holds the native guide's answers until it opens. */
let gate: PromiseWithResolvers<void> | null = null;
let screen: Awaited<ReturnType<typeof mount>>;

phone.query = async (...ask) => {
  const reading = answer;
  asked.push(ask[3][0]!.replace("guide-", "a:"));
  await gate?.promise;

  return reading(...ask);
};

const part = () => {
  const ids = Array.from({ length: CHANNELS }, (_, i) => String(i));

  return {
    subscriptionId: "a",
    guideIds: new Map(ids.map((id) => [id, [`guide-${id}`]])),
    byId: new Map(ids.map((id) => [id, { id, key: `a:${id}`, title: `Channel ${id}` }])),
  };
};

const origin = (): GuideOrigin => ({
  revision: 1,
  login: [],
  provider: {
    liveGuideRequest: async () => ({ kind: "request", url: "https://guide.test", headers: {} }),
  },
});

/** Signs the provider in, as after a change of its login. */
async function signIn() {
  origins.set("a", origin());
  await guide.attach("a");
}

/** Saves a guide with programmes until a day from now for `id`, which attaching it opens. */
const save = (id: string) =>
  control.activations.set(id, {
    lease: id,
    generation: { id, fetchedAt: NOON, until: NOON + 24 * 3600_000 },
  });

const settle = () =>
  act(async () => {
    for (let n = 0; n < 4; n++) await new Promise((next) => setImmediate(next));
  });

const release = async () => {
  gate?.resolve();
  gate = null;
  await settle();
};

const row = (key: string) => screen.container.querySelector(`[data-row="${key}"]`);

/** The rows of `keys` that show no programmes. */
const blank = (keys: readonly string[]) =>
  keys.filter(
    (key) =>
      !row(key)?.querySelector(`[aria-label*="${key.replace("a:", "guide-")},"],
    [aria-label$="${key.replace("a:", "guide-")}"]`),
  );

/** Scrolls to the `count` rows from `first`, before any day read for them lands. */
async function look(first: number, count = SCREEN, mounted?: readonly [number, number]) {
  asked = [];
  gate ??= Promise.withResolvers<void>();
  const [from, to] = mounted ?? [Math.max(0, first - count), first + 2 * count];
  await act(async () => ui.mountRows(from, to));
  await act(async () => ui.viewRows(first, first + count));
  await settle();
}

/** Scrolls there: the rows blank before their days land, and the pages asked for. */
async function scroll(first: number, count = SCREEN) {
  await look(first, count);
  const before = blank(rows(first, count));
  await release();

  return { blank: before, asked };
}

const NOTHING = { blank: [], asked: [] };

beforeEach(async () => {
  vi.setSystemTime(NOON);
  answer = day(48);
  word = "On";
  asked = [];
  save("a");
  await guide.restore(["a"]);
  await signIn();
  // Opened with no channels yet, so each test scrolls to its own first rows.
  screen = await mount(h(GuideGrid));
  await act(async () => guide.setPart(part()));
});

afterEach(async () => {
  await release();
  await screen.close();
  await act(async () => {
    guide.foreground();
    guide.configure(new Map(), new Map());
    origins.clear();
    await guide.forget("a");
  });
});

it("shows rows still mounted at once as they come back, without reading them again", async () => {
  expect(await scroll(8)).toEqual({ blank: rows(8), asked: rows(8) });
  expect(await scroll(12)).toEqual({ blank: rows(16, 4), asked: rows(16, 4) });

  for (const first of [8, 12, 10, 8]) expect(await scroll(first)).toEqual(NOTHING);
});

it("shows rows that were unmounted at once as they come back, without reading them again", async () => {
  // The four screens between are 32 channels of 48 programmes, as many as are kept.
  for (const first of [0, 40, 80]) await scroll(first);
  expect(row("a:0")).toBeNull();
  await look(0);
  expect(row("a:80")).toBeNull();
  expect(blank(rows(0))).toEqual([]);
  expect(asked).toEqual([]);
  expect(await scroll(40)).toEqual(NOTHING);
});

it("keeps the rows out of view seen last, not read last, up to 1536 programmes", async () => {
  // 16 rows of 96 are kept, two screens, the one just left among them.
  answer = day(96);
  await scroll(0);
  await scroll(20);
  expect(await scroll(0)).toEqual(NOTHING);
  await scroll(40);
  // Read before the rows from 20, but seen since.
  expect(await scroll(0)).toEqual(NOTHING);
  expect(await scroll(20)).toEqual({ blank: rows(20), asked: rows(20) });
});

it("keeps at most 1536 programmes out of view at every scroll, though no read lands", async () => {
  answer = day(256);

  // Every row is mounted, so each one kept out of view shows.
  const kept = (first: number, count: number) => {
    const past = rows(0, CHANNELS).filter((key) => !rows(first, count).includes(key));

    return (past.length - blank(past).length) * 256;
  };

  const all = [0, CHANNELS] as const;
  await look(0, SCREEN, all);
  await release();
  // As a window made short: seven rows leave, and none is read.
  await look(0, 1, all);
  expect(kept(0, 1)).toBe(1536);
  expect(asked).toEqual([]);
  await look(0, SCREEN, all);
  // The row past them, in two pages once the first lands.
  expect(asked).toHaveLength(1);
  await release();

  for (const first of [8, 16, 24, 32]) {
    await look(first, SCREEN, all);
    expect(kept(first, SCREEN)).toBe(1536);
  }

  await release();
  expect(blank(rows(32))).toEqual([]);
  expect(kept(32, SCREEN)).toBe(1536);
});

it("reads only the rows new to a dense screen, over a long scroll down and back", async () => {
  // 24 rows in view of 256 programmes hold most of the detail tokens the owner keeps.
  answer = day(256);
  await scroll(30, 24);
  let before = rows(30, 24);

  const steps = [
    ...Array.from({ length: 15 }, (_, i) => 32 + i * 2),
    ...Array.from({ length: 28 }, (_, i) => 58 - i * 2),
  ];

  for (const first of steps) {
    const keys = rows(first, 24);
    const stayed = before.filter((key) => keys.includes(key));
    const withdrawn = stayed.map((key) => guide.withdrawn(key, localDay(NOON).from));
    const scrolled = await scroll(first, 24);
    expect([...scrolled.blank, ...scrolled.asked].filter((key) => stayed.includes(key))).toEqual(
      [],
    );
    // The programmes of the rows that stay still open.
    expect(stayed.map((key) => guide.withdrawn(key, localDay(NOON).from))).toEqual(withdrawn);
    expect(blank(keys)).toEqual([]);
    before = keys;
  }
});

it.each([
  ["still mounted", 12],
  ["unmounted", 60],
])("reads an empty, failed or cut short row %s again as it comes back", async (_where, away) => {
  const whole = day(256);
  let broken = true;
  const once = { blank: ["a:0", "a:1", "a:2"], asked: ["a:0", "a:1", "a:2"] };

  answer = async (...ask) => {
    const [id, after] = [ask[3][0]!, ask[8]];

    if (id === "guide-3" || !broken) return day(48)(...ask);

    if (id === "guide-0") return reply(id);

    if (id === "guide-1") return { kind: "failed", error: "disk" };

    if (id === "guide-2" && after >= 0) return { kind: "failed", error: "busy" };

    return id === "guide-2" ? whole(...ask) : day(48)(...ask);
  };

  await scroll(0, 4);
  expect(screen.container.textContent).toContain("Couldn't update schedule");
  await scroll(away, 4);
  const again = await scroll(0, 4);
  expect(again.blank).toEqual(once.blank);
  // The third's second page is refused again.
  expect(again.asked).toEqual([...once.asked, "a:2"]);
  await scroll(away, 4);
  broken = false;
  expect(await scroll(0, 4)).toEqual(once);
  expect(screen.container.textContent).not.toContain("Couldn't update schedule");
  await scroll(away, 4);
  expect(await scroll(0, 4)).toEqual(NOTHING);
});

it("reads a failed row again that left the view before the app went to the background", async () => {
  answer = async (...ask) =>
    ask[3][0] === "guide-1" ? { kind: "failed", error: "disk" } : day(48)(...ask);
  await scroll(0);
  await scroll(12);
  await act(async () => guide.background());
  answer = day(48);
  await act(async () => guide.foreground());
  await settle();
  expect(await scroll(0)).toEqual({ blank: rows(0), asked: rows(0) });
  expect(blank(rows(0))).toEqual([]);
});

const changes: [string, () => Promise<void> | void][] = [
  [
    "a guide downloaded again",
    async () => {
      control.prepare = async () => ({ kind: "ok", value: { kind: "candidate", id: "newer" } });
      await guide.refresh("a");
    },
  ],
  ["another channel list", () => guide.setPart(part())],
  ["a channel mapping", () => guide.configure(new Map(), new Map([["a:90", "guide-1"]]))],
  ["a new login", signIn],
  [
    "the background and back",
    () => {
      guide.background();
      guide.foreground();
    },
  ],
];

/** Reads a day of `count` programmes in one page, for each of which the owner holds a token. */
const mint = async (count: number) => {
  const [before, held] = [answer, gate];
  gate = null;
  answer = async (...[, , , ids, , , from]) =>
    reply(
      ids[0]!,
      Array.from({ length: count }, (_, i) => ({
        title: "Other",
        start: from + i,
        stop: from + i + 1,
        description: null,
      })),
    );
  await guide.schedule("a:110", localDay(NOON));
  answer = before;
  gate = held;
};

it.each([...changes, ["a read that evicts their programmes", () => mint(8192)] as const])(
  "shows no row kept out of view after %s, and reads it again",
  async (_change, change) => {
    await scroll(0);
    await scroll(40);
    word = "New";
    await act(async () => change());
    await settle();
    await look(0);
    expect(blank(rows(0))).toEqual(rows(0));
    await release();
    expect(asked).toEqual(rows(0));
    expect(row("a:0")?.innerHTML).toContain("New guide-0");
    await scroll(40);
    expect(await scroll(0)).toEqual(NOTHING);
  },
);

it.each(changes)(
  "keeps the rows in view through %s, reading each again once",
  async (_c, change) => {
    await scroll(0);
    asked = [];
    word = "New";
    gate = Promise.withResolvers<void>();
    await act(async () => change());
    await settle();
    expect(blank(rows(0))).toEqual([]);
    expect(row("a:0")?.innerHTML).toContain("On guide-0");
    await release();
    expect(asked).toEqual(rows(0));
    expect(row("a:0")?.innerHTML).toContain("New guide-0");
  },
);

it("shows no row kept out of view once a guide before the one that answered it opens", async () => {
  // The provider's own guide has none of its channels, so the added guides are asked in turn.
  answer = async (...ask) =>
    ask[1] === "a"
      ? { kind: "ok", value: { guideId: null, rows: [], more: false } }
      : day(48)(...ask);

  const added = new Map([
    ["first", origin()],
    ["second", origin()],
  ]);

  save("first");
  save("second");
  await act(async () => {
    guide.configure(added, new Map());
    await guide.attach("second");
  });
  await scroll(0);
  expect(blank(rows(0))).toEqual([]);
  await scroll(40);
  await act(async () => guide.attach("first"));
  await look(0);
  expect(blank(rows(0))).toEqual(rows(0));
  await act(async () => Promise.all(["first", "second"].map(guide.forget)));
});

it("shows no row kept out of view once only some of its programmes still open", async () => {
  await scroll(0);
  await scroll(60, 0);
  // Opened last, so it is the one programme that outlasts the others.
  const [first] = (await guide.schedule("a:0", localDay(NOON))).programmes;
  await guide.programme(first!.detail);
  await mint(8191);
  await look(0);
  expect(guide.programmeStatus("a:0", first!.start, first!.detail)).not.toBeNull();
  expect(blank(rows(0, 1))).toEqual(rows(0, 1));
});

it("reads nothing in the background, and a row in view once on return", async () => {
  await scroll(0);
  await scroll(12);
  asked = [];
  await act(async () => guide.background());
  await settle();
  expect(asked).toEqual([]);
  expect(blank(rows(12))).toEqual([]);
  await act(async () => guide.foreground());
  await settle();
  expect(asked).toEqual(rows(12));
});

it("shows nothing read under a login its channels were taken away with", async () => {
  await scroll(0);
  word = "New";
  await act(async () => guide.clearPart("a"));
  expect(row("a:0")).toBeNull();
  gate = Promise.withResolvers<void>();
  await act(signIn);
  await act(async () => guide.setPart(part()));
  await settle();
  expect(blank(rows(0))).toEqual(rows(0));
  await release();
  expect(row("a:0")?.innerHTML).toContain("New guide-0");
});

/** Shows the channels of `country`, "" for all: none is in another, which empties the list. */
const choose = (country: string) => screen.render(h(GuideGrid, { country }));

it.each([
  ["is read", false],
  ["can't be read", true],
])(
  "shows nothing of an old login once its rows are back from an empty country, though the day %s",
  async (_outcome, fails) => {
    await scroll(0);
    // The list says nothing of what is in view as it empties, nor as the same rows return.
    await choose("Nowhere");
    expect(row("a:0")).toBeNull();
    word = "New";
    await act(async () => guide.clearPart("a"));
    await act(signIn);
    await act(async () => guide.setPart(part()));

    if (fails) answer = async () => ({ kind: "failed", error: "disk" });
    asked = [];
    gate = Promise.withResolvers<void>();
    await choose("");
    await settle();
    expect(blank(rows(0))).toEqual(rows(0));
    await release();
    expect(asked).toEqual(rows(0));
    expect(screen.container.innerHTML).not.toContain("On guide-");
    expect(row("a:0")?.innerHTML).toContain(fails ? "Couldn't update schedule" : "New guide-0");
  },
);

it("shows rows back from an empty country at once, up to 1536 programmes", async () => {
  await scroll(0);
  await choose("Nowhere");
  asked = [];
  await choose("");
  await settle();
  expect(blank(rows(0))).toEqual([]);
  expect(asked).toEqual([]);

  // Six rows of 256 are kept, as out of view, and the other two read again, two pages each.
  answer = day(256);
  await scroll(20);
  await choose("Nowhere");
  asked = [];
  gate = Promise.withResolvers<void>();
  await choose("");
  await settle();
  expect(blank(rows(20))).toHaveLength(2);
  await release();
  expect(asked).toHaveLength(4);
  expect(blank(rows(20))).toEqual([]);
});

it("reads a failed row again that left the view and came back before a render", async () => {
  answer = async (...ask) =>
    ask[3][0] === "guide-1" ? { kind: "failed", error: "disk" } : day(48)(...ask);
  await scroll(0);
  expect(blank(rows(0))).toEqual(["a:1"]);
  answer = day(48);
  asked = [];
  await act(async () => {
    ui.viewRows(12, 20);
    ui.viewRows(0, 8);
  });
  await settle();
  expect(asked).toEqual(["a:1"]);
  expect(blank(rows(0))).toEqual([]);
});

it("shows no row back from an empty country once its guide has run out meanwhile", async () => {
  await scroll(0);
  await choose("Nowhere");
  vi.setSystemTime(NOON + 25 * 3600_000);
  await choose("");
  await settle();
  expect(blank(rows(0))).toEqual(rows(0));
  expect(screen.container.innerHTML).not.toContain("Couldn't update schedule");
});

it("draws only the row whose day lands", async () => {
  const last = Promise.withResolvers<void>();
  answer = async (...ask) => {
    if (ask[3][0] === "guide-3") await last.promise;

    return day(48)(...ask);
  };

  await scroll(0);
  expect(blank(rows(0))).toEqual(["a:3"]);
  ui.drawn = [];
  last.resolve();
  await settle();
  expect(blank(rows(0))).toEqual([]);
  expect(ui.drawn).toContain("Schedule for Channel 3");
  expect(ui.drawn.filter((label) => !label.includes("Channel 3"))).toEqual([]);
});

it("shows no row kept out of view once its guide has run out", async () => {
  await scroll(0);
  await scroll(40);
  vi.setSystemTime(NOON + 25 * 3600_000);
  await look(0);
  expect(blank(rows(0))).toEqual(rows(0));
  await release();
  // No guide is left to ask.
  expect(asked).toEqual([]);
  expect(blank(rows(0))).toEqual(rows(0));
});

it("shows no row of another day, and reads a day again once back on it", async () => {
  // Days no other test reads: none of their programmes was withdrawn, so only the day tells them apart.
  await screen.click("Next day");
  await screen.click("Next day");
  await scroll(0);
  await scroll(12);

  for (const label of ["Next day", "Previous day"]) {
    asked = [];
    gate = Promise.withResolvers<void>();
    await screen.click(label);
    await settle();
    expect(blank(rows(12))).toEqual(rows(12));
    expect(row("a:12")?.textContent).toContain("Loading guide…");
    await release();
    expect(asked).toEqual(rows(12));
    expect(blank(rows(12))).toEqual([]);
    expect(await scroll(0)).toEqual({ blank: rows(0), asked: rows(0) });
    expect(await scroll(12)).toEqual(NOTHING);
  }
});
