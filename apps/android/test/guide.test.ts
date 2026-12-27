import { describe, expect, it, vi } from "vitest";

vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));

import { createGuide, localDay, type GuideOrigin } from "../src/guide/guide.ts";
import { ingest } from "@mrstreamer/mobile/guide/native";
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
    "keeps Retry and automatic refresh working after forget fails (%s) on an authoritative none",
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

      const forget = vi.spyOn(native, "forget");

      if (failure === "false") forget.mockResolvedValueOnce(false);
      else forget.mockRejectedValueOnce(new Error("io"));

      const owner = createGuide(
        () => native,
        () => clock,
        () => source,
      );

      await owner.attach("source");
      await owner.refresh("source");
      expect(owner.status("source")).toMatchObject({
        availability: "available",
        activity: "idle",
        fetchedAt: at,
        error: "disk",
      });

      // Explicit Retry must not fail with "busy" on a revoked lease.
      await owner.refresh("source");
      expect(owner.status("source")).toMatchObject({
        availability: "none",
        activity: "idle",
        fetchedAt: null,
        error: null,
      });

      // Automatic refresh after backoff also recovers when forget fails once.
      const stale = at - 7 * 3600_000;
      control.activations.set("stale-source", {
        lease: "stale-old",
        generation: { id: "stale-good", fetchedAt: stale, until: at + 86400_000 },
      });

      if (failure === "false") forget.mockResolvedValueOnce(false);
      else forget.mockRejectedValueOnce(new Error("io"));

      await owner.attach("stale-source");
      await vi.waitFor(() =>
        expect(owner.status("stale-source")).toMatchObject({
          availability: "available",
          activity: "idle",
          fetchedAt: stale,
          error: "disk",
        }),
      );

      clock += 15 * 60_000;
      owner.foreground();
      await vi.waitFor(() =>
        expect(owner.status("stale-source")).toMatchObject({
          availability: "none",
          activity: "idle",
          fetchedAt: null,
          error: null,
        }),
      );
    },
  );
  it("drops the revoked lease if re-attach also fails after forget fails on an authoritative none", async () => {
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
    vi.spyOn(native, "forget").mockResolvedValueOnce(false);
    vi.spyOn(native, "attach").mockRejectedValueOnce(new Error("disk"));

    await owner.refresh("source");
    expect(owner.status("source")).toMatchObject({
      availability: "unknown",
      activity: "idle",
      fetchedAt: null,
      error: "disk",
    });

    await owner.refresh("source");
    expect(owner.status("source")).toMatchObject({
      availability: "none",
      activity: "idle",
      fetchedAt: null,
      error: null,
    });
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

it("distinguishes an authoritative missing programme from an unknown channel", async () => {
  const { owner, control, key } = await setup();
  control.query = async () => ({ kind: "ok", value: { guideId: null, rows: [], more: false } });
  expect(await owner.programmeAt(key, programme.start)).toBeNull();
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
  expect(await owner.preview(key, "news.tv")).toBe("failed");
});
