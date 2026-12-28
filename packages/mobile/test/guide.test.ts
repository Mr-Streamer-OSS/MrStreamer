import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createGuide,
  localDay,
  type GuideChannel,
  type GuideOrigin,
  type GuidePlatform,
} from "../guide/guide.ts";
import type { Generation, Match, Query, Result } from "../guide/native.ts";

// The guide owner both mobile apps build over their own native module. Each app's own suite proves
// what it does on that phone; these hold where the two phones differ to what each asked for.

const NOW = new Date(2026, 9, 29, 12).getTime();

const programme = { start: NOW - 1, stop: NOW + 3600_000, title: "On now", description: "" };

const answer: Result<Query> = {
  kind: "ok",
  value: { guideId: "bbc1", rows: [programme], more: false },
};

const generation = { id: "saved", fetchedAt: NOW, until: NOW + 86400_000 };

function phone(rules: Partial<GuidePlatform> = {}) {
  const calls: string[] = [];

  const control = {
    query: async () => answer,
    forget: async () => true,
    liveGuideRequest: vi.fn(async () => ({ kind: "none" as const })),
  };

  const source: GuideOrigin = {
    revision: 1,
    login: [],
    provider: { liveGuideRequest: control.liveGuideRequest },
  };

  const native: ReturnType<GuidePlatform["port"]> = {
    restore: async (ids) =>
      ids.map((subscriptionId) => ({ subscriptionId, activation: { lease: "l", generation } })),
    async attach(id) {
      calls.push(`attach:${id}`);

      return { lease: "l", generation };
    },
    revoke: (id) => void calls.push(`revoke:${id}`),
    forget(id) {
      calls.push(`forget:${id}`);

      return control.forget();
    },
    begin: () => true,
    cancel: async () => {},
    prepare: async () => ({ kind: "failed", error: "network" }),
    publish: async () => ({ kind: "failed", error: "network" }),
    query: () => control.query(),
    current: async () => ({ kind: "ok", value: { ids: [] } }),
    search: async () => ({ kind: "ok", value: { rows: [] } }),
  };

  const owner = createGuide({
    port: () => native,
    now: Date.now,
    sourceOf: () => source,
    readsInBackground: false,
    readsKeepMinute: false,
    erasesForgotten: false,
    ignoresRepeatedForeground: false,
    ...rules,
  });

  owner.setPart({
    subscriptionId: "a",
    guideIds: new Map([["1", ["bbc1"]]]),
    byId: new Map([["1", { id: "1", key: "a:1", title: "BBC One" }]]),
  });

  return { owner, native, control, calls };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each([
  [true, "On now"],
  [false, undefined],
])("reads in the background only where a phone does (%s)", async (readsInBackground, title) => {
  const { owner, control } = phone({ readsInBackground });
  await owner.attach("a");

  // One begun in the background, then one the background overtakes.
  owner.background();
  expect((await owner.programmeAt("a:1", NOW - 1))?.title).toBe(title);
  owner.foreground();
  const answered = Promise.withResolvers<Result<Query>>();
  control.query = () => answered.promise;
  const reading = owner.programmeAt("a:1", NOW - 1);
  owner.background();
  answered.resolve(answer);
  expect((await reading)?.title).toBe(title);
});

it("counts a read that fails in the background as stale on either phone", async () => {
  for (const readsInBackground of [true, false]) {
    const { owner, control } = phone({ readsInBackground });
    await owner.attach("a");
    const answered = Promise.withResolvers<Result<Query>>();
    control.query = () => answered.promise;
    const reading = owner.programmeAt("a:1", NOW - 1);
    owner.background();
    answered.resolve({ kind: "failed", error: "disk" });
    await expect(reading).resolves.toBeUndefined();
  }
});

it("fails a read a repeated foreground notice meets only where a phone ignores the notice", async () => {
  for (const ignoresRepeatedForeground of [true, false]) {
    const { owner, control } = phone({ ignoresRepeatedForeground });
    await owner.attach("a");
    const answered = Promise.withResolvers<Result<Query>>();
    control.query = () => answered.promise;
    const reading = owner.programmeAt("a:1", NOW - 1);
    owner.foreground();
    answered.resolve({ kind: "failed", error: "disk" });

    if (ignoresRepeatedForeground) await expect(reading).rejects.toMatchObject({ problem: "disk" });
    else await expect(reading).resolves.toBeUndefined();
  }
});

it("evicts a renewed day's tokens last, its page's cursor too, and no other day's for it", async () => {
  const { owner, native } = phone();
  await owner.attach("a");
  const ids = ["1", "2", "3"];
  owner.setPart({
    subscriptionId: "a",
    guideIds: new Map(ids.map((id) => [id, [`bbc${id}`]])),
    byId: new Map(ids.map((id) => [id, { id, key: `a:${id}`, title: `BBC ${id}` }])),
  });
  const today = localDay(NOW);
  const tomorrow = localDay(NOW, 1);
  let count = 2;
  native.query = async (_lease, _generation, _job, [guideId = null], _at, _mode, from) => ({
    kind: "ok",
    value: {
      guideId,
      rows: Array.from({ length: count }, (_, i) => ({
        ...programme,
        start: from + i,
        stop: from + i + 1,
      })),
      more: true,
    },
  });

  // Three days of three tokens: two programmes and the next page's cursor.
  const page = await owner.schedule("a:1", today);
  await owner.schedule("a:1", tomorrow);
  const other = await owner.schedule("a:2", today);

  const withdrawn = () => [
    owner.withdrawn("a:1", today.from),
    owner.withdrawn("a:1", tomorrow.from),
    owner.withdrawn("a:2", today.from),
  ];

  const before = withdrawn();
  owner.renew(["a:1"], today.from);
  expect(withdrawn()).toEqual(before);
  // Room for all but six of the nine, once this day of 8189 is read.
  count = 8188;
  await owner.schedule("a:3", today);
  const after = withdrawn();
  expect(after[0]).toBe(before[0]);
  expect(after[1]).not.toBe(before[1]);
  expect(after[2]).not.toBe(before[2]);
  count = 2;
  expect(await owner.programme(page.programmes[0]!.detail)).not.toBeNull();
  expect(await owner.programme(other.programmes[0]!.detail)).toBeNull();
  expect((await owner.schedule("a:1", today, page.cursor!)).programmes).toHaveLength(2);
});

it("refuses a schedule longer than 26 hours, even one whole local day", async () => {
  // Kwajalein crossed the date line on 30 September 1969, a local day of 47 hours.
  vi.stubEnv("TZ", "Pacific/Kwajalein");
  const { owner } = phone();
  await owner.attach("a");
  const long = localDay(new Date(1969, 8, 30).getTime());
  expect(long.until - long.from).toBe(47 * 3600_000);
  await expect(owner.schedule("a:1", long)).rejects.toMatchObject({ problem: "time" });
  const next = localDay(long.until);
  expect((await owner.schedule("a:1", next)).programmes).toHaveLength(1);
});

it.each([
  [true, 1],
  [false, 0],
])("keeps the minute for what reads stand on where a phone does (%s)", async (keeps, asked) => {
  for (const follow of ["listingRevision", "awake"] as const) {
    const { owner, control } = phone({ readsKeepMinute: keeps });
    await owner.attach("a");
    const stop = owner[follow].subscribe(() => {});
    // Six hours on, the saved guide is stale.
    vi.setSystemTime(Date.now() + 6 * 3600_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(control.liveGuideRequest).toHaveBeenCalledTimes(asked);
    stop();
    stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(NOW);
  }
});

it("stops the minute once the last follower of a guide's status leaves, however often it does", async () => {
  const { owner } = phone();
  await owner.attach("a");
  const first = owner.subscribe(() => {});
  const last = owner.subscribe(() => {});
  first();
  first();
  expect(vi.getTimerCount()).toBe(1);
  last();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  [true, ["revoke:a", "forget:a", "forget:a", "attach:a"]],
  [false, ["revoke:a", "forget:a", "attach:a"]],
])(
  "erases a guide the disk kept before it opens again where a phone does (%s)",
  async (...test) => {
    const [erasesForgotten, expected] = test;
    const { owner, control, calls } = phone({ erasesForgotten });
    control.forget = async () => false;
    await expect(owner.forget("a")).resolves.toBe(false);
    control.forget = async () => true;
    await owner.attach("a");
    expect(calls).toEqual(expected);
  },
);

it("says why a saved guide couldn't be read, opened empty or not at all", async () => {
  const { owner, native } = phone();
  native.restore = async () => [
    { subscriptionId: "a", activation: { lease: "l", generation: null, error: "disk" } },
    { subscriptionId: "b", error: "unavailable" },
  ];
  await owner.restore(["a", "b"]);
  const unread = { availability: "unknown", activity: "idle", fetchedAt: null };
  expect(owner.status("a")).toMatchObject({ ...unread, error: "disk" });
  expect(owner.status("b")).toMatchObject({ ...unread, error: "unavailable" });
});

/** A subscription of `size` channels, `1` up, all read by `guideId`; `read` counts the lookups. */
function lineup(subscriptionId: string, size: number, guideId: string) {
  const read = vi.fn();

  const channels = Array.from({ length: size }, (_, n) => {
    const id = String(n + 1);

    return { id, key: `${subscriptionId}:${id}`, title: `Channel ${id}` };
  });

  class Channels extends Map<string, (typeof channels)[number]> {
    override get(id: string) {
      read(id);

      return super.get(id);
    }
  }

  return {
    read,
    keys: channels.map(({ key }) => key),
    part: {
      subscriptionId,
      guideIds: new Map(channels.map(({ id }) => [id, [guideId]])),
      byId: new Channels(channels.map((channel) => [channel.id, channel])),
    },
  };
}

it.each(["never opened", "ended"])(
  "searches programmes without a pass over the channels where the only guide %s",
  async (state) => {
    const { owner, native } = phone();
    const search = vi.spyOn(native, "search");
    const { keys, part, read } = lineup("a", 25_000, "bbc1");
    owner.setPart(part);

    if (state === "ended") {
      await owner.attach("a");
      vi.setSystemTime(generation.until);
    }

    expect(await owner.search("on now", keys)).toEqual({ found: [], unsearched: false });
    expect(read.mock.calls.length).toBe(0);
    expect(search).not.toHaveBeenCalled();
  },
);

it("stops a programme search given up during the first guide's answer at that channel", async () => {
  const { owner, native } = phone();
  const search = vi.spyOn(native, "search");
  const { keys, part, read } = lineup("a", 25_000, "bbc1");
  owner.setPart(part);
  await owner.attach("a");
  const giveUp = new AbortController();

  native.current = async () => {
    giveUp.abort();

    return { kind: "ok", value: { ids: ["bbc1"] } };
  };

  expect(await owner.search("on now", keys, { signal: giveUp.signal })).toEqual({
    found: [],
    unsearched: false,
  });
  // The one channel whose guide was being asked.
  expect(read.mock.calls.length).toBe(1);
  expect(search).not.toHaveBeenCalled();
});

it.each([
  ["every guide", [], ["b:1", "a:1"], false],
  ["the guides left when one fails", ["a"], ["b:1"], true],
  ["nothing when all fail, as unsearched", ["a", "b"], [], true],
])("finds programmes in %s", async (...test) => {
  const [, failing, keys, unsearched] = test;
  const { owner, native } = phone();
  const starts: Record<string, number> = { a: NOW + 60_000, b: NOW - 1 };

  native.attach = async (id) => ({ lease: id, generation });
  native.current = async (lease) =>
    failing.includes(lease)
      ? { kind: "failed", error: "disk" }
      : { kind: "ok", value: { ids: [`${lease}-guide`] } };
  native.search = async (lease, _generation, _job, ids) => ({
    kind: "ok",
    value: {
      rows: ids.map((guideId) => ({
        guideId,
        start: starts[lease]!,
        stop: NOW + 3600_000,
        title: "On now",
      })),
    },
  });

  const lineups = ["a", "b"].map((id) => lineup(id, 2, `${id}-guide`));

  for (const { part } of lineups) {
    owner.setPart(part);
    await owner.attach(part.subscriptionId);
  }

  const search = await owner.search(
    "on now",
    lineups.flatMap((each) => each.keys),
  );

  expect(search.found.map(({ key }) => key)).toEqual(keys);
  expect(search.unsearched).toBe(unsearched);
});

/**
 * A phone that reads a subscription's own guide `a`, which has News, then an added one `x`, which
 * has Sport, at ten seconds past noon, so no channel has a second guide to go to. `find` answers what a query finds, as channel
 * and title; `asked`, the guides asked what they have now since it was last called.
 */
async function searching(own: Partial<Generation> = {}, rules: Partial<GuidePlatform> = {}) {
  const sources = new Map<string, GuideOrigin>();
  const { owner, native, control } = phone({ sourceOf: (key) => sources.get(key), ...rules });
  const on = { start: NOW - 1, stop: NOW + 3600_000 };

  /** By generation and guide id. */
  const held: Record<string, Record<string, readonly Omit<Match, "guideId">[]>> = {
    a1: {
      "news.tv": [{ ...on, stop: NOW + 60_000, title: "Own news" }],
      "sport.tv": [{ ...on, stop: NOW + 8000, title: "Early news" }],
    },
    a2: { "news.tv": [{ ...on, title: "Newer news" }] },
    x1: {
      "sport.tv": [{ ...on, title: "Sport news" }],
      "mapped.tv": [{ ...on, title: "Mapped news" }],
    },
  };

  const activations = new Map([
    ["a", { lease: "a", generation: { ...generation, ...own, id: "a1" } }],
    ["x", { lease: "x", generation: { ...generation, id: "x1" } }],
  ]);

  const guideIds = new Map([
    ["1", ["news.tv"]],
    ["2", ["sport.tv"]],
  ]);

  const part = {
    subscriptionId: "a",
    guideIds,
    byId: new Map([
      ["1", { id: "1", key: "a:1", title: "News" }],
      ["2", { id: "2", key: "a:2", title: "Sport" }],
    ]),
  };

  const rowsOf = (generationId: string, at: number) =>
    Object.entries(held[generationId]!).flatMap(([guideId, rows]) =>
      rows.filter((row) => row.stop > at).map((row) => ({ ...row, guideId })),
    );

  const current = vi.fn<typeof native.current>(async (_lease, generationId, _job, at) => ({
    kind: "ok",
    value: { ids: [...new Set(rowsOf(generationId, at).map(({ guideId }) => guideId))] },
  }));

  const search = vi.fn<typeof native.search>(
    async (_lease, generationId, _job, ids, words, at) => ({
      kind: "ok",
      value: {
        rows: rowsOf(generationId, at).filter(
          ({ guideId, title }) =>
            ids.includes(guideId) && words.every((word) => title.toLowerCase().includes(word)),
        ),
      },
    }),
  );

  Object.assign(native, {
    current,
    search,
    attach: async (id: string) => activations.get(id)!,
    restore: async (ids: readonly string[]) =>
      ids.map((subscriptionId) => ({
        subscriptionId,
        activation: activations.get(subscriptionId)!,
      })),
  });

  owner.setPart(part);
  owner.configure(new Map([["x", undefined]]), new Map());
  await owner.restore(["a", "x"]);
  vi.setSystemTime(NOW + 10_000);

  const keys = ["a:1", "a:2"];

  return {
    owner,
    native,
    control,
    current,
    search,
    sources,
    activations,
    held,
    part,
    guideIds,
    keys,
    async find(text = "news", signal?: AbortSignal) {
      const { found, unsearched } = await owner.search(text, keys, signal && { signal });

      return [
        ...found.map(({ key, programme: { title } }) => `${key} ${title}`),
        ...(unsearched ? ["unsearched"] : []),
      ];
    },
    asked() {
      const leases = current.mock.calls.map(([lease]) => lease);
      current.mockClear();

      return leases;
    },
  };
}

type Searching = Awaited<ReturnType<typeof searching>>;

const WEEK = 7 * 86400_000;
const BOTH = ["a:1 Own news", "a:2 Sport news"];

it("reads the next letters of a search by the channels its first found, at their own time", async () => {
  const { owner, keys, held, search, asked } = await searching();
  held["x1"]!["sport.tv"] = [
    { start: NOW - 1, stop: NOW + 20_000, title: "Short news" },
    { start: NOW + 20_000, stop: NOW + 3600_000, title: "Next news" },
  ];

  const found = async (text: string) =>
    (await owner.search(text, [...keys])).found.map(({ key, programme: { title } }) => [
      key,
      title,
    ]);

  expect(await found("ne")).toEqual([
    ["a:1", "Own news"],
    ["a:2", "Short news"],
    ["a:2", "Next news"],
  ]);
  expect(asked()).toEqual(["a", "x"]);

  vi.setSystemTime(NOW + 20_000);
  expect(await found("new")).toEqual([
    ["a:1", "Own news"],
    ["a:2", "Next news"],
  ]);
  expect(await found("next")).toEqual([["a:2", "Next news"]]);
  expect(asked()).toEqual([]);
  expect(search.mock.calls.map(([lease, , , ids, words, at]) => [lease, ids, words, at])).toEqual(
    [
      ["ne", NOW + 10_000],
      ["new", NOW + 20_000],
      ["next", NOW + 20_000],
    ].flatMap(([word, at]) => [
      ["a", ["news.tv"], [word], at],
      ["x", ["sport.tv"], [word], at],
    ]),
  );
});

it("answers the next letter as before whatever became of the last answer", async () => {
  const { owner, native, keys, search, find, asked } = await searching();
  const answered = search.getMockImplementation()!;

  native.search = async (...args) => {
    const rows = await answered(...args);
    (args[3] as string[]).length = 0;

    return rows;
  };

  const first = await owner.search("news", keys);
  (first.found as unknown[]).length = 0;
  expect(await find()).toEqual(BOTH);
  expect(asked()).toEqual(["a", "x"]);
});

it.each<[string, (phone: Searching) => void, string[]]>([
  ["the caller's list in another order", ({ keys }) => keys.reverse(), [...BOTH].reverse()],
  ["the caller's list with one less", ({ keys }) => keys.pop(), ["a:1 Own news"]],
  [
    "new mappings",
    ({ owner }) => owner.configure(new Map([["x", undefined]]), new Map([["a:1", "mapped.tv"]])),
    ["a:1 Mapped news", "a:2 Sport news"],
  ],
  ["no added guide", ({ owner }) => owner.configure(new Map(), new Map()), ["a:1 Own news"]],
  [
    "a new catalogue",
    ({ owner, part }) => owner.setPart({ ...part, guideIds: new Map([["1", ["mapped.tv"]]]) }),
    ["a:1 Mapped news"],
  ],
  [
    "the same catalogue, filled in since",
    ({ owner, part, guideIds }) => {
      guideIds.set("1", ["mapped.tv"]);
      owner.setPart(part);
    },
    ["a:1 Mapped news", "a:2 Sport news"],
  ],
  ["a forgotten guide", ({ owner }) => owner.forget("x"), ["a:1 Own news"]],
  ["fewer guides restored", ({ owner }) => owner.restore(["a"]), ["a:1 Own news"]],
  [
    "a login changed before its guide opens again",
    ({ sources }) => sources.set("a", { revision: 2, login: [], provider: {} }),
    ["a:2 Sport news"],
  ],
  [
    "a guide opened under a new login",
    async ({ owner, sources, activations }) => {
      sources.set("a", { revision: 2, login: [], provider: {} });
      activations.set("a", { lease: "a", generation: { ...generation, id: "a2" } });
      await owner.attach("a");
    },
    ["a:1 Newer news", "a:2 Sport news"],
  ],
  [
    "a return from the background",
    ({ owner }) => {
      owner.background();
      owner.foreground();
    },
    BOTH,
  ],
])("asks every guide again after %s", async (_, change, expected) => {
  const phone = await searching();
  expect(await phone.find()).toEqual(BOTH);
  expect(phone.asked()).toEqual(["a", "x"]);
  expect(await phone.find()).toEqual(BOTH);
  expect(phone.asked()).toEqual([]);

  await change(phone);
  expect(await phone.find()).toEqual(expected);
  expect(phone.asked()).not.toEqual([]);
  expect(await phone.find()).toEqual(expected);
});

it("asks every guide again after one downloads", async () => {
  const { owner, native, control, sources, find, asked } = await searching();
  const url = "https://provider.example/xmltv.php";
  const liveGuideRequest = async () => ({ kind: "request" as const, url, headers: {} });
  sources.set("a", { revision: 1, login: [], provider: { ...control, liveGuideRequest } });
  await owner.attach("a");
  expect(await find()).toEqual(BOTH);
  expect(await find()).toEqual(BOTH);
  expect(asked()).toEqual(["a", "x"]);

  native.prepare = async () => ({ kind: "ok", value: { kind: "candidate", id: "new" } });
  native.publish = async () => ({ kind: "ok", value: { ...generation, id: "a2" } });
  await owner.refresh("a");
  expect(await find()).toEqual(["a:1 Newer news", "a:2 Sport news"]);
  expect(asked()).toEqual(["a", "x"]);
});

const WITHOUT_OWN = ["a:2 Sport news"];

it.each<[string, Partial<Generation>, string[], number, number, string[]]>([
  // Own news ends with the minute.
  ["the next minute", {}, BOTH, 59_999, 60_000, WITHOUT_OWN],
  // Early news hadn't ended yet.
  ["a clock set back", {}, BOTH, 10_000, 5000, ["a:1 Own news", "a:2 Early news"]],
  ["a guide's end", { until: NOW + 40_000 }, BOTH, 39_999, 40_000, WITHOUT_OWN],
  ["a week since", { fetchedAt: NOW + 40_000 - WEEK }, BOTH, 40_000, 40_001, WITHOUT_OWN],
  [
    "the clock a guide is ahead of",
    { fetchedAt: NOW + 640_000 },
    WITHOUT_OWN,
    39_999,
    40_000,
    BOTH,
  ],
])("asks every guide again at %s, and not before", async (...test) => {
  const [, own, before, still, then, after] = test;
  const { find, asked } = await searching(own);
  expect(await find()).toEqual(before);
  asked();
  vi.setSystemTime(NOW + still);
  expect(await find()).toEqual(before);
  expect(asked()).toEqual([]);

  vi.setSystemTime(NOW + then);
  expect(await find()).toEqual(after);
  expect(asked()).not.toEqual([]);
});

it.each<[string, () => ReturnType<ReturnType<GuidePlatform["port"]>["current"]>]>([
  ["fails", async () => ({ kind: "failed", error: "disk" })],
  ["is cancelled", async () => ({ kind: "cancelled" })],
  ["rejects", async () => Promise.reject(new Error("private native path"))],
])("asks every guide again for the next letter where one %s", async (_, refuse) => {
  const { current, find, asked } = await searching();
  const answered = current.getMockImplementation()!;
  current.mockImplementation((...args) => (args[0] === "x" ? refuse() : answered(...args)));

  for (const text of ["new", "news"]) {
    expect(await find(text)).toEqual(["a:1 Own news", "unsearched"]);
    expect(asked()).toEqual(["a", "x"]);
  }

  current.mockImplementation(answered);
  expect(await find()).toEqual(BOTH);
  expect(asked()).toEqual(["a", "x"]);
  expect(await find()).toEqual(BOTH);
  expect(asked()).toEqual([]);
});

it("says a guide wasn't searched for the letter it fails, by channels found before", async () => {
  const { search, find, asked } = await searching();
  expect(await find("new")).toEqual(BOTH);
  const answered = search.getMockImplementation()!;
  search.mockImplementation(async (...args) =>
    args[0] === "x" ? { kind: "failed", error: "disk" } : answered(...args),
  );
  expect(await find()).toEqual(["a:1 Own news", "unsearched"]);
  search.mockImplementation(answered);
  expect(await find()).toEqual(BOTH);
  expect(asked()).toEqual(["a", "x"]);
});

it.each([
  ["asks every guide again after a search given up while they were asked", "current", ["a", "x"]],
  ["asks no guide again after a search given up once all had answered", "search", []],
] as const)("%s", async (_, step, again) => {
  const { native, current, search, find, asked } = await searching();
  const giveUp = new AbortController();

  // Once the added guide, the last asked, is.
  const leave = (lease: string) => {
    if (lease === "x") giveUp.abort();
  };

  if (step === "current")
    native.current = (...args) => {
      leave(args[0]);

      return current(...args);
    };
  else
    native.search = (...args) => {
      leave(args[0]);

      return search(...args);
    };

  expect(await find("new", giveUp.signal)).toEqual([]);
  Object.assign(native, { current, search });
  asked();
  expect(await find()).toEqual(BOTH);
  expect(asked()).toEqual(again);
});

it("keeps nothing of a search whose guide was signed out as others answered, though it is back", async () => {
  const { current, sources, find, asked } = await searching();
  const answered = current.getMockImplementation()!;

  current.mockImplementation(async (...args) => {
    if (args[0] === "x") sources.set("a", { revision: 2, login: [], provider: {} });

    return answered(...args);
  });
  expect(await find()).toEqual([]);
  sources.delete("a");
  current.mockImplementation(answered);
  asked();
  expect(await find()).toEqual(BOTH);
  expect(asked()).toEqual(["a", "x"]);
});

it("keeps nothing of a search the background overtook, even where a phone reads there", async () => {
  const { owner, native, current, find, asked } = await searching({}, { readsInBackground: true });

  native.current = (...args) => {
    if (args[0] === "x") {
      native.current = current;
      owner.background();
    }

    return current(...args);
  };

  // The first the background overtakes, the others begin in it.
  for (let search = 0; search < 3; search++) {
    expect(await find()).toEqual([]);
    expect(asked()).toEqual(["a", "x"]);
  }
});

const alone = (phone: Searching) => {
  phone.owner.configure(new Map(), new Map());
  phone.guideIds.set("2", ["mapped.tv"]);
  phone.held["a1"]!["mapped.tv"] = phone.held["x1"]!["mapped.tv"]!;
};

it.each<[string, (phone: Searching) => void, string[], string[]]>([
  ["two guides with different channels", () => {}, BOTH, ["a", "x"]],
  ["one guide", alone, ["a:1 Own news", "a:2 Mapped news"], ["a"]],
  [
    "a second guide id the guide has nothing on for",
    ({ guideIds }) => guideIds.set("1", ["News.tv", "news.tv"]),
    BOTH,
    ["a", "x"],
  ],
])("asks no guide again for the next letters with %s", async (...test) => {
  const [, prepare, expected, guides] = test;
  const phone = await searching();
  prepare(phone);

  for (const [text, at] of [
    ["n", 10_000],
    ["ne", 10_001],
    ["new", 59_999],
  ] as const) {
    vi.setSystemTime(NOW + at);
    expect(await phone.find(text)).toEqual(expected);
  }

  expect(phone.asked()).toEqual(guides);
});

it.each<[string, (phone: Searching) => void]>([
  [
    "the next guide",
    ({ held }) => {
      held["x1"]!["news.tv"] = held["x1"]!["mapped.tv"]!;
    },
  ],
  [
    "its next id in the same guide",
    ({ held, guideIds }) => {
      guideIds.set("1", ["news.tv", "NEWS.tv"]);
      held["a1"]!["NEWS.tv"] = held["x1"]!["mapped.tv"]!;
    },
  ],
  [
    "its own id, after the one it is mapped to",
    ({ owner, guideIds }) => {
      owner.configure(new Map([["x", undefined]]), new Map([["a:1", "news.tv"]]));
      guideIds.set("1", ["mapped.tv"]);
    },
  ],
])("reads a channel by %s as its last programme ends amid a minute", async (_, prepare) => {
  const phone = await searching();
  phone.held["a1"]!["news.tv"] = [{ start: NOW - 1, stop: NOW + 15_000, title: "Own news" }];
  prepare(phone);
  vi.setSystemTime(NOW + 14_999);
  expect(await phone.find()).toEqual(BOTH);
  vi.setSystemTime(NOW + 15_000);
  expect(await phone.find()).toEqual(["a:1 Mapped news", "a:2 Sport news"]);
});

it.each(["current", "search"] as const)(
  "finds nothing where the same catalogue is filled in during a native %s, then asks again",
  async (step) => {
    const { owner, native, current, search, part, guideIds, find, asked } = await searching();

    const fill = (lease: string) => {
      if (lease !== "x") return;
      guideIds.set("1", ["mapped.tv"]);
      owner.setPart(part);
    };

    if (step === "current")
      native.current = (...args) => {
        fill(args[0]);

        return current(...args);
      };
    else
      native.search = (...args) => {
        fill(args[0]);

        return search(...args);
      };

    expect(await find()).toEqual([]);
    Object.assign(native, { current, search });
    asked();
    expect(await find()).toEqual(["a:1 Mapped news", "a:2 Sport news"]);
    expect(asked()).not.toEqual([]);
  },
);

it("keeps a later search's channels when one begun before it answers last", async () => {
  const { owner, native, current, find, asked } = await searching();
  const held = Promise.withResolvers<void>();

  native.current = async (...args) => {
    await held.promise;

    return current(...args);
  };

  const earlier = owner.search("news", ["a:1"]);
  native.current = current;
  expect(await find()).toEqual(BOTH);
  held.resolve();
  expect((await earlier).found.map(({ key }) => key)).toEqual(["a:1"]);
  asked();
  expect(await find()).toEqual(BOTH);
  expect(asked()).toEqual([]);
});

/** Subscription `id`'s catalogue of `titles`, the first channel under a variant's id too. */
function catalogue(id: string, titles: readonly string[]) {
  const rows = titles.map((title, n) => ({ id: `${n}`, key: `${id}:${n}`, title }));
  const byId = new Map<string, GuideChannel>(rows.map((row) => [row.id, row]));

  if (rows[0]) byId.set("variant", rows[0]);

  return { rows, byId, part: { subscriptionId: id, guideIds: new Map<string, string[]>(), byId } };
}

it("answers each subscription's channels with the same list until its catalogue is set", async () => {
  const { owner } = phone();
  const [a, b] = [catalogue("a", ["One", "Two"]), catalogue("b", ["Three"])];
  owner.setPart(a.part);
  owner.setPart(b.part);
  const first = owner.channels();
  expect([...first]).toEqual([
    ["a", a.rows],
    ["b", b.rows],
  ]);

  // Nothing of a guide's own, nor the app leaving and returning, reads a catalogue again.
  await owner.attach("a");
  owner.configure(new Map(), new Map([["a:0", "mapped.tv"]]));
  owner.background();
  owner.foreground();
  const again = owner.channels();
  expect(again.get("a")).toBe(first.get("a"));
  expect(again.get("b")).toBe(first.get("b"));
  expect([...again]).toEqual([...first]);

  const replaced = catalogue("a", ["One", "Two", "Four"]);
  owner.setPart(replaced.part);
  const after = owner.channels();
  expect(after.get("a")).toEqual(replaced.rows);
  expect(after.get("b")).toBe(first.get("b"));
  expect(first.get("a")).toEqual(a.rows);
});

it("lists a catalogue filled in and set again, already as screens hear of it", () => {
  const { owner } = phone();
  const { part, byId, rows } = catalogue("a", ["One"]);
  owner.setPart(part);
  expect(owner.channels().get("a")).toEqual(rows);
  const added = { id: "9", key: "a:9", title: "Nine" };
  byId.set("9", added);
  const heard: unknown[] = [];

  const stop = owner.listingRevision.subscribe(() => heard.push(owner.channels().get("a")));

  owner.setPart(part);
  stop();
  expect(heard).toEqual([[...rows, added]]);
  expect(owner.channels().get("a")).toEqual([...rows, added]);
});

it.each(["clearPart", "forget"] as const)(
  "lists no channels after %s, and what the same catalogue has once set again",
  async (withdraw) => {
    const { owner } = phone();
    const { part, byId, rows } = catalogue("a", ["One", "Two"]);
    const other = catalogue("b", ["Three"]);
    owner.setPart(part);
    owner.setPart(other.part);
    const before = owner.channels();
    await owner[withdraw]("a");
    expect([...owner.channels()]).toEqual([["b", other.rows]]);
    expect(owner.channels().get("b")).toBe(before.get("b"));

    byId.delete("1");
    owner.setPart(part);
    expect(owner.channels().get("a")).toEqual(rows.slice(0, 1));
  },
);
