import { describe, expect, it, vi } from "vitest";
import { xtreamProvider } from "@mrstreamer/core/xtream";
import { finish } from "@mrstreamer/core/steps";
import { normalize } from "@mrstreamer/core/text";
import { createGuide, type GuideOrigin } from "../src/guide.ts";
import { ingest, type Query, type Result } from "@mrstreamer/mobile/guide/native";
import type { GuideNative } from "../src/guide-native.ts";
import { partSteps } from "../src/library.ts";
import { NO_SECRETS } from "@mrstreamer/mobile/accounts/login-in-text";
import type { Source } from "../src/sources.ts";
import { guideFixture } from "./native-guide.ts";

const at = Date.now();

const part = (subscriptionId = "a") =>
  finish(
    partSteps({
      subscriptionId,
      catalogue: {
        categories: [],
        channels: [
          {
            id: "1",
            name: "News HD",
            number: null,
            logoUrl: null,
            categoryIds: [],
            guideId: "trusted.tv",
            catchupDays: null,
          },
          {
            id: "2",
            name: "News FHD",
            number: null,
            logoUrl: null,
            categoryIds: [],
            guideId: "trusted TV",
            catchupDays: null,
          },
          {
            id: "3",
            name: "Hidden",
            number: null,
            logoUrl: null,
            categoryIds: [],
            guideId: "adult",
            adult: true,
            catchupDays: null,
          },
        ],
      },
    }),
  );

const source: Source = {
  revision: 1,
  login: ["fixture", "canary"],
  secrets: NO_SECRETS,
  provider: xtreamProvider(
    { server: "https://fixture.test", username: "fixture", password: "canary" },
    { userAgent: "fixture" },
  ),
};

const programme = { start: at - 60000, stop: at + 60000, title: "News", description: "Details" };
const empty = { programmes: [], cursor: null };

function setup() {
  const { native, control } = guideFixture();
  const sources = new Map<string, Source>();

  const owner = createGuide(
    () => native,
    () => at,
    (id) => sources.get(id),
  );

  control.activations.set("a", {
    lease: "offline",
    generation: { id: "db", fetchedAt: at, until: at + 86400_000 },
  });

  return { owner, native, control, sources };
}

function deferred<T>() {
  let resolve!: (value: T) => void;

  const promise = new Promise<T>((r) => {
    resolve = r;
  });

  return { promise, resolve };
}

describe("guide public owner", () => {
  it("retains only canonical trusted IDs after adult filtering, including variant aliases", () => {
    const value = part();
    expect(value.channels).toHaveLength(1);
    const first = value.channels[0]!;
    expect(value.byId.get("2")).toBe(first);
    expect(value.guideIds.get(first.id)).toEqual(["trusted.tv", "trusted TV"]);
    expect([...value.guideIds.values()].flat()).not.toContain("adult");
  });
  it("restores an authorized cache without a secret and never makes a network request", async () => {
    const { owner, control } = setup();
    await owner.restore(["a"]);
    owner.setPart(part());
    control.query = async () => ({
      kind: "ok",
      value: { guideId: "trusted.tv", rows: [programme], more: false },
    });
    expect((await owner.listings(["a:2"])).get("a:2")?.now).toEqual(programme);
    await owner.refresh("a");
    expect(control.calls.filter((call) => call.startsWith("begin:"))).toHaveLength(1);
    expect(owner.status("a").availability).toBe("available");
    expect((await owner.listings(["b:2"])).get("b:2")).toEqual({ now: null, next: null });
  });
  it("discards a read that fails after the first foreground notice as stale", async () => {
    const { owner, control } = setup();
    await owner.restore(["a"]);
    owner.setPart(part());
    const answered = Promise.withResolvers<Result<Query>>();
    control.query = () => answered.promise;
    const reading = owner.programmeAt("a:1", programme.start);
    owner.foreground();
    answered.resolve({ kind: "failed", error: "disk" });
    await expect(reading).resolves.toBeUndefined();
  });
  it("reads channels of a source whose id has a colon", async () => {
    const { owner, control } = setup();
    control.activations.set("xtream:abc", {
      lease: "colon",
      generation: { id: "db-c", fetchedAt: at, until: at + 86400_000 },
    });
    await owner.restore(["xtream:abc"]);
    owner.setPart(part("xtream:abc"));
    control.query = async () => ({
      kind: "ok",
      value: { guideId: "trusted.tv", rows: [programme], more: false },
    });
    expect((await owner.listings(["xtream:abc:2"])).get("xtream:abc:2")?.now).toEqual(programme);
    expect(owner.guideIdsOf("xtream:abc:1")).toEqual(["trusted.tv", "trusted TV"]);
    expect(owner.guideIdsOf("xtream:other:1")).toEqual([]);
  });
  it.each([[["xtream", "xtream:abc"]], [["xtream:abc", "xtream"]]])(
    "tells sources apart whose ids begin alike, read in the order %j",
    async (order) => {
      const { owner } = setup();

      for (const subscriptionId of order) {
        const read = part(subscriptionId);
        owner.setPart({
          ...read,
          // The shorter's own "abc:1" reads as the longer's channel 1, which wins.
          byId: new Map([...read.byId, ["abc:1", read.channels[0]!]]),
          guideIds: new Map([["1", [`${subscriptionId}.tv`]]]),
        });
      }

      for (const subscriptionId of order)
        expect(owner.guideIdsOf(`${subscriptionId}:1`)).toEqual([`${subscriptionId}.tv`]);
      expect(owner.guideIdsOf("xtream:abc:9")).toEqual([]);
    },
  );
  it("drops late queries after catalogue changes and after removal, with immediate revocation", async () => {
    const { owner, control } = setup();
    await owner.restore(["a"]);
    owner.setPart(part());
    const held = deferred<Awaited<ReturnType<GuideNative["query"]>>>();
    control.query = () => held.promise;
    const read = owner.listings(["a:2"]);
    owner.setPart(part());
    held.resolve({ kind: "ok", value: { guideId: "trusted.tv", rows: [programme], more: false } });
    expect((await read).get("a:2")?.now).toBeNull();
    const erase = deferred<boolean>();
    control.forget = () => erase.promise;
    const removing = owner.forget("a");
    expect(control.calls).toContain("revoke:a");
    expect((await owner.listings(["a:1"])).get("a:1")?.now).toBeNull();
    erase.resolve(false);
    expect(await removing).toBe(false);
  });
  it("coalesces refresh and preserves last-good status after a typed failure", async () => {
    const { owner, control, sources } = setup();
    await owner.restore(["a"]);
    sources.set("a", source);
    await owner.attach("a");
    owner.setPart(part());
    const held = deferred<Awaited<ReturnType<GuideNative["prepare"]>>>();
    let calls = 0;
    control.prepare = () => {
      calls++;

      return held.promise;
    };

    const first = owner.refresh("a"),
      second = owner.refresh("a");

    await Promise.resolve();
    expect(calls).toBe(1);
    held.resolve({ kind: "failed", error: "gzip" });
    await Promise.all([first, second]);
    expect(owner.status("a")).toMatchObject({
      availability: "available",
      activity: "idle",
      error: "gzip",
    });
  });
  it("binds day/detail tokens to channel, generation and current catalogue", async () => {
    const { owner, control } = setup();
    await owner.restore(["a"]);
    owner.setPart(part());
    const from = new Date(at);
    from.setHours(0, 0, 0, 0);
    const until = new Date(from);
    until.setDate(until.getDate() + 1);
    const day = { from: from.getTime(), until: until.getTime() };
    control.query = async () => ({
      kind: "ok",
      value: { guideId: "trusted TV", rows: [programme], more: false },
    });
    const page = await owner.schedule("a:2", day);
    const detail = page.programmes[0]!.detail;
    expect(await owner.programme(detail)).toEqual(programme);
    owner.setPart(part());
    expect(await owner.programme(detail)).toBeNull();
    await expect(
      owner.schedule("a:1", { from: day.from, until: day.from + 27 * 3600_000 }),
    ).rejects.toMatchObject({ problem: "time" });
    expect(await owner.schedule("a:1", day, "invented")).toEqual(empty);
  });
  it("reads the local calendar day when midnight is skipped", async () => {
    const previous = process.env.TZ;
    process.env.TZ = "America/Santiago";

    try {
      const when = new Date(2026, 8, 6, 12).getTime();
      const from = new Date(2026, 8, 6);
      const until = new Date(2026, 8, 7);
      expect(from.getHours()).toBe(1);
      expect(until.getTime() - from.getTime()).toBe(23 * 3600_000);
      const { native, control } = guideFixture();
      control.activations.set("a", {
        lease: "midnight",
        generation: { id: "day", fetchedAt: when, until: until.getTime() },
      });

      const owner = createGuide(
        () => native,
        () => when,
        () => undefined,
      );

      await owner.restore(["a"]);
      owner.setPart(part());
      control.query = async () => ({
        kind: "ok",
        value: {
          guideId: "trusted.tv",
          rows: [{ ...programme, start: when - 60000, stop: when + 60000 }],
          more: false,
        },
      });
      const day = { from: from.getTime(), until: until.getTime() };
      expect((await owner.schedule("a:1", day)).programmes).toHaveLength(1);
      await expect(owner.schedule("a:1", { ...day, from: day.from + 1 })).rejects.toMatchObject({
        problem: "time",
      });
      await expect(
        owner.schedule("a:1", { ...day, until: day.until + 3600_000 }),
      ).rejects.toMatchObject({ problem: "time" });
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });
  it("cancels quietly on background and never accepts a replaced source's late generation", async () => {
    const { owner, control, sources } = setup();
    await owner.restore(["a"]);
    sources.set("a", source);
    await owner.attach("a");
    const held = deferred<Awaited<ReturnType<GuideNative["prepare"]>>>();
    control.prepare = () => held.promise;
    const loading = owner.refresh("a");
    await Promise.resolve();
    owner.background();
    sources.set("a", { ...source, revision: 2 });
    held.resolve({ kind: "ok", value: { kind: "candidate", id: "late" } });
    await loading;
    expect(owner.status("a").error).toBeNull();
    expect(control.cancelled.size).toBeGreaterThan(0);
  });
  it("reports a whole-job deadline and backs off without an automatic retry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);

    try {
      const { native, control } = guideFixture();
      const held = deferred<Awaited<ReturnType<GuideNative["prepare"]>>>();
      let prepares = 0;
      control.prepare = () => {
        prepares++;

        return held.promise;
      };

      const owner = createGuide(
        () => native,
        Date.now,
        () => source,
      );

      await owner.attach("a");
      const refreshing = owner.refresh("a");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(180000);
      expect(owner.status("a").error).toBe("time");
      held.resolve({ kind: "cancelled" });
      await refreshing;
      owner.foreground();
      expect(prepares).toBe(1);
      expect(owner.status("a")).toMatchObject({ activity: "idle", error: "time" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports missing binding as unavailable, with no fake success", async () => {
    const owner = createGuide(() => {
      throw new Error("missing");
    });

    await owner.restore(["a"]);
    expect(owner.status("a").error).toBe("unavailable");
    expect(await owner.forget("a")).toBe(false);
  });

  it("reports a per-source transient restore read failure and recovers the intact guide on retry", async () => {
    const { owner, native, control, sources } = setup();
    control.activations.set("b", {
      lease: "other",
      generation: { id: "db-b", fetchedAt: at, until: at + 86400_000 },
    });
    const baseRestore = native.restore;
    const baseAttach = native.attach;
    let unreadable = true;
    native.restore = async (ids, kept) => {
      const result = await baseRestore(ids, kept);

      if (!unreadable) return result;

      return result.map((item) =>
        item.subscriptionId === "a" ? { subscriptionId: "a", error: "unavailable" } : item,
      );
    };

    native.attach = async (id, rev) => {
      if (id === "a" && unreadable) throw new Error("unavailable");

      return baseAttach(id, rev);
    };

    await owner.restore(["a", "b"]);
    expect(owner.status("a")).toMatchObject({
      availability: "unknown",
      activity: "idle",
      error: "unavailable",
    });
    expect(owner.status("b")).toMatchObject({
      availability: "available",
      activity: "idle",
      error: null,
    });

    sources.set("a", source);
    owner.setPart(part());
    await owner.attach("a");
    expect(owner.status("a")).toMatchObject({
      availability: "unknown",
      activity: "idle",
      error: "unavailable",
    });

    unreadable = false;
    control.query = async () => ({
      kind: "ok",
      value: { guideId: "trusted.tv", rows: [programme], more: false },
    });
    await owner.attach("a");
    expect(owner.status("a")).toMatchObject({
      availability: "available",
      activity: "idle",
      error: null,
    });
    expect((await owner.listings(["a:1"])).get("a:1")?.now).toEqual(programme);
  });

  it("resets availability and activity when attach fails after a restored cache", async () => {
    const { owner, native, sources } = setup();
    await owner.restore(["a"]);
    expect(owner.status("a")).toMatchObject({ availability: "available", error: null });
    sources.set("a", source);
    vi.spyOn(native, "attach").mockRejectedValueOnce(new Error("unavailable"));
    await owner.attach("a");
    expect(owner.status("a")).toMatchObject({
      availability: "unknown",
      activity: "idle",
      error: "unavailable",
    });
  });

  it("retries failed attach on foreground and minute ticks after backoff without spinning", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);

    try {
      const { native, control } = guideFixture();
      const sources = new Map<string, Source>([["a", source]]);
      control.activations.set("a", {
        lease: "offline",
        generation: { id: "db", fetchedAt: at, until: at + 86400_000 },
      });

      const owner = createGuide(
        () => native,
        Date.now,
        (id) => sources.get(id),
      );

      let unreadable = true;
      let attaches = 0;
      const baseRestore = native.restore;
      const baseAttach = native.attach;
      native.restore = async (ids, kept) => {
        const result = await baseRestore(ids, kept);

        return result.map((item) =>
          item.subscriptionId === "a" ? { subscriptionId: "a", error: "unavailable" } : item,
        );
      };

      native.attach = async (id, rev) => {
        attaches++;

        if (id === "a" && unreadable) throw new Error("unavailable");

        return baseAttach(id, rev);
      };

      await owner.restore(["a"]);
      owner.setPart(part());
      await owner.attach("a");
      expect(attaches).toBe(1);
      expect(owner.status("a")).toMatchObject({
        availability: "unknown",
        activity: "idle",
        error: "unavailable",
      });

      const stop = owner.subscribe(() => {});

      try {
        // Minute ticks within the 15-minute backoff do not spin attach; returning tries at once.
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(attaches).toBe(1);
        owner.foreground();
        await vi.advanceTimersByTimeAsync(0);
        expect(attaches).toBe(2);
        await vi.advanceTimersByTimeAsync(14 * 60_000);
        expect(attaches).toBe(2);

        // Once readable and backoff elapses, tick() retries attach and recovers the intact guide.
        unreadable = false;
        const ongoing = { ...programme, stop: at + 3600_000 };
        control.query = async () => ({
          kind: "ok",
          value: { guideId: "trusted.tv", rows: [ongoing], more: false },
        });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(attaches).toBe(3);
        expect(owner.status("a")).toMatchObject({
          availability: "available",
          activity: "idle",
          error: null,
        });
        expect((await owner.listings(["a:1"])).get("a:1")?.now).toEqual(ongoing);
      } finally {
        stop();
      }

      // Also verify foreground() recovery when no tick subscription is active.
      unreadable = true;
      sources.set("a", { ...source, revision: 2 });
      await owner.attach("a");
      expect(attaches).toBe(4);
      expect(owner.status("a")).toMatchObject({
        availability: "unknown",
        activity: "idle",
        error: "unavailable",
      });
      unreadable = false;
      owner.foreground();
      await vi.advanceTimersByTimeAsync(0);
      expect(attaches).toBe(5);
      expect(owner.status("a")).toMatchObject({
        availability: "available",
        activity: "idle",
        error: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it("uses a minute foreground clock only while subscribed and never fast-retries a failure", async () => {
    vi.useFakeTimers();

    try {
      const { owner, control } = setup();
      await owner.restore(["a"]);
      const notify = vi.fn();
      const stop = owner.subscribe(notify);
      await vi.advanceTimersByTimeAsync(59999);
      expect(notify).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(notify).toHaveBeenCalledTimes(1);
      owner.background();
      await vi.advanceTimersByTimeAsync(120000);
      expect(notify).toHaveBeenCalledTimes(1);
      stop();
      expect(control.calls).toEqual(["restore:a"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("external guides and mappings", () => {
  const external = { revision: 1, login: [], provider: {} };
  /** The ids each native read asked for. */
  const asked: (readonly string[])[] = [];

  /** Answers each lease's guide ids: what the native reader would find in its generation. */
  function guides(native: GuideNative, control: ReturnType<typeof guideFixture>["control"]) {
    const has = new Map<string, readonly string[]>();
    asked.length = 0;
    native.query = async (lease, _generation, _job, ids) => {
      asked.push(ids);
      const owner = [...control.activations].find(([, value]) => value.lease === lease)?.[0];
      const guideId = ids.find((id) => has.get(owner ?? "")?.includes(id)) ?? null;

      return {
        kind: "ok",
        value: { guideId, rows: guideId ? [{ ...programme, title: owner! }] : [], more: false },
      };
    };

    return has;
  }

  async function twoGuides() {
    const { owner, native, control, sources } = setup();
    control.activations.set("xmltv-1", {
      lease: "external",
      generation: { id: "db-x", fetchedAt: at, until: at + 86400_000 },
    });
    const has = guides(native, control);
    await owner.restore(["a", "xmltv-1"]);
    owner.setPart(part());
    owner.configure(new Map([["xmltv-1", external]]), new Map());
    await owner.attach("xmltv-1");

    return { owner, has, control, native, sources };
  }

  const titleOf = async (owner: ReturnType<typeof createGuide>, key: string) =>
    (await owner.listings([key])).get(key)?.now?.title ?? null;

  it("reads a channel its provider's guide lacks from an external guide, the provider's first", async () => {
    const { owner, has } = await twoGuides();
    has.set("xmltv-1", ["trusted.tv"]);
    expect(await titleOf(owner, "a:1")).toBe("xmltv-1");
    has.set("a", ["trusted TV"]);
    expect(await titleOf(owner, "a:1")).toBe("a");
  });

  it("reads a mapped channel by its mapped id in any guide first, then by its own ids", async () => {
    const { owner, has } = await twoGuides();
    has.set("a", ["trusted.tv"]);
    has.set("xmltv-1", ["bbc-one"]);
    owner.configure(new Map([["xmltv-1", external]]), new Map([["a:1", "bbc-one"]]));
    expect(await titleOf(owner, "a:1")).toBe("xmltv-1");
    expect(await owner.preview("a:1", "bbc-one")).toMatchObject({ guide: "xmltv-1" });
    expect(await owner.preview("a:1", "missing")).toBeNull();
    has.set("xmltv-1", []);
    expect(await titleOf(owner, "a:1")).toBe("a");
    expect(owner.guideIdsOf("a:2")).toEqual(["trusted.tv", "trusted TV"]);
    // A mapped id that is also its own is asked for once in each guide.
    owner.configure(new Map([["xmltv-1", external]]), new Map([["a:1", "trusted.tv"]]));
    has.set("a", []);
    asked.length = 0;
    await titleOf(owner, "a:1");
    expect(asked).toEqual([["trusted.tv"], ["trusted.tv"], ["trusted TV"], ["trusted TV"]]);
  });

  it("reads the saved guide of an external guide whose link the Keychain lost", async () => {
    const { owner, native, control } = setup();
    control.activations.set("xmltv-1", {
      lease: "external",
      generation: { id: "db-x", fetchedAt: at, until: at + 86400_000 },
    });
    const has = guides(native, control);
    has.set("xmltv-1", ["trusted.tv"]);
    await owner.restore(["a", "xmltv-1"]);
    owner.setPart(part());
    owner.configure(new Map([["xmltv-1", undefined]]), new Map());
    expect(await titleOf(owner, "a:1")).toBe("xmltv-1");
    await owner.refresh("xmltv-1");
    expect(control.calls.filter((call) => call.startsWith("attach:"))).toEqual([]);
  });

  it.each(["reload", "removal"] as const)(
    "withdraws a channel's reads from external guides on %s",
    async (change) => {
      const { owner, has } = await twoGuides();
      has.set("xmltv-1", ["trusted.tv"]);
      const from = new Date(at);
      from.setHours(0, 0, 0, 0);
      const day = { from: from.getTime(), until: new Date(from).setDate(from.getDate() + 1) };
      expect((await owner.schedule("a:1", day)).programmes).toHaveLength(1);
      const read = owner.withdrawn("a:1", day.from);

      if (change === "reload") owner.setPart(part());
      else await owner.forget("a");
      expect(owner.withdrawn("a:1", day.from)).not.toBe(read);
    },
  );

  it("withdraws what was read under guides or mappings that changed", async () => {
    const { owner, has } = await twoGuides();
    has.set("xmltv-1", ["trusted.tv"]);
    const from = new Date(at);
    from.setHours(0, 0, 0, 0);
    const day = { from: from.getTime(), until: new Date(from).setDate(from.getDate() + 1) };
    const { programmes } = await owner.schedule("a:1", day);
    expect(programmes).toHaveLength(1);
    const read = owner.withdrawn("a:1", day.from);
    const notified = vi.fn();
    owner.subscribe(notified);
    owner.configure(new Map(), new Map());
    expect(notified).toHaveBeenCalled();
    expect(await owner.programme(programmes[0]!.detail)).toBeNull();
    expect(owner.withdrawn("a:1", day.from)).not.toBe(read);
    expect(await titleOf(owner, "a:1")).toBeNull();
  });

  it("still tells a withdrawn channel day after a long session's withdrawals of others", async () => {
    const { owner, has } = await twoGuides();
    has.set("xmltv-1", ["trusted.tv"]);

    const dayBefore = (days: number) => {
      const from = new Date(at);
      from.setHours(0, 0, 0, 0);
      from.setDate(from.getDate() - days);
      const until = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1);

      return { from: from.getTime(), until: until.getTime() };
    };

    const today = dayBefore(0);
    const read = owner.withdrawn("a:1", today.from);
    const { programmes } = await owner.schedule("a:1", today);
    owner.configure(new Map([["xmltv-1", external]]), new Map());
    await owner.attach("xmltv-1");

    // Days back over years, all withdrawn by the next configure, as a guide reload does.
    for (let days = 1; days <= 5000; days++) await owner.schedule("a:2", dayBefore(days));
    owner.configure(new Map([["xmltv-1", external]]), new Map());
    await owner.attach("xmltv-1");

    expect(owner.withdrawn("a:1", today.from)).not.toBe(read);
    expect(await owner.programme(programmes[0]!.detail)).toBeNull();
    const again = await owner.schedule("a:1", today);
    expect(await owner.programme(again.programmes[0]!.detail)).toMatchObject({ title: "xmltv-1" });
  });

  it("withdraws what another guide answered once an external guide publishes", async () => {
    const { owner, has, control, native } = await twoGuides();
    has.set("a", ["trusted.tv"]);
    const from = new Date(at);
    from.setHours(0, 0, 0, 0);
    const day = { from: from.getTime(), until: new Date(from).setDate(from.getDate() + 1) };
    const { programmes } = await owner.schedule("a:1", day);
    expect(programmes).toHaveLength(1);
    control.prepare = async () => ({ kind: "ok", value: { kind: "candidate", id: "next" } });
    owner.configure(
      new Map([
        [
          "xmltv-1",
          {
            ...external,
            revision: 2,
            provider: {
              liveGuideRequest: async () => ({
                kind: "request",
                url: "https://guide.test/x.xml",
                headers: {},
              }),
            },
          },
        ],
      ]),
      new Map(),
    );
    await owner.attach("xmltv-1");
    const { programmes: again } = await owner.schedule("a:1", day);
    const read = owner.withdrawn("a:1", day.from);
    // A read under way as it publishes answers nothing: what it chose may no longer come first.
    const query = native.query;
    const held = deferred<void>();
    native.query = async (...args) => {
      await held.promise;

      return query(...args);
    };

    const reading = owner.schedule("a:1", day);
    await owner.refresh("xmltv-1");
    held.resolve();
    expect(await reading).toEqual(empty);
    expect(owner.withdrawn("a:1", day.from)).not.toBe(read);
    expect(await owner.programme(again[0]!.detail)).toBeNull();
  });

  it("withdraws what an external guide answered once the provider's own guide publishes", async () => {
    const { owner, has, control, sources } = await twoGuides();
    has.set("xmltv-1", ["trusted.tv"]);
    const from = new Date(at);
    from.setHours(0, 0, 0, 0);
    const day = { from: from.getTime(), until: new Date(from).setDate(from.getDate() + 1) };
    const { programmes } = await owner.schedule("a:1", day);
    expect(programmes[0]?.title).toBe("xmltv-1");
    const read = owner.withdrawn("a:1", day.from);
    sources.set("a", source);
    await owner.attach("a");
    control.prepare = async () => ({ kind: "ok", value: { kind: "candidate", id: "next" } });
    await owner.refresh("a");
    expect(owner.withdrawn("a:1", day.from)).not.toBe(read);
    expect(await owner.programme(programmes[0]!.detail)).toBeNull();
  });

  it("downloads an external guide by its own link and keeps its last good guide on failure", async () => {
    const { owner, native, control } = setup();
    control.activations.set("xmltv-1", {
      lease: "external",
      generation: { id: "db-x", fetchedAt: at - 7 * 3600_000, until: at + 86400_000 },
    });
    await owner.restore(["a", "xmltv-1"]);
    const asked: unknown[][] = [];
    native.prepare = async (...args) => {
      asked.push(args);

      return { kind: "failed", error: "xml" };
    };

    owner.configure(
      new Map([
        [
          "xmltv-1",
          {
            revision: 2,
            login: ["key-123", "https://guide.test/x.xml?key=key-123"],
            provider: {
              liveGuideRequest: async () => ({
                kind: "request",
                url: "https://guide.test/x.xml?key=key-123",
                headers: {},
              }),
            },
          },
        ],
      ]),
      new Map(),
    );
    await owner.attach("xmltv-1");
    await owner.refresh("xmltv-1");
    expect(asked[0]?.slice(2, 5)).toEqual([
      "https://guide.test/x.xml?key=key-123",
      {},
      ["key-123", "https://guide.test/x.xml?key=key-123"],
    ]);
    expect(owner.status("xmltv-1")).toMatchObject({
      availability: "available",
      error: "xml",
      stale: true,
    });
  });
});

describe("native transport adapter", () => {
  it("keeps yesterday's full calendar day when today's midnight is skipped", async () => {
    const previous = process.env.TZ;
    process.env.TZ = "America/Santiago";

    try {
      const when = new Date(2026, 8, 6, 12).getTime();
      const { native } = guideFixture();
      const prepare = vi.spyOn(native, "prepare");
      await ingest(
        native,
        "lease",
        "job",
        { kind: "request", url: "https://fixture.test/guide", headers: {} },
        { login: [] },
        when,
        () => true,
      );
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(prepare.mock.calls[0]?.[7]).toBe(new Date(2026, 8, 5).getTime());
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });
  it("validates each closed hop with original credentials and stops unsafe downgrade", async () => {
    const { native } = guideFixture();
    const urls: string[] = [];
    native.prepare = async (_lease, _job, url) => {
      urls.push(url);

      return {
        kind: "ok",
        value: {
          kind: "redirect",
          location:
            urls.length === 1
              ? "http://fixture.test/?token=safe"
              : "http://fixture.test/?password=canary",
        },
      };
    };

    const result = await ingest(
      native,
      "l",
      "job",
      { kind: "request", url: "https://fixture.test/guide", headers: {} },
      source,
      at,
      () => true,
    );

    expect(result).toEqual({ kind: "failed", error: "redirect" });
    expect(urls).toHaveLength(2);
  });
  it("holds a playlist's short uncertain value to its https link in each hop and the native reader", async () => {
    const { native } = guideFixture();
    const prepared: { url: string; uncertain: readonly string[] }[] = [];
    native.prepare = async (_lease, _job, url, _headers, _login, uncertain) => {
      prepared.push({ url, uncertain });
      // A hop without the value is followed; a later one with it is not.
      const location = ["http://fixture.test/moved", "http://fixture.test/guide?sig=short-sig"];

      return {
        kind: "ok",
        value:
          prepared.length <= location.length
            ? { kind: "redirect", location: location[prepared.length - 1]! }
            : { kind: "candidate", id: "candidate" },
      };
    };

    const playlist: Source = {
      ...source,
      login: ["", "canary"],
      uncertain: ["short-sig"],
      provider: {
        ...source.provider,
        liveGuideRequest: async () => ({
          kind: "request",
          url: "https://fixture.test/guide",
          from: "https://fixture.test/playlist?sig=short-sig",
          headers: {},
        }),
      },
    };

    const owner = createGuide(
      () => native,
      Date.now,
      () => playlist,
    );

    await owner.attach("a");
    await owner.refresh("a");
    expect(prepared).toEqual([
      { url: "https://fixture.test/guide", uncertain: ["short-sig"] },
      { url: "http://fixture.test/moved", uncertain: ["short-sig"] },
    ]);
    expect(owner.getSnapshot().get("a")?.error).toBe("redirect");
  });
});

describe("guide control and publication lifecycle", () => {
  it("discards unadmitted reads without losing another provider's programmes", async () => {
    const { owner, native, control } = setup();
    control.activations.set("b", {
      lease: "other",
      generation: { id: "db-b", fetchedAt: at, until: at + 86400_000 },
    });
    await owner.restore(["a", "b"]);
    owner.setPart(part());
    owner.setPart(part("b"));
    control.query = async () => ({
      kind: "ok",
      value: { guideId: "trusted.tv", rows: [programme], more: false },
    });
    const from = new Date(at);
    from.setHours(0, 0, 0, 0);
    const until = new Date(from);
    until.setDate(until.getDate() + 1);
    const day = { from: from.getTime(), until: until.getTime() };
    const page = await owner.schedule("a:1", day);
    const detail = page.programmes[0]!.detail;
    const begin = native.begin;
    native.begin = (lease, job) => lease !== "offline" && begin(lease, job);
    const result = await owner.listings(["a:1", "b:1"]);
    expect(result.has("a:1")).toBe(false);
    expect(result.get("b:1")?.now).toEqual(programme);
    await expect(owner.schedule("a:1", day)).rejects.toMatchObject({ problem: "busy" });
    await expect(owner.programme(detail)).rejects.toMatchObject({ problem: "busy" });
    native.begin = begin;
    expect((await owner.listings(["a:1"])).get("a:1")?.now).toEqual(programme);
  });

  it("discards the old lease after native attach commits but before JS receives it", async () => {
    const { owner, native, control, sources } = setup();
    control.activations.set("b", {
      lease: "other",
      generation: { id: "db-b", fetchedAt: at, until: at + 86400_000 },
    });
    await owner.restore(["a", "b"]);
    owner.setPart(part());
    owner.setPart(part("b"));
    control.query = async () => ({
      kind: "ok",
      value: { guideId: "trusted.tv", rows: [programme], more: false },
    });

    const committed = deferred<void>(),
      ack = deferred<void>();

    const attach = native.attach;
    native.attach = async (...args) => {
      const result = await attach(...args);
      committed.resolve();
      await ack.promise;

      return result;
    };

    sources.set("a", source);
    const activating = owner.attach("a");

    try {
      await committed.promise;
      const result = await owner.listings(["a:1", "b:1"]);
      expect(result.get("a:1")).toEqual({ now: null, next: null });
      expect(result.get("b:1")?.now).toEqual(programme);
    } finally {
      ack.resolve();
      await activating;
    }

    expect((await owner.listings(["a:1"])).get("a:1")?.now).toEqual(programme);
  });

  it.each(["before", "after"] as const)(
    "waits for activation before refreshing when native attach is held %s its lease replacement",
    async (phase) => {
      vi.useFakeTimers();
      vi.setSystemTime(at);
      const { owner, native, control, sources } = setup();
      control.activations.set("a", {
        lease: "offline",
        generation: { id: "db", fetchedAt: at - 6 * 3600_000, until: at + 86400_000 },
      });
      await owner.restore(["a"]);
      owner.setPart(part());

      const gate = deferred<void>(),
        committed = deferred<void>();

      const attach = native.attach;
      native.attach = async (...args) => {
        if (phase === "before") await gate.promise;
        const result = await attach(...args);
        committed.resolve();

        if (phase === "after") await gate.promise;

        return result;
      };

      const prepares: string[] = [];
      native.prepare = async (lease) => {
        prepares.push(lease);

        return { kind: "failed", error: "network" };
      };

      sources.set("a", source);
      const activating = owner.attach("a");

      try {
        if (phase === "after") await committed.promise;
        owner.foreground();
        await vi.advanceTimersByTimeAsync(0);
        expect(prepares).toEqual([]);
        expect(owner.status("a").error).toBeNull();
        gate.resolve();
        await activating;
        await vi.advanceTimersByTimeAsync(0);
        expect(prepares).toEqual([control.activations.get("a")?.lease]);
      } finally {
        gate.resolve();
        await activating;
        owner.background();
        await vi.advanceTimersByTimeAsync(0);
        vi.useRealTimers();
      }
    },
  );

  it("keeps the authorized cache readable while a replacement activation is pending", async () => {
    const { owner, native, control, sources } = setup();
    await owner.restore(["a"]);
    owner.setPart(part());
    sources.set("a", source);
    const gate = deferred<void>();
    const attach = native.attach;
    native.attach = async (...args) => {
      await gate.promise;

      return attach(...args);
    };

    control.query = async () => ({
      kind: "ok",
      value: { guideId: "trusted.tv", rows: [programme], more: false },
    });
    const activating = owner.attach("a");
    const row = (await owner.listings(["a:1"])).get("a:1");
    gate.resolve();
    await activating;
    expect(row?.now?.title).toBe("News");
  });

  it("retries a failed cache activation through the public refresh action", async () => {
    const { owner, native, control, sources } = setup();
    await owner.restore(["a"]);
    owner.setPart(part());
    sources.set("a", source);
    const attach = vi.spyOn(native, "attach");
    attach.mockRejectedValueOnce(new Error("unavailable"));
    await owner.attach("a");
    expect(owner.status("a").error).toBe("unavailable");
    control.query = async () => ({
      kind: "ok",
      value: { guideId: "trusted.tv", rows: [programme], more: false },
    });
    control.prepare = async () => ({ kind: "failed", error: "network" });

    const request = vi
      .spyOn(source.provider, "liveGuideRequest")
      .mockResolvedValue({ kind: "request", url: "https://fixture.test/guide", headers: {} });

    try {
      await owner.refresh("a");
      expect(owner.status("a")).toMatchObject({
        activity: "idle",
        availability: "available",
        error: "network",
      });
      expect(request).toHaveBeenCalledOnce();
      expect((await owner.listings(["a:1"])).get("a:1")?.now).toEqual(programme);
    } finally {
      request.mockRestore();
      attach.mockRestore();
      owner.background();
    }
  });

  it("retries after a no-guide answer revoked the lease and re-attachment failed", async () => {
    const { owner, native, sources } = setup();
    await owner.restore(["a"]);
    owner.setPart(part());
    sources.set("a", source);
    await owner.attach("a");
    const attach = vi.spyOn(native, "attach").mockRejectedValueOnce(new Error("unavailable"));

    const request = vi
      .spyOn(source.provider, "liveGuideRequest")
      .mockResolvedValue({ kind: "none" });

    try {
      await owner.refresh("a");
      expect(owner.status("a").activity).toBe("idle");
      expect(owner.status("a").error).not.toBeNull();
      await owner.refresh("a");
      expect(owner.status("a")).toMatchObject({
        activity: "idle",
        availability: "none",
        error: null,
      });
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      request.mockRestore();
      attach.mockRestore();
      owner.background();
    }
  });

  it("stops polling and re-attaching a no-guide provider every foreground minute", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    const { native, control } = guideFixture();
    let requests = 0;

    let reply:
      { kind: "none" } | { kind: "request"; url: string; headers: Record<string, string> } = {
      kind: "none",
    };

    const playlist: Source = {
      ...source,
      login: [],
      provider: {
        ...source.provider,
        liveGuideRequest: async () => {
          requests++;

          return reply;
        },
      },
    };

    const owner = createGuide(
      () => native,
      Date.now,
      (id) => (id === "a" ? playlist : undefined),
    );

    const forget = vi.spyOn(native, "forget");
    const attach = vi.spyOn(native, "attach");

    try {
      await owner.attach("a");
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toBe(1);
      expect(forget).toHaveBeenCalledTimes(1);
      expect(attach).toHaveBeenCalledTimes(2);
      expect(owner.status("a")).toMatchObject({
        availability: "none",
        activity: "idle",
        error: null,
      });

      let sawLoading = false;

      const stop = owner.subscribe(() => {
        if (owner.status("a").activity === "loading") sawLoading = true;
      });

      try {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        owner.foreground();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(requests).toBe(1);
        expect(forget).toHaveBeenCalledTimes(1);
        expect(attach).toHaveBeenCalledTimes(2);
        expect(sawLoading).toBe(false);
        expect(owner.status("a")).toMatchObject({
          availability: "none",
          activity: "idle",
          stale: false,
          error: null,
        });

        // After the 6-hour freshness window, it checks once without re-erasing the empty guide.
        await vi.advanceTimersByTimeAsync(6 * 3600_000);
        expect(requests).toBe(2);
        expect(forget).toHaveBeenCalledTimes(1);
        expect(attach).toHaveBeenCalledTimes(2);

        // It does not spin again on the following minute ticks.
        sawLoading = false;
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        expect(requests).toBe(2);
        expect(sawLoading).toBe(false);

        // An explicit refresh still checks immediately and can adopt a newly added guide.
        reply = { kind: "request", url: "https://fixture.test/guide", headers: {} };
        control.prepare = async () => ({ kind: "ok", value: { kind: "candidate", id: "added" } });
        await owner.refresh("a");
        expect(requests).toBe(3);
        expect(owner.status("a")).toMatchObject({
          availability: "available",
          activity: "idle",
          stale: false,
          error: null,
        });
      } finally {
        stop();
      }
    } finally {
      owner.background();
      vi.useRealTimers();
    }
  });

  it("retries after backoff when a no-guide provider later names a guide whose download fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    const { native, control } = guideFixture();
    let requests = 0;

    let reply:
      { kind: "none" } | { kind: "request"; url: string; headers: Record<string, string> } = {
      kind: "none",
    };

    const playlist: Source = {
      ...source,
      login: [],
      provider: {
        ...source.provider,
        liveGuideRequest: async () => {
          requests++;

          return reply;
        },
      },
    };

    const owner = createGuide(
      () => native,
      Date.now,
      (id) => (id === "a" ? playlist : undefined),
    );

    try {
      await owner.attach("a");
      await vi.advanceTimersByTimeAsync(0);
      expect(owner.status("a")).toMatchObject({ availability: "none", stale: false, error: null });

      // The provider now names a guide address, but the first download fails.
      reply = { kind: "request", url: "https://fixture.test/guide", headers: {} };
      control.prepare = async () => ({ kind: "failed", error: "network" });
      await owner.refresh("a");
      expect(requests).toBe(2);
      expect(owner.status("a")).toMatchObject({ stale: true, error: "network" });

      const stop = owner.subscribe(() => {});

      try {
        // Stays quiet during the 15-minute backoff, then retries automatically without waiting 6h.
        await vi.advanceTimersByTimeAsync(14 * 60_000);
        expect(requests).toBe(2);

        control.prepare = async () => ({ kind: "ok", value: { kind: "candidate", id: "retry" } });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(requests).toBe(3);
        expect(owner.status("a")).toMatchObject({
          availability: "available",
          activity: "idle",
          stale: false,
          error: null,
        });
      } finally {
        stop();
      }
    } finally {
      owner.background();
      vi.useRealTimers();
    }
  });

  it("recovers after a no-guide forget failure instead of reusing a revoked lease", async () => {
    const { owner, control, sources } = setup();
    await owner.restore(["a"]);
    owner.setPart(part());
    sources.set("a", source);
    await owner.attach("a");

    const request = vi
      .spyOn(source.provider, "liveGuideRequest")
      .mockResolvedValue({ kind: "none" });

    let failForget = true;
    control.forget = async () => !failForget;

    try {
      await owner.refresh("a");
      expect(owner.status("a")).toMatchObject({
        availability: "unknown",
        activity: "idle",
      });
      expect(owner.status("a").error).not.toBeNull();

      // Once disk erasure works again, the next refresh recovers cleanly instead of failing begin.
      failForget = false;
      await owner.refresh("a");
      expect(owner.status("a")).toMatchObject({
        availability: "none",
        activity: "idle",
        stale: false,
        error: null,
      });
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      request.mockRestore();
      owner.background();
    }
  });

  it("retries a background-cancelled cold refresh on foreground without a failure backoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    const { native, control } = guideFixture();
    const held = deferred<Awaited<ReturnType<GuideNative["prepare"]>>>();
    let prepares = 0;
    control.prepare = async () =>
      ++prepares === 1 ? held.promise : { kind: "failed", error: "network" };

    const owner = createGuide(
      () => native,
      Date.now,
      () => source,
    );

    try {
      await owner.attach("a");
      await vi.advanceTimersByTimeAsync(0);
      owner.background();
      held.resolve({ kind: "cancelled" });
      await vi.advanceTimersByTimeAsync(30000);
      owner.foreground();
      await vi.advanceTimersByTimeAsync(0);
      expect(prepares).toBe(2);
    } finally {
      owner.background();
      vi.useRealTimers();
    }
  });

  it.each(["background", "deadline", "removal", "replacement"] as const)(
    "reconciles a committed publication after %s while rejecting retired identities",
    async (change) => {
      vi.useFakeTimers();
      vi.setSystemTime(at);
      const { native, control } = guideFixture();
      const sources = new Map([["a", source]]);

      const owner = createGuide(
        () => native,
        Date.now,
        (key) => sources.get(key),
      );

      control.activations.set("a", {
        lease: "restored",
        generation: { id: "old", fetchedAt: at, until: at + 86400_000 },
      });
      await owner.restore(["a"]);
      await owner.attach("a");
      owner.setPart(part());
      control.prepare = async () => ({ kind: "ok", value: { kind: "candidate", id: "candidate" } });

      const committed = deferred<void>(),
        ack = deferred<void>();

      const publish = native.publish;
      native.publish = async (...args) => {
        const result = await publish(...args);
        committed.resolve();
        await ack.promise;

        return result;
      };

      native.query = async (_lease, generation) =>
        control.activations.get("a")?.generation?.id === generation
          ? {
              kind: "ok",
              value: {
                guideId: "trusted.tv",
                rows: [{ ...programme, stop: at + 86400_000, title: generation }],
                more: false,
              },
            }
          : { kind: "changed" };

      try {
        const refreshing = owner.refresh("a");
        await committed.promise;
        const current = control.activations.get("a")?.generation?.id;

        if (change === "background") owner.background();

        if (change === "deadline") await vi.advanceTimersByTimeAsync(180000);

        if (change === "removal") await owner.forget("a");

        if (change === "replacement") sources.set("a", { ...source, revision: 2 });
        ack.resolve();
        await refreshing;
        const row = (await owner.listings(["a:1"])).get("a:1");

        if (change === "removal" || change === "replacement") expect(row?.now).toBeNull();
        else {
          expect(row?.now?.title).toBe(current);
          expect(owner.status("a")).toMatchObject({ availability: "available", error: null });
        }
      } finally {
        ack.resolve();
        owner.background();
        vi.useRealTimers();
      }
    },
  );
});

describe("guide results after final asynchronous cleanup", () => {
  it.each(["listings", "schedule", "programme"] as const)(
    "revalidates %s after removal, catalogue/generation replacement and abort during cleanup",
    async (method) => {
      for (const change of ["removal", "part", "generation", "abort"] as const) {
        const { owner, native, control, sources } = setup();
        await owner.restore(["a"]);
        sources.set("a", source);
        await owner.attach("a");
        owner.setPart(part());
        control.query = async () => ({
          kind: "ok",
          value: { guideId: "trusted.tv", rows: [programme], more: false },
        });
        const from = new Date(at);
        from.setHours(0, 0, 0, 0);
        const until = new Date(from);
        until.setDate(until.getDate() + 1);
        const day = { from: from.getTime(), until: until.getTime() };
        const detail = (await owner.schedule("a:1", day)).programmes[0]!.detail;

        const held = deferred<void>(),
          reached = deferred<void>();

        const baseQuery = native.query,
          baseCancel = native.cancel;

        let readJob = "";
        native.query = async (...args) => {
          readJob = args[2];

          return baseQuery(...args);
        };

        native.cancel = async (job) => {
          if (job === readJob) {
            reached.resolve();
            await held.promise;
          }

          await baseCancel(job);
        };

        const controller = new AbortController();
        const options = { signal: controller.signal };

        const pending =
          method === "listings"
            ? owner.listings(["a:1"], options)
            : method === "schedule"
              ? owner.schedule("a:1", day, undefined, options)
              : owner.programme(detail, options);

        await reached.promise;

        if (change === "removal") await owner.forget("a");

        if (change === "part") owner.setPart(part());

        if (change === "generation") {
          control.prepare = async () => ({ kind: "ok", value: { kind: "candidate", id: "new" } });
          await owner.refresh("a");
        }

        if (change === "abort") controller.abort();
        held.resolve();
        const result = await pending;

        if (result instanceof Map) expect(result.get("a:1")?.now, change).toBeNull();
        else if (result && "programmes" in result) expect(result.programmes, change).toEqual([]);
        else expect(result, change).toBeNull();
      }
    },
  );

  it.each(["removal", "part", "generation", "abort"])(
    "revalidates every earlier alias after a later batch: %s",
    async (change) => {
      const { owner, control, sources } = setup();
      await owner.restore(["a"]);
      sources.set("a", source);
      await owner.attach("a");

      const value = part(),
        first = value.channels[0]!;

      owner.setPart({ ...value, byId: new Map([...value.byId, ["third-alias", first]]) });

      const held = deferred<Awaited<ReturnType<GuideNative["query"]>>>(),
        reached = deferred<void>();

      let calls = 0;
      control.query = async () => {
        if (++calls === 3) {
          reached.resolve();

          return held.promise;
        }

        return { kind: "ok", value: { guideId: "trusted.tv", rows: [programme], more: false } };
      };

      const controller = new AbortController();

      const pending = owner.listings(["a:1", "a:2", "a:third-alias"], {
        signal: controller.signal,
      });

      await reached.promise;

      if (change === "removal") await owner.forget("a");

      if (change === "part") owner.setPart(part());

      if (change === "generation") {
        control.prepare = async () => ({ kind: "ok", value: { kind: "candidate", id: "new" } });
        await owner.refresh("a");
      }

      if (change === "abort") controller.abort();
      held.resolve({ kind: "ok", value: { guideId: "trusted.tv", rows: [], more: false } });
      const result = await pending;
      expect([...result.values()].every((value) => value.now === null && value.next === null)).toBe(
        true,
      );
    },
  );

  it("does not return a saved result after the query budget expires during drain", async () => {
    vi.useFakeTimers();
    const { owner, native, control } = setup();

    try {
      await owner.restore(["a"]);
      owner.setPart(part());
      control.query = async () => ({
        kind: "ok",
        value: { guideId: "trusted.tv", rows: [programme], more: false },
      });

      const held = deferred<void>(),
        reached = deferred<void>();

      native.cancel = async () => {
        reached.resolve();
        await held.promise;
      };

      const pending = owner.listings(["a:1"]);
      await reached.promise;
      await vi.advanceTimersByTimeAsync(2001);
      held.resolve();
      expect((await pending).has("a:1")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("programme search", () => {
  const external = { revision: 1, login: [], provider: {} };

  const channel = (id: string, name: string, guideId: string) => ({
    id,
    name,
    number: null,
    logoUrl: null,
    categoryIds: [],
    guideId,
    catchupDays: null,
  });

  /** News reads news.tv from its provider; Sport reads sport.tv, which only the external guide has. */
  const channels = () =>
    finish(
      partSteps({
        subscriptionId: "a",
        catalogue: {
          categories: [],
          channels: [
            channel("1", "News", "news.tv"),
            channel("2", "Sport", "sport.tv"),
            channel("4", "News 2", "news.tv"),
            { ...channel("3", "Hidden", "late.tv"), adult: true },
          ],
        },
      }),
    );

  const show = (title: string, start: number, stop = start + 3600_000) => ({
    start,
    stop,
    title,
    description: `About ${title}`,
  });

  /**
   * Native search and reads over what each guide holds, by guide id: matches its words as the
   * native reader folds titles, and reads a channel's programmes by the first id it holds.
   */
  async function searching() {
    const { owner, native, control, sources } = setup();
    control.activations.set("xmltv-1", {
      lease: "external",
      generation: { id: "db-x", fetchedAt: at, until: at + 86400_000 },
    });

    const held = new Map<string, Map<string, ReturnType<typeof show>[]>>([
      ["a", new Map()],
      ["xmltv-1", new Map()],
    ]);

    const ownerOf = (lease: string) =>
      [...control.activations].find(([, value]) => value.lease === lease)?.[0] ?? "";

    const searched: { owner: string; ids: readonly string[]; limit: number }[] = [];
    native.search = async (lease, _generation, _job, ids, words, now, limit) => {
      const guide = held.get(ownerOf(lease))!;
      searched.push({ owner: ownerOf(lease), ids, limit });

      const rows = ids
        .flatMap((guideId) => (guide.get(guideId) ?? []).map((row) => ({ ...row, guideId })))
        .filter(
          (row) => row.stop > now && words.every((word) => normalize(row.title).includes(word)),
        )
        .sort((a, b) => Number(a.start > now) - Number(b.start > now) || a.start - b.start)
        .slice(0, limit)
        .map(({ guideId, start, stop, title }) => ({ guideId, start, stop, title }));

      return { kind: "ok", value: { rows } };
    };

    native.current = async (lease, _generation, _job, now) => {
      const guide = held.get(ownerOf(lease));

      if (!guide) return { kind: "changed" };
      const ids = [...guide].filter(([, rows]) => rows.some((row) => row.stop > now));

      return { kind: "ok", value: { ids: ids.map(([id]) => id) } };
    };

    native.query = async (lease, _generation, _job, ids, now, mode, _from, _until, after) => {
      const guide = held.get(ownerOf(lease))!;
      const guideId = ids.find((id) => guide.get(id)?.some((row) => row.stop > now)) ?? null;

      const rows = (guideId ? guide.get(guideId)! : []).filter((row) =>
        mode === "detail" ? row.start === after : row.stop > now,
      );

      return { kind: "ok", value: { guideId, rows, more: false } };
    };

    await owner.restore(["a", "xmltv-1"]);
    owner.setPart(channels());
    owner.configure(new Map([["xmltv-1", external]]), new Map());
    await owner.attach("xmltv-1");

    return { owner, native, control, sources, held, searched };
  }

  const keys = ["a:1", "a:2"];

  it("finds programmes on now first, each on the channel that reads it, and opens their details", async () => {
    const { owner, held } = await searching();
    const morning = show("Morning News", at - 600_000);
    const evening = show("Evening news", at + 3600_000);
    const match = show("Match of the Day: News", at + 1800_000);
    held.get("a")!.set("news.tv", [evening, morning]);
    // News reads its provider's guide, so the external guide's news.tv is on no channel.
    held.get("xmltv-1")!.set("news.tv", [show("Other news", at)]);
    held.get("xmltv-1")!.set("sport.tv", [match, show("Cup final", at)]);
    held.get("a")!.set("late.tv", [show("Late news", at)]);
    const found = (await owner.search("néws", [...keys, "a:3"])).found;
    expect(found.map(({ key, programme }) => [key, programme.title])).toEqual([
      ["a:1", "Morning News"],
      ["a:2", "Match of the Day: News"],
      ["a:1", "Evening news"],
    ]);
    expect(await owner.programme(found[1]!.programme.detail)).toEqual(match);
    expect((await owner.search("  ", keys)).found).toEqual([]);
  });

  it("asks a guide only for the ids channels read from it", async () => {
    const { owner, held } = await searching();
    held.get("a")!.set("news.tv", [show("Headlines", at)]);
    const shadowed = Array.from({ length: 20 }, (_, n) => show(`Early news ${n}`, at + n * 60_000));
    held.get("xmltv-1")!.set("news.tv", shadowed);
    held.get("xmltv-1")!.set("sport.tv", [show("Sport news", at + 7200_000)]);
    const found = (await owner.search("news", keys)).found;
    expect(found.map(({ key, programme }) => [key, programme.title])).toEqual([
      ["a:2", "Sport news"],
    ]);
  });

  it("finds a mapped channel's programmes by its mapped id first", async () => {
    const { owner, held } = await searching();
    held.get("xmltv-1")!.set("bbc-one", [show("Sport news", at)]);
    held.get("xmltv-1")!.set("sport.tv", [show("Other news", at)]);
    owner.configure(new Map([["xmltv-1", external]]), new Map([["a:2", "bbc-one"]]));
    const found = (await owner.search("news", keys)).found;
    expect(found.map(({ key, programme }) => [key, programme.title])).toEqual([
      ["a:2", "Sport news"],
    ]);
  });

  it("finds by every word of a long query, and by a long word", async () => {
    const { owner, held } = await searching();
    const words = "one two three four five six seven eight nine";
    const partial = Array.from({ length: 20 }, (_, n) => show(words.replace("nine", `${n}`), at));
    const long = "ㄱ".repeat(150);
    held.get("a")!.set("news.tv", [...partial, show(words, at + 60_000), show(long, at)]);
    expect((await owner.search(long, keys)).found.map(({ programme }) => programme.title)).toEqual([
      long,
    ]);
    const found = (await owner.search(words, keys)).found;
    expect(found.map(({ programme }) => programme.title)).toEqual([words]);
  });

  it("says a guide could not be searched, and finds what the others hold", async () => {
    const { owner, native, held } = await searching();
    held.get("a")!.set("news.tv", [show("News", at)]);
    held.get("xmltv-1")!.set("sport.tv", [show("Sport news", at)]);
    const answered = native.search;
    native.search = async (...args) =>
      args[1] === "db-x" ? answered(...args) : { kind: "failed", error: "time" };
    const search = await owner.search("news", keys);
    expect(search.unsearched).toBe(true);
    // The guide that answered still finds what it holds.
    expect(search.found.map(({ key }) => key)).toEqual(["a:2"]);
  });

  it("finds at most 20, asking each guide for no more", async () => {
    const { owner, held, searched } = await searching();

    const many = (title: string, from: number) =>
      Array.from({ length: 20 }, (_, n) => show(`${title} ${n}`, from + n * 60_000));

    held.get("a")!.set("news.tv", many("Weather", at + 60_000));
    held.get("xmltv-1")!.set("sport.tv", many("Weather", at - 30_000));
    const found = (await owner.search("weather", keys)).found;
    expect(found).toHaveLength(20);
    expect(found[0]).toMatchObject({ key: "a:2", programme: { title: "Weather 0" } });
    expect(searched.map(({ limit }) => limit)).toEqual([20, 20]);
  });

  it("leaves out guides that are stale and channels no catalogue lists", async () => {
    const { owner, held, control } = await searching();
    held.get("a")!.set("news.tv", [show("News", at)]);
    expect((await owner.search("news", keys)).found).toHaveLength(1);
    expect((await owner.search("news", ["b:1"])).found).toEqual([]);
    control.activations.set("a", {
      lease: "old",
      generation: { id: "db-old", fetchedAt: at - 8 * 86400_000, until: at + 86400_000 },
    });
    await owner.restore(["a", "xmltv-1"]);
    owner.setPart(channels());
    expect((await owner.search("news", keys)).found).toEqual([]);
  });

  it("finds nothing on a guide's channels while it can't say which ids it holds", async () => {
    const { owner, native, held } = await searching();
    held.get("a")!.set("news.tv", [show("News", at)]);
    held.get("xmltv-1")!.set("news.tv", [show("Other news", at)]);
    const listed = native.current;
    native.current = async (...args) =>
      args[1] === "db-x" ? listed(...args) : { kind: "failed", error: "disk" };
    const search = await owner.search("news", keys);
    expect(search).toEqual({ found: [], unsearched: true });
  });

  it("takes a search the background cancelled for no failure", async () => {
    const { owner, native, held } = await searching();
    held.get("a")!.set("news.tv", [show("News", at)]);

    const reached = deferred<void>(),
      release = deferred<void>();

    native.search = async () => {
      reached.resolve();
      await release.promise;

      return { kind: "cancelled" };
    };

    const pending = owner.search("news", keys);
    await reached.promise;
    owner.background();
    release.resolve();
    expect((await pending).unsearched).toBe(false);
  });

  it.each(["stays away", "returns"] as const)(
    "finds nothing, not a part, once the background overtakes it between guides and the app %s",
    async (then) => {
      const { owner, native, held } = await searching();
      held.get("a")!.set("news.tv", [show("News", at)]);
      held.get("xmltv-1")!.set("sport.tv", [show("Sport news", at)]);
      expect((await owner.search("news", keys)).found).toHaveLength(2);
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const answered = native.search;
      let asked = 0;
      native.search = async (...args) => {
        if (++asked === 1) return answered(...args);
        reached.resolve();
        await release.promise;

        return { kind: "cancelled" };
      };

      const pending = owner.search("news", keys);
      await reached.promise;
      owner.background();

      if (then === "returns") owner.foreground();
      release.resolve();
      expect(await pending).toEqual({ found: [], unsearched: false });
    },
  );

  it("finds a guide id two channels share once, on the first listed, ties in their order", async () => {
    const { owner, held } = await searching();
    held.get("a")!.set("news.tv", [show("News", at)]);
    held.get("xmltv-1")!.set("sport.tv", [show("Sport news", at)]);

    const keysOf = async (listed: string[]) =>
      (await owner.search("news", listed)).found.map(({ key }) => key);

    expect(await keysOf(["a:4", "a:2", "a:1"])).toEqual(["a:4", "a:2"]);
    expect(await keysOf(["a:2", "a:1", "a:4"])).toEqual(["a:2", "a:1"]);
  });

  it.each(["removal", "replacement", "part", "mappings", "generation"] as const)(
    "answers nothing for a search held across %s",
    async (change) => {
      const { owner, native, held, sources, control } = await searching();
      held.get("a")!.set("news.tv", [show("News", at)]);
      held.get("xmltv-1")!.set("sport.tv", [show("Sport news", at)]);
      sources.set("a", source);
      await owner.attach("a");
      const answered = native.search;

      const release = deferred<void>(),
        reached = deferred<void>();

      // The external guide, searched last, answers under the old provider, but late.
      native.search = async (...args) => {
        const answer = await answered(...args);

        if (args[1] !== "db-x") return answer;
        reached.resolve();
        await release.promise;

        return answer;
      };

      const pending = owner.search("news", keys);
      await reached.promise;

      if (change === "removal") await owner.forget("a");

      if (change === "replacement") {
        sources.set("a", { ...source, revision: 2 });
        await owner.attach("a");
      }

      if (change === "part") owner.setPart(channels());

      if (change === "mappings") owner.configure(new Map([["xmltv-1", external]]), new Map());

      if (change === "generation") {
        control.prepare = async () => ({ kind: "ok", value: { kind: "candidate", id: "new" } });
        await owner.refresh("a");
      }

      release.resolve();
      expect((await pending).found).toEqual([]);

      if (change !== "removal")
        expect((await owner.search("news", keys)).found.map(({ key }) => key)).toEqual([
          "a:1",
          "a:2",
        ]);
    },
  );
});

describe("native guide read failures", () => {
  const from = new Date(at);
  from.setHours(0, 0, 0, 0);
  const until = new Date(from);
  until.setDate(until.getDate() + 1);
  const day = { from: from.getTime(), until: until.getTime() };

  it("propagates disk errors, 2-second timeouts, job refusals, and rejections from schedule, preview, and programme", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);

    try {
      const { owner, native, control } = setup();
      await owner.restore(["a"]);
      owner.setPart(part());
      control.query = async () => ({
        kind: "ok",
        value: { guideId: "trusted.tv", rows: [programme], more: true },
      });
      const initial = await owner.schedule("a:1", day);
      const detail = initial.programmes[0]!.detail;
      const cursor = initial.cursor!;
      expect(cursor).toBeTruthy();

      // 1. Disk error returned by native reader.
      control.query = async () => ({ kind: "failed", error: "disk" });
      await expect(owner.schedule("a:1", day)).rejects.toMatchObject({ problem: "disk" });
      await expect(owner.schedule("a:1", day, cursor)).rejects.toMatchObject({ problem: "disk" });
      await expect(owner.preview("a:1", "trusted.tv")).rejects.toMatchObject({ problem: "disk" });
      await expect(owner.programme(detail)).rejects.toMatchObject({ problem: "disk" });
      await expect(owner.programmeAt("a:1", programme.start)).rejects.toMatchObject({
        problem: "disk",
      });

      // 2. 2-second budget exceeded while waiting on the native read queue.
      const runTimeout = async <T>(work: () => Promise<T>) => {
        const stuck = deferred<Awaited<ReturnType<GuideNative["query"]>>>();
        control.query = () => stuck.promise;
        const pending = work();

        const settled = (async () => {
          try {
            await pending;

            return null;
          } catch (error) {
            return error;
          }
        })();

        await vi.advanceTimersByTimeAsync(2001);
        stuck.resolve({ kind: "cancelled" });

        return settled;
      };

      expect(await runTimeout(() => owner.schedule("a:1", day))).toMatchObject({ problem: "time" });
      expect(await runTimeout(() => owner.schedule("a:1", day, cursor))).toMatchObject({
        problem: "time",
      });
      expect(await runTimeout(() => owner.preview("a:1", "trusted.tv"))).toMatchObject({
        problem: "time",
      });
      expect(await runTimeout(() => owner.programme(detail))).toMatchObject({ problem: "time" });

      // 3. Job refused by native.begin.
      const baseBegin = native.begin;
      native.begin = () => false;
      await expect(owner.schedule("a:1", day)).rejects.toMatchObject({ problem: "busy" });
      await expect(owner.schedule("a:1", day, cursor)).rejects.toMatchObject({ problem: "busy" });
      await expect(owner.preview("a:1", "trusted.tv")).rejects.toMatchObject({ problem: "busy" });
      await expect(owner.programme(detail)).rejects.toMatchObject({ problem: "busy" });
      native.begin = baseBegin;

      // 4. Unexpected native rejection does not leak private messages.
      control.query = async () => {
        throw new Error("private native sqlite path");
      };

      await expect(owner.schedule("a:1", day)).rejects.toMatchObject({ problem: "reply" });
      await expect(owner.preview("a:1", "trusted.tv")).rejects.toMatchObject({ problem: "reply" });
      await expect(owner.programme(detail)).rejects.toMatchObject({ problem: "reply" });

      // 5. Recovery succeeds once native reads answer again.
      control.query = async () => ({
        kind: "ok",
        value: { guideId: "trusted.tv", rows: [programme], more: false },
      });
      expect((await owner.schedule("a:1", day)).programmes).toHaveLength(1);
      expect(await owner.preview("a:1", "trusted.tv")).toMatchObject({
        guide: "a",
        listing: { now: programme, next: null },
      });
      expect(await owner.programme(detail)).toEqual(programme);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls through to a healthy sibling guide when the first guide fails, and throws only when none answers", async () => {
    const { owner, native, control } = setup();
    control.activations.set("xmltv-1", {
      lease: "lease-x",
      generation: { id: "db-x", fetchedAt: at, until: at + 86400_000 },
    });
    await owner.restore(["a", "xmltv-1"]);
    owner.setPart(part());
    owner.configure(new Map([["xmltv-1", undefined]]), new Map());

    const backup = { ...programme, title: "External backup" };
    let siblingHasChannel = true;

    native.query = async (lease) => {
      if (lease === "offline") return { kind: "failed", error: "disk" };

      return siblingHasChannel
        ? { kind: "ok", value: { guideId: "trusted.tv", rows: [backup], more: false } }
        : { kind: "ok", value: { guideId: null, rows: [], more: false } };
    };

    expect((await owner.schedule("a:1", day)).programmes[0]?.title).toBe("External backup");
    expect(await owner.preview("a:1", "trusted.tv")).toMatchObject({
      guide: "xmltv-1",
      listing: { now: backup, next: null },
    });
    expect((await owner.listings(["a:1"])).get("a:1")?.now).toEqual(backup);

    // When the healthy sibling has no programmes for the channel, surface the first guide's error.
    siblingHasChannel = false;
    await expect(owner.schedule("a:1", day)).rejects.toMatchObject({ problem: "disk" });
    await expect(owner.preview("a:1", "trusted.tv")).rejects.toMatchObject({ problem: "disk" });
    await expect(owner.programmeAt("a:1", backup.start)).rejects.toMatchObject({
      problem: "disk",
    });
  });

  it.each(["disk error", "rejection", "rejected cleanup"] as const)(
    "leaves a channel out of a batch on a %s, and answers the rest",
    async (failure) => {
      const { owner, native, control } = setup();
      control.activations.set("b", {
        lease: "other",
        generation: { id: "db-b", fetchedAt: at, until: at + 86400_000 },
      });
      await owner.restore(["a", "b"]);
      owner.setPart(part());
      owner.setPart(part("b"));
      const failing = new Set<string>();
      native.query = async (lease, _generation, job) => {
        if (lease !== "other" && failure === "disk error") return { kind: "failed", error: "disk" };

        if (lease !== "other" && failure === "rejection") throw new Error("private native path");

        if (lease !== "other") failing.add(job);

        return { kind: "ok", value: { guideId: "trusted.tv", rows: [programme], more: false } };
      };

      native.cancel = async (job) => {
        if (failing.has(job)) throw new Error("private native path");
      };

      const listings = await owner.listings(["a:1", "b:1"]);
      expect(listings.get("b:1")?.now).toEqual(programme);
      // Its answer stands where only tidying up after it failed.
      expect(listings.has("a:1")).toBe(failure === "rejected cleanup");
    },
  );

  it("names the guide that answered a day or a programme, and follows its status", async () => {
    const { owner, native, control } = setup();
    control.activations.set("xmltv-1", {
      lease: "lease-x",
      generation: { id: "db-x", fetchedAt: at, until: at + 86400_000 },
    });
    await owner.restore(["a", "xmltv-1"]);
    owner.setPart(part());
    owner.configure(new Map([["xmltv-1", undefined]]), new Map());
    let answering = "offline";
    native.query = async (lease) => ({
      kind: "ok",
      value:
        lease === answering
          ? { guideId: "trusted.tv", rows: [programme], more: false }
          : { guideId: null, rows: [], more: false },
    });
    expect((await owner.schedule("a:1", day)).guide).toBe("a");
    owner.setPart(part());
    answering = "lease-x";
    const page = await owner.schedule("a:1", day);
    expect(page.guide).toBe("xmltv-1");
    const { detail } = page.programmes[0]!;
    expect(owner.programmeStatus("a:1", programme.start, detail)).toBe(owner.status("xmltv-1"));
    // Opened by its start, as from a reminder, it has no detail token of its own.
    owner.setPart(part());
    expect(owner.programmeStatus("a:1", programme.start, detail)).toBeNull();
    await owner.programmeAt("a:1", programme.start);
    expect(owner.programmeStatus("a:1", programme.start)).toBe(owner.status("xmltv-1"));
  });

  it("follows the provider's guide again once it answers a programme an added guide did", async () => {
    const { owner, native, control } = setup();
    control.activations.set("xmltv-1", {
      lease: "lease-x",
      generation: { id: "db-x", fetchedAt: at, until: at + 86400_000 },
    });
    await owner.restore(["a", "xmltv-1"]);
    owner.setPart(part());
    owner.configure(new Map([["xmltv-1", undefined]]), new Map());
    let unread = true;
    native.query = async (lease) =>
      lease === "offline" && unread
        ? { kind: "failed", error: "disk" }
        : { kind: "ok", value: { guideId: "trusted.tv", rows: [programme], more: false } };
    expect((await owner.schedule("a:1", day)).guide).toBe("xmltv-1");
    expect(owner.programmeStatus("a:1", programme.start)).toBe(owner.status("xmltv-1"));
    unread = false;
    expect(await owner.programmeAt("a:1", programme.start)).toEqual(programme);
    expect(owner.programmeStatus("a:1", programme.start)).toBe(owner.status("a"));
  });

  it.each(["fails", "is aborted"] as const)(
    "keeps following the provider's guide when reading an added guide's older programme %s",
    async (how) => {
      const { owner, native, control } = setup();
      control.activations.set("xmltv-1", {
        lease: "lease-x",
        generation: { id: "db-x", fetchedAt: at, until: at + 86400_000 },
      });
      await owner.restore(["a", "xmltv-1"]);
      owner.setPart(part());
      owner.configure(new Map([["xmltv-1", undefined]]), new Map());
      native.query = async (lease) =>
        lease === "offline"
          ? { kind: "failed", error: "disk" }
          : { kind: "ok", value: { guideId: "trusted.tv", rows: [programme], more: false } };
      const { detail } = (await owner.schedule("a:1", day)).programmes[0]!;

      const answer: typeof native.query = async () => ({
        kind: "ok",
        value: { guideId: "trusted.tv", rows: [programme], more: false },
      });

      native.query = answer;
      await owner.programmeAt("a:1", programme.start);
      const abort = new AbortController();
      native.query = async () => {
        if (how === "is aborted") abort.abort();

        return { kind: "failed", error: "disk" };
      };

      const read = owner.programme(detail, { signal: abort.signal });

      if (how === "fails") await expect(read).rejects.toMatchObject({ problem: "disk" });
      else expect(await read).toBeNull();
      expect(owner.programmeStatus("a:1", programme.start)).toBe(owner.status("a"));

      native.query = answer;
      expect(await owner.programme(detail)).toEqual(programme);
      expect(owner.programmeStatus("a:1", programme.start)).toBe(owner.status("xmltv-1"));
    },
  );

  it("keeps a programme's detail token when it is read by its start, as a day holds many", async () => {
    const { owner, native } = setup();
    await owner.restore(["a"]);
    owner.setPart({
      ...part(),
      guideIds: new Map([["1", ["trusted.tv", "trusted TV"]]]),
    });

    const many = Array.from({ length: 8191 }, (_, n) => ({ ...programme, start: at + n }));
    let rows = [programme];
    native.query = async () => ({
      kind: "ok",
      value: { guideId: "trusted.tv", rows, more: false },
    });
    const { detail } = (await owner.schedule("a:1", day)).programmes[0]!;
    await owner.programmeAt("a:1", programme.start);
    // One token short of the 8192 the owner keeps, were the programme held twice.
    rows = many;
    await owner.schedule("a:1", day);
    rows = [programme];
    expect(await owner.programme(detail)).toEqual(programme);
  });

  it("throws for the programme at a start once a guide fails, whatever a later guide lists", async () => {
    const { owner, native, control } = setup();
    control.activations.set("xmltv-1", {
      lease: "lease-x",
      generation: { id: "db-x", fetchedAt: at, until: at + 86400_000 },
    });
    await owner.restore(["a", "xmltv-1"]);
    owner.setPart(part());
    owner.configure(new Map([["xmltv-1", undefined]]), new Map());
    const nothing = { kind: "ok", value: { guideId: null, rows: [], more: false } } as const;

    const dropped = {
      kind: "ok",
      value: { guideId: "trusted.tv", rows: [], more: false },
    } as const;

    const failed = { kind: "failed", error: "disk" } as const;
    let own: Awaited<ReturnType<GuideNative["query"]>> = failed;
    let sibling: Awaited<ReturnType<GuideNative["query"]>> = dropped;
    native.query = async (lease) => (lease === "offline" ? own : sibling);
    await expect(owner.programmeAt("a:1", programme.start)).rejects.toMatchObject({
      problem: "disk",
    });

    // Without a failure before it, the first guide that lists the channel says the programme went.
    own = nothing;
    expect(await owner.programmeAt("a:1", programme.start)).toBeNull();
    own = dropped;
    sibling = failed;
    expect(await owner.programmeAt("a:1", programme.start)).toBeNull();

    own = nothing;
    sibling = nothing;
    expect(await owner.programmeAt("a:1", programme.start)).toBeUndefined();
  });

  it("treats a background-cancelled read settling after returning to foreground as stale, not busy", async () => {
    const { owner, control } = setup();
    await owner.restore(["a"]);
    owner.setPart(part());
    const held = deferred<Awaited<ReturnType<GuideNative["query"]>>>();
    control.query = () => held.promise;

    const pendingSchedule = owner.schedule("a:1", day);
    const pendingPreview = owner.preview("a:1", "trusted.tv");
    const pendingAt = owner.programmeAt("a:1", programme.start);
    await Promise.resolve();

    owner.background();
    owner.foreground();
    held.resolve({ kind: "cancelled" });

    expect(await pendingSchedule).toEqual(empty);
    expect(await pendingPreview).toBeNull();
    expect(await pendingAt).toBeUndefined();
  });
});

describe("the programme at a start, past guides that don't answer", () => {
  const nothing = { kind: "ok", value: { guideId: null, rows: [], more: false } } as const;

  const failing = async () =>
    ({ kind: "request", url: "https://fixture.test/guide", headers: {} }) as const;

  const origin = (liveGuideRequest: GuideOrigin["provider"]["liveGuideRequest"]): GuideOrigin => ({
    revision: 1,
    login: [],
    provider: { ...(liveGuideRequest && { liveGuideRequest }) },
  });

  /**
   * The subscription's guide and external guide `backup`, both on disk, the channel's own id listed
   * without the programme by `lists` alone. Downloads fail.
   */
  function guides(lists: "own" | "backup") {
    const { native, control } = guideFixture();
    const sources = new Map<string, GuideOrigin>();

    const owner = createGuide(
      () => native,
      () => at,
      (id) => sources.get(id),
    );

    const until = { own: at + 86400_000, backup: at + 86400_000 };

    const saved = (id: string, name: keyof typeof until) =>
      control.activations.set(id, {
        lease: name,
        generation: { id: `db-${name}`, fetchedAt: at - 60_000, until: until[name] },
      });

    native.query = async (lease, _generation, _job, ids) => {
      const reading = control.activations.get("backup")?.lease === lease ? "backup" : "own";

      return reading === lists && ids.includes("trusted.tv")
        ? { kind: "ok", value: { guideId: "trusted.tv", rows: [], more: false } }
        : nothing;
    };

    return {
      owner,
      native,
      sources,
      until,
      /** Opens both guides, and settles what `downloading` download. */
      async open(
        mapped: ReadonlyMap<string, string> = new Map(),
        downloading: readonly string[] = ["a", "backup"],
      ) {
        saved("a", "own");
        saved("backup", "backup");
        owner.setPart(part());
        owner.configure(new Map([["backup", sources.get("backup")]]), mapped);

        for (const id of ["a", "backup"]) {
          await owner.attach(id);

          if (downloading.includes(id)) await owner.refresh(id);
        }
      },
    };
  }

  it("throws where the first guide couldn't be opened, though a later one lists the channel", async () => {
    const { owner, native, sources, open } = guides("backup");
    sources.set("a", origin(failing)).set("backup", origin(failing));
    const attach = native.attach;
    native.attach = async (id, revision) => {
      if (id === "a") throw new Error("private native path");

      return attach(id, revision);
    };

    await open();
    await expect(owner.programmeAt("a:1", programme.start)).rejects.toMatchObject({
      problem: "unavailable",
    });
  });

  it("throws where the first guide expired and couldn't be downloaded, and knows nothing while it downloads", async () => {
    const { owner, sources, until, open } = guides("backup");
    let download = failing;
    sources
      .set(
        "a",
        origin(() => download()),
      )
      .set("backup", origin(failing));
    until.own = at - 1;
    await open();
    await expect(owner.programmeAt("a:1", programme.start)).rejects.toMatchObject({
      problem: "unavailable",
    });

    let answer = () => {};

    download = async () => {
      await new Promise<void>((resolve) => (answer = resolve));

      return failing();
    };

    const downloading = owner.refresh("a");
    expect(await owner.programmeAt("a:1", programme.start)).toBeUndefined();
    answer();
    await downloading;
  });

  it("knows nothing before the first guide opens, or once its login is replaced", async () => {
    const { owner, sources, open } = guides("backup");
    sources.set("backup", origin(failing));
    await open();
    expect(await owner.programmeAt("a:1", programme.start)).toBeUndefined();

    const replaced = guides("own");
    replaced.sources.set("a", origin(failing)).set("backup", origin(failing));
    await replaced.open(new Map(), []);
    expect(await replaced.owner.programmeAt("a:1", programme.start)).toBeNull();
    replaced.sources.set("a", origin(failing));
    expect(await replaced.owner.programmeAt("a:1", programme.start)).toBeUndefined();
  });

  it("passes over a subscription whose provider has no guide", async () => {
    const { owner, sources, open } = guides("backup");
    sources
      .set(
        "a",
        origin(async () => ({ kind: "none" })),
      )
      .set("backup", origin(failing));
    await open();
    expect(owner.status("a")).toMatchObject({ availability: "none", error: null });
    expect(await owner.programmeAt("a:1", programme.start)).toBeNull();
  });

  it("knows nothing while a guide its provider had none of downloads or opens again", async () => {
    const { owner, native, sources, open } = guides("backup");
    const none = async () => ({ kind: "none" }) as const;
    let download: () => ReturnType<typeof none> = none;
    sources
      .set(
        "a",
        origin(() => download()),
      )
      .set("backup", origin(failing));
    await open();
    expect(await owner.programmeAt("a:1", programme.start)).toBeNull();

    let answer = () => {};

    download = async () => {
      await new Promise<void>((resolve) => (answer = resolve));

      return none();
    };

    const downloading = owner.refresh("a");
    expect(owner.status("a")).toMatchObject({ availability: "none", activity: "loading" });
    expect(await owner.programmeAt("a:1", programme.start)).toBeUndefined();
    answer();
    await downloading;
    expect(await owner.programmeAt("a:1", programme.start)).toBeNull();

    const attach = native.attach;
    let opened = () => {};

    native.attach = async (id, revision) => {
      await new Promise<void>((resolve) => (opened = resolve));

      return attach(id, revision);
    };

    sources.set("a", origin(failing));
    const opening = owner.attach("a");
    expect(owner.status("a")).toMatchObject({ availability: "none", activity: "idle" });
    expect(await owner.programmeAt("a:1", programme.start)).toBeUndefined();
    opened();
    await opening;
    await owner.refresh("a");
  });

  it("stops at a failed guide before reading a mapped channel by its own ids", async () => {
    const { owner, sources, until, open } = guides("own");
    sources.set("a", origin(failing)).set("backup", origin(failing));
    until.backup = at - 1;
    await open(new Map([["a:1", "mapped.tv"]]));
    await expect(owner.programmeAt("a:1", programme.start)).rejects.toMatchObject({
      problem: "unavailable",
    });
  });
});
