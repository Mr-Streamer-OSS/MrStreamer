import { describe, expect, it, vi } from "vitest";

vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));

import { createGuide, localDay, type GuideOrigin } from "../src/guide/guide.ts";
import type { GuideRequest } from "@mrstreamer/core/provider";
import { GuideFault, ingest, type Query, type Result } from "@mrstreamer/mobile/guide/native";
import { guideFixture } from "./guide-fixture.ts";
import { scheduleHref, programmeHref } from "../src/guide/routes.ts";

const at = new Date(2026, 10, 3, 12).getTime();
const programme = { start: at - 60000, stop: at + 60000, title: "News", description: "Details" };

async function setup() {
  const { native, control } = guideFixture();
  const sourceId = "xtream:fixture";

  const owner = createGuide(
    () => native,
    () => at,
    () => undefined,
  );

  control.activations.set(sourceId, {
    lease: "offline",
    generation: { id: "db", fetchedAt: at, until: at + 86400000 },
  });
  await owner.restore([sourceId]);
  const channel = { id: "1", key: `${sourceId}:1`, title: "News" };
  owner.setPart({
    subscriptionId: sourceId,
    byId: new Map([["1", channel]]),
    guideIds: new Map([["1", ["news.tv"]]]),
  });
  control.query = async () => ({
    kind: "ok",
    value: { guideId: "news.tv", rows: [programme], more: false },
  });

  return { owner, native, control, sourceId, key: channel.key };
}

describe("Android guide public service", () => {
  it("refuses failed and busy reads instead of reporting an empty day or falling through", async () => {
    const { owner, native, control, key } = await setup();
    control.query = async () => ({ kind: "failed", error: "time" });
    await expect(owner.schedule(key, localDay(at))).rejects.toThrow();
    await expect(owner.programmeAt(key, programme.start)).rejects.toThrow();
    vi.spyOn(native, "begin").mockReturnValue(false);
    await expect(owner.schedule(key, localDay(at))).rejects.toThrow();
  });
  it("names the custom guide that answered a schedule and programme", async () => {
    const { owner, native, control, key } = await setup();

    const custom = {
      revision: 1,
      login: [],
      provider: { liveGuideRequest: async () => ({ kind: "none" as const }) },
    };

    owner.configure(new Map([["custom:one", custom]]), new Map());
    control.activations.set("custom:one", {
      lease: "custom",
      generation: { id: "custom-db", fetchedAt: at, until: at + 86400000 },
    });
    await owner.attach("custom:one");
    vi.spyOn(native, "query").mockImplementation(async (lease) => ({
      kind: "ok",
      value:
        lease === "offline"
          ? { guideId: null, rows: [], more: false }
          : { guideId: "news.tv", rows: [programme], more: false },
    }));
    const page = await owner.schedule(key, localDay(at));
    expect(page.guide).toBe("custom:one");
    expect(owner.programmeStatus(key, programme.start, page.programmes[0]!.detail)).toEqual(
      owner.status("custom:one"),
    );
  });

  it("reads colon-containing source identities, schedule details and stable programme identity", async () => {
    const { owner, key } = await setup();
    const page = await owner.schedule(key, localDay(at));
    expect(page.programmes.map((p) => p.title)).toEqual(["News"]);
    expect(await owner.programme(page.programmes[0]!.detail)).toEqual(programme);
    expect(await owner.programmeAt(key, programme.start)).toEqual(programme);
  });
  it.each([[["xtream", "xtream:abc"]], [["xtream:abc", "xtream"]]])(
    "tells sources apart whose ids begin alike, read in the order %j",
    async (order) => {
      const { native } = guideFixture();
      const owner = createGuide(() => native);

      for (const subscriptionId of order) {
        const channel = { id: "1", key: `${subscriptionId}:1`, title: subscriptionId };
        owner.setPart({
          subscriptionId,
          // The shorter's own "abc:1" reads as the longer's channel 1, which wins.
          byId: new Map([
            ["1", channel],
            ["abc:1", channel],
          ]),
          guideIds: new Map([["1", [`${subscriptionId}.tv`]]]),
        });
      }

      for (const subscriptionId of order) {
        expect(owner.channel(`${subscriptionId}:1`)?.title).toBe(subscriptionId);
        expect(owner.guideIdsOf(`${subscriptionId}:1`)).toEqual([`${subscriptionId}.tv`]);
      }

      expect(owner.channel("xtream:abc:2")).toBeNull();
    },
  );
  it("lists each read catalogue's channels once and names a variant's channel", async () => {
    const { owner, sourceId, key } = await setup();
    const news = owner.channel(key);
    owner.setPart({
      subscriptionId: sourceId,
      byId: new Map([
        ["1", news!],
        ["1-hd", news!],
      ]),
      guideIds: new Map([["1", ["news.tv"]]]),
    });
    expect(owner.channels()).toEqual(new Map([[sourceId, [news]]]));
    expect(owner.channel(`${sourceId}:1-hd`)).toBe(news);
    await owner.forget(sourceId);
    expect(owner.channels()).toEqual(new Map());
    expect(owner.channel(key)).toBeNull();
  });
  it("withdraws schedule and detail answers when mappings change or a source is revoked", async () => {
    const { owner, key, sourceId } = await setup();
    const page = await owner.schedule(key, localDay(at));
    owner.configure(new Map(), new Map([[key, "other.tv"]]));
    expect(await owner.programme(page.programmes[0]!.detail)).toBeNull();
    await owner.forget(sourceId);
    expect((await owner.schedule(key, localDay(at))).programmes).toEqual([]);
  });
  it("preserves last good status on failed revalidation", async () => {
    const { native, control } = guideFixture();

    const source: GuideOrigin = {
      revision: 1,
      login: [],
      provider: {
        liveGuideRequest: async () => ({
          kind: "request",
          url: "https://fixture.test/guide",
          headers: {},
        }),
      },
    };

    control.activations.set("source", {
      lease: "old",
      generation: { id: "good", fetchedAt: at, until: at + 86400000 },
    });

    const owner = createGuide(
      () => native,
      () => at,
      () => source,
    );

    await owner.attach("source");
    await owner.refresh("source");
    expect(owner.status("source")).toMatchObject({
      availability: "available",
      fetchedAt: at,
      error: "unavailable",
    });
  });
  it("refuses unsafe redirect before forwarding login and never publishes after cancellation", async () => {
    const { native, control } = guideFixture();
    control.prepare = async () => ({
      kind: "ok",
      value: { kind: "redirect", location: "http://fixture.test/key" },
    });
    const publish = vi.spyOn(native, "publish");
    expect(
      await ingest(
        native,
        "lease",
        "job",
        { kind: "request", url: "https://fixture.test/key", headers: {} },
        { login: ["key"] },
        at,
        () => true,
      ),
    ).toEqual({ kind: "failed", error: "redirect" });
    expect(publish).not.toHaveBeenCalled();
    expect(
      await ingest(
        native,
        "lease",
        "job",
        { kind: "request", url: "https://fixture.test", headers: {} },
        { login: [] },
        at,
        () => false,
      ),
    ).toEqual({ kind: "cancelled" });
  });
  it("retries a failed provider attach on foreground", async () => {
    const { native, control } = guideFixture();

    const source: GuideOrigin = {
      revision: 1,
      login: [],
      provider: { liveGuideRequest: async () => ({ kind: "none" }) },
    };

    control.activations.set("source", {
      lease: "good",
      generation: { id: "good", fetchedAt: at, until: at + 86400000 },
    });
    const attach = vi.spyOn(native, "attach").mockRejectedValueOnce(new Error("disk"));

    const owner = createGuide(
      () => native,
      () => at,
      () => source,
    );

    await owner.attach("source");
    expect(owner.status("source").error).toBe("unavailable");
    owner.foreground();
    await vi.waitFor(() => expect(owner.status("source").availability).toBe("available"));
    expect(attach).toHaveBeenCalledTimes(2);
  });
  it("backs off authoritative playlists without a guide", async () => {
    let clock = at;
    const { native } = guideFixture();
    const request = vi.fn(async () => ({ kind: "none" as const }));
    const source: GuideOrigin = { revision: 1, login: [], provider: { liveGuideRequest: request } };

    const owner = createGuide(
      () => native,
      () => clock,
      () => source,
    );

    await owner.attach("source");
    await owner.refresh("source");
    const calls = request.mock.calls.length;
    clock += 60000;
    owner.foreground();
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(calls);
  });
  it.each(["false", "reject"] as const)(
    "clears a withdrawn guide that couldn't be erased (%s), and erases it before it opens again",
    async (failure) => {
      let clock = at;
      const { native, control } = guideFixture();

      const source: GuideOrigin = {
        revision: 1,
        login: [],
        provider: { liveGuideRequest: async () => ({ kind: "none" }) },
      };

      control.activations.set("source", {
        lease: "old",
        generation: { id: "good", fetchedAt: at, until: at + 86400_000 },
      });
      control.query = async () => ({
        kind: "ok",
        value: { guideId: "news.tv", rows: [programme], more: false },
      });

      const owner = createGuide(
        () => native,
        () => clock,
        () => source,
      );

      owner.setPart({
        subscriptionId: "source",
        byId: new Map([["1", { id: "1", key: "source:1", title: "News" }]]),
        guideIds: new Map([["1", ["news.tv"]]]),
      });
      await owner.attach("source");
      const { programmes } = await owner.schedule("source:1", localDay(at));
      expect(programmes).toHaveLength(1);

      const erase = native.forget;
      const forget = vi.spyOn(native, "forget");
      const attach = vi.spyOn(native, "attach");
      const refused = { availability: "unknown", fetchedAt: null, error: "unavailable" };

      if (failure === "false") forget.mockResolvedValue(false);
      else forget.mockRejectedValue(new Error("io"));

      await owner.refresh("source");
      expect(owner.status("source")).toMatchObject({ ...refused, activity: "idle" });
      expect((await owner.schedule("source:1", localDay(at))).programmes).toEqual([]);
      expect(await owner.programme(programmes[0]!.detail)).toBeNull();

      // Neither Retry nor its own 15 minutes opens it while it can't be erased.
      await owner.refresh("source");
      clock += 15 * 60_000;
      owner.foreground();
      await vi.waitFor(() => expect(forget).toHaveBeenCalledTimes(3));
      expect(attach).not.toHaveBeenCalled();
      expect(owner.status("source")).toMatchObject(refused);

      forget.mockImplementation(erase);
      await owner.refresh("source");
      expect(owner.status("source")).toMatchObject({
        availability: "none",
        activity: "idle",
        fetchedAt: null,
        error: null,
      });
    },
  );
  it("opens an erased guide's store again after its provider had none and the store failed", async () => {
    const { native, control } = guideFixture();

    const source: GuideOrigin = {
      revision: 1,
      login: [],
      provider: { liveGuideRequest: async () => ({ kind: "none" }) },
    };

    control.activations.set("source", {
      lease: "old",
      generation: { id: "good", fetchedAt: at, until: at + 86400_000 },
    });

    const owner = createGuide(
      () => native,
      () => at,
      () => source,
    );

    await owner.attach("source");
    vi.spyOn(native, "attach").mockRejectedValueOnce(new Error("disk"));
    await owner.refresh("source");
    expect(owner.status("source")).toMatchObject({
      availability: "none",
      activity: "idle",
      fetchedAt: null,
      error: "unavailable",
    });

    await owner.refresh("source");
    expect(owner.status("source")).toMatchObject({
      availability: "none",
      activity: "idle",
      fetchedAt: null,
      error: null,
    });
  });
  it("tries a newly named guide that failed again after 15 minutes, and one with none after 6 hours", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    const { native, control } = guideFixture();
    let reply: GuideRequest = { kind: "none" };
    const request = vi.fn(async () => reply);
    const source: GuideOrigin = { revision: 1, login: [], provider: { liveGuideRequest: request } };

    const owner = createGuide(
      () => native,
      Date.now,
      () => source,
    );

    const stop = owner.subscribe(() => {});

    try {
      await owner.attach("source");
      await vi.advanceTimersByTimeAsync(5.9 * 3600_000);
      expect(request).toHaveBeenCalledTimes(1);
      expect(owner.status("source")).toMatchObject({ availability: "none", stale: false });

      reply = { kind: "request", url: "https://fixture.test/guide", headers: {} };
      control.prepare = async () => ({ kind: "failed", error: "network" });
      await vi.advanceTimersByTimeAsync(0.1 * 3600_000);
      expect(request).toHaveBeenCalledTimes(2);
      expect(owner.status("source")).toMatchObject({ stale: true, error: "network" });

      control.prepare = async () => ({ kind: "ok", value: { kind: "candidate", id: "added" } });
      await vi.advanceTimersByTimeAsync(14 * 60_000);
      expect(request).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(request).toHaveBeenCalledTimes(3);
      expect(owner.status("source")).toMatchObject({ availability: "available", error: null });
    } finally {
      stop();
      owner.background();
      vi.useRealTimers();
    }
  });
  it("empties the status of a guide that couldn't be opened, and tries again every 15 minutes or on return", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    const { native, control } = guideFixture();
    let source: GuideOrigin | undefined;
    control.activations.set("source", {
      lease: "saved",
      generation: { id: "good", fetchedAt: at, until: at + 86400_000 },
    });

    const owner = createGuide(
      () => native,
      Date.now,
      () => source,
    );

    const open = native.attach;
    const attach = vi.spyOn(native, "attach").mockRejectedValue(new Error("disk"));
    const stop = owner.subscribe(() => {});

    try {
      await owner.restore(["source"]);
      expect(owner.status("source").availability).toBe("available");
      source = { revision: 1, login: [], provider: {} };
      await owner.attach("source");
      expect(owner.status("source")).toMatchObject({
        availability: "unknown",
        activity: "idle",
        fetchedAt: null,
        error: "unavailable",
      });

      await vi.advanceTimersByTimeAsync(14 * 60_000);
      expect(attach).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(attach).toHaveBeenCalledTimes(2);

      attach.mockImplementation(open);
      owner.background();
      owner.foreground();
      await vi.advanceTimersByTimeAsync(0);
      expect(attach).toHaveBeenCalledTimes(3);
      expect(owner.status("source")).toMatchObject({ availability: "available", error: null });
    } finally {
      stop();
      owner.background();
      vi.useRealTimers();
    }
  });
  it.each(["listingRevision", "awake"] as const)(
    "tries a guide that couldn't be opened again after 15 minutes while only %s is followed",
    async (followed) => {
      vi.useFakeTimers();
      vi.setSystemTime(at);
      const { native } = guideFixture();
      const source: GuideOrigin = { revision: 1, login: [], provider: {} };
      const attach = vi.spyOn(native, "attach").mockRejectedValue(new Error("disk"));

      const owner = createGuide(
        () => native,
        Date.now,
        () => source,
      );

      const stop = owner[followed].subscribe(() => {});

      try {
        await owner.attach("source");
        await vi.advanceTimersByTimeAsync(14 * 60_000);
        expect(attach).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(attach).toHaveBeenCalledTimes(2);
        stop();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        owner.background();
        vi.useRealTimers();
      }
    },
  );
  it("erases a removed source's guide before it is added again, where that failed", async () => {
    const { native, control } = guideFixture();

    const source: GuideOrigin = {
      revision: 1,
      login: [],
      provider: { liveGuideRequest: () => Promise.reject(new GuideFault("network")) },
    };

    control.activations.set("source", {
      lease: "old",
      generation: { id: "good", fetchedAt: at, until: at + 86400_000 },
    });

    const owner = createGuide(
      () => native,
      () => at,
      () => source,
    );

    await owner.attach("source");
    vi.spyOn(native, "forget").mockResolvedValueOnce(false);
    expect(await owner.forget("source")).toBe(false);
    await owner.attach("source");
    await owner.refresh("source");
    // Its store opened, empty, so what is left to say is that the download failed.
    expect(owner.status("source")).toMatchObject({
      availability: "unknown",
      fetchedAt: null,
      error: "network",
    });
  });
  it("still erases a guide before it is added again when an earlier removal's erasure ends last", async () => {
    const { native } = guideFixture();
    const source: GuideOrigin = { revision: 1, login: [], provider: {} };

    const owner = createGuide(
      () => native,
      () => at,
      () => source,
    );

    const first = Promise.withResolvers<boolean>();

    const forget = vi
      .spyOn(native, "forget")
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(false);

    const earlier = owner.forget("source");
    expect(await owner.forget("source")).toBe(false);
    first.resolve(true);
    expect(await earlier).toBe(true);
    await owner.attach("source");
    expect(forget).toHaveBeenCalledTimes(3);
  });
  it("keeps its minute for one follower when another stops twice", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    const { native } = guideFixture();
    const source: GuideOrigin = { revision: 1, login: [], provider: {} };
    const attach = vi.spyOn(native, "attach").mockRejectedValue(new Error("disk"));

    const owner = createGuide(
      () => native,
      Date.now,
      () => source,
    );

    const stay = owner.subscribe(() => {});
    const leave = owner.awake.subscribe(() => {});

    try {
      await owner.attach("source");
      leave();
      leave();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(attach).toHaveBeenCalledTimes(2);
      stay();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      owner.background();
      vi.useRealTimers();
    }
  });
  it("builds destination-local routes from stable identities", () => {
    const channel = { sourceId: "xtream:fixture", channelId: "one/two" };
    expect(scheduleHref("(live)", channel)).toBe(
      "/guide/schedule?source=xtream%3Afixture&channel=one%2Ftwo",
    );
    expect(programmeHref("movies", channel, 42)).toBe(
      "/movies/guide/programme?source=xtream%3Afixture&channel=one%2Ftwo&start=42",
    );
  });
  it("moves by local calendar days through both DST transitions", () => {
    const previous = process.env["TZ"];
    process.env["TZ"] = "Europe/Brussels";

    const hours = (month: number, date: number) => {
      const { from, until } = localDay(new Date(2026, month, date, 12).getTime());

      return (until - from) / 3600000;
    };

    try {
      expect(hours(2, 29)).toBe(23);
      expect(hours(9, 25)).toBe(25);
    } finally {
      if (previous === undefined) delete process.env["TZ"];
      else process.env["TZ"] = previous;
    }
  });
});

it("tells a programme its channel's guide dropped from a channel no guide lists", async () => {
  const { owner, control, key } = await setup();
  control.query = async () => ({
    kind: "ok",
    value: { guideId: "news.tv", rows: [], more: false },
  });
  expect(await owner.programmeAt(key, programme.start)).toBeNull();
  control.query = async () => ({ kind: "ok", value: { guideId: null, rows: [], more: false } });
  expect(await owner.programmeAt(key, programme.start)).toBeUndefined();
  expect(await owner.programmeAt("missing", programme.start)).toBeUndefined();
});

it("keeps other channel listings and marks a failed preview", async () => {
  const { owner, native, key, sourceId } = await setup();
  const second = { id: "2", key: `${sourceId}:2`, title: "Sport" };
  const first = owner.channel(key)!;
  owner.setPart({
    subscriptionId: sourceId,
    byId: new Map([
      ["1", first],
      ["2", second],
    ]),
    guideIds: new Map([
      ["1", ["news.tv"]],
      ["2", ["sport.tv"]],
    ]),
  });
  vi.spyOn(native, "query").mockImplementation(async (...args) =>
    args[3].includes("news.tv")
      ? { kind: "failed", error: "time" }
      : { kind: "ok", value: { guideId: "sport.tv", rows: [programme], more: false } },
  );
  const listings = await owner.listings([key, second.key]);
  expect(listings.has(key)).toBe(false);
  expect(listings.get(second.key)?.now?.title).toBe("News");
  await expect(owner.preview(key, "news.tv")).rejects.toMatchObject({ problem: "time" });
});

describe("a guide that can't be read beside one that can", () => {
  /** The subscription's guide, which `own` answers for, before external guide `backup`. */
  async function beside() {
    const all = await setup();
    const { owner, native, control, key } = all;
    control.activations.set("backup", {
      lease: "backup",
      generation: { id: "db-backup", fetchedAt: at, until: at + 86400000 },
    });
    owner.configure(new Map([["backup", { revision: 1, login: [], provider: {} }]]), new Map());
    await owner.attach("backup");
    const backup = { ...programme, title: "Backup" };
    const reads = { own: async (): Promise<Result<Query>> => ({ kind: "failed", error: "disk" }) };
    native.query = async (lease) =>
      lease === "offline"
        ? reads.own()
        : { kind: "ok", value: { guideId: "news.tv", rows: [backup], more: false } };

    return { ...all, key, reads };
  }

  it("answers from the next guide, but never for the programme at a start", async () => {
    const { owner, key, reads } = await beside();

    for (const own of [
      reads.own,
      async () => {
        throw new Error("private native path");
      },
    ]) {
      reads.own = own;
      const page = await owner.schedule(key, localDay(at));
      expect([page.guide, page.programmes[0]?.title]).toEqual(["backup", "Backup"]);
      expect((await owner.listings([key])).get(key)?.now?.title).toBe("Backup");
      expect(await owner.preview(key, "news.tv")).toMatchObject({ guide: "backup" });
      await expect(owner.programmeAt(key, programme.start)).rejects.toBeInstanceOf(GuideFault);
    }
  });

  it("follows the provider's guide again once it answers a programme another did", async () => {
    const { owner, sourceId, key, reads } = await beside();
    expect((await owner.schedule(key, localDay(at))).guide).toBe("backup");
    expect(owner.programmeStatus(key, programme.start)).toBe(owner.status("backup"));
    reads.own = async () => ({
      kind: "ok",
      value: { guideId: "news.tv", rows: [programme], more: false },
    });
    expect(await owner.programmeAt(key, programme.start)).toEqual(programme);
    expect(owner.programmeStatus(key, programme.start)).toBe(owner.status(sourceId));
  });

  it.each(["fails", "is aborted"] as const)(
    "keeps following the provider's guide when reading another's older programme %s",
    async (how) => {
      const { owner, native, sourceId, key, reads } = await beside();
      const { detail } = (await owner.schedule(key, localDay(at))).programmes[0]!;
      reads.own = async () => ({
        kind: "ok",
        value: { guideId: "news.tv", rows: [programme], more: false },
      });
      await owner.programmeAt(key, programme.start);
      const answer = native.query;
      const abort = new AbortController();
      native.query = async () => {
        if (how === "is aborted") abort.abort();

        return { kind: "failed", error: "disk" };
      };

      const read = owner.programme(detail, { signal: abort.signal });

      if (how === "fails") await expect(read).rejects.toMatchObject({ problem: "disk" });
      else expect(await read).toBeNull();
      expect(owner.programmeStatus(key, programme.start)).toBe(owner.status(sourceId));

      native.query = answer;
      expect((await owner.programme(detail))?.title).toBe("Backup");
      expect(owner.programmeStatus(key, programme.start)).toBe(owner.status("backup"));
    },
  );

  it.each(["stays away", "returns"] as const)(
    "finds nothing, not a part, once the background overtakes a search between guides and the app %s",
    async (then) => {
      const { owner, native, key, sourceId } = await beside();
      const sport = { id: "2", key: `${sourceId}:2`, title: "Sport" };
      owner.setPart({
        subscriptionId: sourceId,
        byId: new Map([
          ["1", owner.channel(key)!],
          ["2", sport],
        ]),
        guideIds: new Map([
          ["1", ["news.tv"]],
          ["2", ["sport.tv"]],
        ]),
      });
      native.current = async (lease) => ({
        kind: "ok",
        value: { ids: [lease === "offline" ? "news.tv" : "sport.tv"] },
      });

      const answered = async (ids: readonly string[]) => ({
        kind: "ok" as const,
        value: { rows: ids.map((guideId) => ({ ...programme, guideId })) },
      });

      native.search = (_lease, _generation, _job, ids) => answered(ids);
      expect((await owner.search("news", [key, sport.key])).found).toHaveLength(2);

      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let asked = 0;
      native.search = async (_lease, _generation, _job, ids) => {
        if (++asked === 1) return answered(ids);
        reached.resolve();
        await release.promise;

        return { kind: "cancelled" };
      };

      const pending = owner.search("news", [key, sport.key]);
      await reached.promise;
      owner.background();

      if (then === "returns") owner.foreground();
      release.resolve();
      expect(await pending).toEqual({ found: [], unsearched: false });
    },
  );

  it("fails with the first guide's reason once no other lists the channel", async () => {
    const { owner, native, key, reads } = await beside();
    native.query = async (lease) =>
      lease === "offline"
        ? reads.own()
        : { kind: "ok", value: { guideId: null, rows: [], more: false } };
    await expect(owner.schedule(key, localDay(at))).rejects.toMatchObject({ problem: "disk" });
    await expect(owner.preview(key, "news.tv")).rejects.toMatchObject({ problem: "disk" });
    expect((await owner.listings([key])).has(key)).toBe(false);
  });

  it.each(["current", "search", "cancel"] as const)(
    "finds the other guides' programmes where a native %s rejects",
    async (call) => {
      const { owner, native, key, sourceId } = await beside();
      const news = owner.channel(key)!;
      const sport = { id: "2", key: `${sourceId}:2`, title: "Sport" };
      owner.setPart({
        subscriptionId: sourceId,
        byId: new Map([
          ["1", news],
          ["2", sport],
        ]),
        guideIds: new Map([
          ["1", ["news.tv"]],
          ["2", ["sport.tv"]],
        ]),
      });

      const reject = async () => {
        throw new Error("private native path");
      };

      native.current = async (lease) =>
        lease === "offline" && call === "current"
          ? reject()
          : { kind: "ok", value: { ids: [lease === "offline" ? "news.tv" : "sport.tv"] } };
      native.search = async (lease, _generation, _job, ids) => {
        if (lease === "offline" && call === "search") return reject();

        return {
          kind: "ok",
          value: {
            rows: ids.map((guideId) => ({
              guideId,
              start: programme.start,
              stop: programme.stop,
              title: guideId,
            })),
          },
        };
      };

      if (call === "cancel") native.cancel = reject;
      // Sport comes first, as nothing tells which guide answers a channel after a refusal.
      const { found, unsearched } = await owner.search("tv", [sport.key, key]);
      const titles = found.map((each) => each.programme.title);

      if (call === "cancel") {
        // Tidying up after an answer is no failure to read it.
        expect(titles).toEqual(["sport.tv", "news.tv"]);
        expect(unsearched).toBe(false);
      } else {
        expect(titles).toEqual(call === "search" ? ["sport.tv"] : []);
        expect(unsearched).toBe(true);
      }
    },
  );
});

it("keeps a programme's detail token when it is read by its start, as a day holds many", async () => {
  const { owner, sourceId, native, key } = await setup();
  owner.setPart({
    subscriptionId: sourceId,
    byId: new Map([["1", owner.channel(key)!]]),
    guideIds: new Map([["1", ["news.tv", "news.uk"]]]),
  });
  const many = Array.from({ length: 8191 }, (_, n) => ({ ...programme, start: at + n }));
  let rows = [programme];
  native.query = async () => ({ kind: "ok", value: { guideId: "news.tv", rows, more: false } });
  const { detail } = (await owner.schedule(key, localDay(at))).programmes[0]!;
  await owner.programmeAt(key, programme.start);
  // One token short of the 8192 the owner keeps, were the programme held twice.
  rows = many;
  await owner.schedule(key, localDay(at));
  rows = [programme];
  expect(await owner.programme(detail)).toEqual(programme);
});

it("counts a read the background overtook as stale, not failed, and says when it is awake", async () => {
  const { owner, control, key } = await setup();
  const held = Promise.withResolvers<Result<Query>>();
  control.query = () => held.promise;
  const day = owner.schedule(key, localDay(at));
  const listings = owner.listings([key]);
  const preview = owner.preview(key, "news.tv");
  const start = owner.programmeAt(key, programme.start);
  const heard = vi.fn();
  const stop = owner.awake.subscribe(heard);
  expect(owner.awake.get()).toBe(true);
  owner.background();
  expect(owner.awake.get()).toBe(false);
  owner.foreground();
  expect(owner.awake.get()).toBe(true);
  expect(heard).toHaveBeenCalledTimes(2);
  stop();
  held.resolve({ kind: "cancelled" });
  expect(await day).toEqual({ programmes: [], cursor: null });
  expect((await listings).get(key)).toEqual({ now: null, next: null });
  expect(await preview).toBeNull();
  expect(await start).toBeUndefined();
});

it("keeps a read begun between the two notices of one return to the foreground", async () => {
  const { owner, control, key } = await setup();
  const held = Promise.withResolvers<Result<Query>>();
  owner.background();
  owner.foreground();
  control.query = () => held.promise;
  const day = owner.schedule(key, localDay(at));
  owner.foreground();
  held.resolve({ kind: "ok", value: { guideId: "news.tv", rows: [programme], more: false } });
  expect((await day).programmes.map((each) => each.title)).toEqual(["News"]);
});

it("still says why a read failed when a repeated foreground notice came meanwhile", async () => {
  const { owner, control, key } = await setup();
  const held = Promise.withResolvers<Result<Query>>();
  control.query = () => held.promise;
  const day = owner.schedule(key, localDay(at));
  owner.foreground();
  held.resolve({ kind: "failed", error: "disk" });
  await expect(day).rejects.toMatchObject({ problem: "disk" });
});

it.each(["stays away", "returns"] as const)(
  "refuses an answer the background overtakes while it is tidied up, where the app %s",
  async (then) => {
    const { owner, native, key } = await setup();

    /** What `read` answers when the background comes after its native answer, before the last cleanup. */
    const overtaken = async <T>(read: () => Promise<T>) => {
      const tidying = Promise.withResolvers<void>();
      const tidied = Promise.withResolvers<void>();
      vi.spyOn(native, "cancel").mockImplementationOnce(() => {
        tidying.resolve();

        return tidied.promise;
      });
      const pending = read();
      await tidying.promise;
      owner.background();

      if (then === "returns") owner.foreground();
      tidied.resolve();
      const answer = await pending;
      owner.foreground();

      return answer;
    };

    expect(await overtaken(() => owner.schedule(key, localDay(at)))).toEqual({
      programmes: [],
      cursor: null,
    });
    expect((await overtaken(() => owner.listings([key]))).get(key)).toEqual({
      now: null,
      next: null,
    });
    expect(await overtaken(() => owner.preview(key, "news.tv"))).toBeNull();
    expect(await overtaken(() => owner.programmeAt(key, programme.start))).toBeUndefined();
    const { detail } = (await owner.schedule(key, localDay(at))).programmes[0]!;
    expect(await overtaken(() => owner.programme(detail))).toBeNull();
  },
);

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

      return reading === lists && ids.includes("news.tv")
        ? { kind: "ok", value: { guideId: "news.tv", rows: [], more: false } }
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
        downloading: readonly string[] = ["p", "backup"],
      ) {
        saved("p", "own");
        saved("backup", "backup");
        owner.setPart({
          subscriptionId: "p",
          byId: new Map([["1", { id: "1", key: "p:1", title: "News" }]]),
          guideIds: new Map([["1", ["news.tv"]]]),
        });
        owner.configure(new Map([["backup", sources.get("backup")]]), mapped);

        for (const id of ["p", "backup"]) {
          await owner.attach(id);

          if (downloading.includes(id)) await owner.refresh(id);
        }
      },
    };
  }

  it("throws where the first guide couldn't be opened, though a later one lists the channel", async () => {
    const { owner, native, sources, open } = guides("backup");
    sources.set("p", origin(failing)).set("backup", origin(failing));
    const attach = native.attach;
    native.attach = async (id, revision) => {
      if (id === "p") throw new Error("private native path");

      return attach(id, revision);
    };

    await open();
    await expect(owner.programmeAt("p:1", programme.start)).rejects.toMatchObject({
      problem: "unavailable",
    });
  });

  it("throws where the first guide expired and couldn't be downloaded, and knows nothing while it downloads", async () => {
    const { owner, sources, until, open } = guides("backup");
    let download = failing;
    sources
      .set(
        "p",
        origin(() => download()),
      )
      .set("backup", origin(failing));
    until.own = at - 1;
    await open();
    await expect(owner.programmeAt("p:1", programme.start)).rejects.toMatchObject({
      problem: "unavailable",
    });

    let answer = () => {};

    download = async () => {
      await new Promise<void>((resolve) => (answer = resolve));

      return failing();
    };

    const downloading = owner.refresh("p");
    expect(await owner.programmeAt("p:1", programme.start)).toBeUndefined();
    answer();
    await downloading;
  });

  it("knows nothing before the first guide opens, or once its login is replaced", async () => {
    const { owner, sources, open } = guides("backup");
    sources.set("backup", origin(failing));
    await open();
    expect(await owner.programmeAt("p:1", programme.start)).toBeUndefined();

    const replaced = guides("own");
    replaced.sources.set("p", origin(failing)).set("backup", origin(failing));
    await replaced.open(new Map(), []);
    expect(await replaced.owner.programmeAt("p:1", programme.start)).toBeNull();
    replaced.sources.set("p", origin(failing));
    expect(await replaced.owner.programmeAt("p:1", programme.start)).toBeUndefined();
  });

  it("passes over a subscription whose provider has no guide", async () => {
    const { owner, sources, open } = guides("backup");
    sources
      .set(
        "p",
        origin(async () => ({ kind: "none" })),
      )
      .set("backup", origin(failing));
    await open();
    expect(owner.status("p")).toMatchObject({ availability: "none", error: null });
    expect(await owner.programmeAt("p:1", programme.start)).toBeNull();
  });

  it("knows nothing while a guide its provider had none of downloads or opens again", async () => {
    const { owner, native, sources, open } = guides("backup");
    const none = async () => ({ kind: "none" }) as const;
    let download: () => ReturnType<typeof none> = none;
    sources
      .set(
        "p",
        origin(() => download()),
      )
      .set("backup", origin(failing));
    await open();
    expect(await owner.programmeAt("p:1", programme.start)).toBeNull();

    let answer = () => {};

    download = async () => {
      await new Promise<void>((resolve) => (answer = resolve));

      return none();
    };

    const downloading = owner.refresh("p");
    expect(owner.status("p")).toMatchObject({ availability: "none", activity: "loading" });
    expect(await owner.programmeAt("p:1", programme.start)).toBeUndefined();
    answer();
    await downloading;
    expect(await owner.programmeAt("p:1", programme.start)).toBeNull();

    const attach = native.attach;
    let opened = () => {};

    native.attach = async (id, revision) => {
      await new Promise<void>((resolve) => (opened = resolve));

      return attach(id, revision);
    };

    sources.set("p", origin(failing));
    const opening = owner.attach("p");
    expect(owner.status("p")).toMatchObject({ availability: "none", activity: "idle" });
    expect(await owner.programmeAt("p:1", programme.start)).toBeUndefined();
    opened();
    await opening;
    await owner.refresh("p");
  });

  it("stops at a failed guide before reading a mapped channel by its own ids", async () => {
    const { owner, sources, until, open } = guides("own");
    sources.set("p", origin(failing)).set("backup", origin(failing));
    until.backup = at - 1;
    await open(new Map([["p:1", "mapped.tv"]]));
    await expect(owner.programmeAt("p:1", programme.start)).rejects.toMatchObject({
      problem: "unavailable",
    });
  });
});
