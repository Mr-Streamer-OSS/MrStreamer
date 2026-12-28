import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createGuide, localDay, type GuideOrigin, type GuidePlatform } from "../guide/guide.ts";
import type { Query, Result } from "../guide/native.ts";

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
