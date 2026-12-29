// Recording schedules and rules through the real main runtime, on a clock the test sets.
import { type as arkType } from "arktype";
import { existsSync } from "node:fs";
import { createServer, ServerResponse } from "node:http";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import * as fs from "node:fs/promises";
import type { Writable } from "node:stream";
import type { RecordingPlan } from "@mrstreamer/contracts/recordings";
import { Guide } from "@mrstreamer/core/guide/service";
import { Failed } from "@mrstreamer/core/failure";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Deferred, Effect, Fiber, Layer, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { occurrences } from "../src/main/recordings/schedules.ts";
import { readRecordings } from "../src/main/recordings/store.ts";
import { mainLayer } from "../src/main/runtime.ts";
import { Library } from "../src/main/services/library.ts";
import { PlaybackCoordination } from "../src/main/services/playback-coordination.ts";
import { Recordings } from "../src/main/services/recordings.ts";
import { Subscriptions } from "../src/main/services/subscription.ts";
import {
  fakeGuide,
  fixture,
  liveStreams,
  xmltvTime,
  type FakeProviderOptions,
} from "./fake-provider.ts";
import {
  collect,
  demoLogin,
  fakeProvider,
  promised,
  runtimeFor,
  tempDir,
  testConfig,
  testSecrets,
} from "./support.ts";
import {
  hasTools,
  TRACKS,
  app,
  connected,
  until,
  written,
  atOnce,
  allClosed,
  GUIDED,
  MINUTE,
  DAY,
  reading,
} from "./recordings-app.ts";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
}));

/** Ten past seven in the evening, UTC: the fake guide's half-hour programmes start at :00 and :30. */
const TEN_PAST = Date.UTC(2026, 9, 30, 19, 10);
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

describe.skipIf(!hasTools)("recording schedules", () => {
  /** A connected app whose clock the test sets, at `TEN_PAST`, with the guide read. */
  async function scheduling(options: FakeProviderOptions = {}) {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(TEN_PAST);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    // The channels a test names and one of each other group: a short guide to read, not 1.2 MB.
    const started = await connected({ channels: 30, ...options });
    await started.guide.refresh(started.subscriptionId);

    const listing = async () => {
      const own = started.channel(GUIDED);
      const listed = (await started.guide.listings([own]))[`${own.subscriptionId}:${own.id}`];

      if (!listed?.now || !listed.next) throw new Error("No guide");

      return { now: listed.now, next: listed.next };
    };

    const programmePlan = (
      programme: { start: number; stop: number; title: string },
      padding = { before: 0, after: 0 },
    ): RecordingPlan => ({
      kind: "programme",
      channel: started.channel(GUIDED),
      start: programme.start,
      stop: programme.stop,
      title: programme.title,
      padding,
    });

    /** The clock moves to `time`, and the app checks, as when the computer wakes. */
    const clockTo = async (time: number) => {
      vi.setSystemTime(time);
      await started.recordings.check();
    };

    return { ...started, listing, programmePlan, clockTo };
  }

  /** A "Sibling" slot schedule on `channel` from `at` for `minutes`, unpadded, every day. */
  const siblingAt = (
    channel: RecordingPlan["channel"],
    at: Date,
    minutes: number,
  ): RecordingPlan => ({
    kind: "slot",
    channel,
    days: EVERY_DAY,
    at: at.getHours() * 60 + at.getMinutes(),
    minutes,
    title: "Sibling",
    padding: { before: 0, after: 0 },
  });

  /** Holds the first capture's folder creation under `dataDir` until `release`, the test's end at the latest. */
  function holdFirstCapture(dataDir: string) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const make = fs.mkdir;
    let held = false;

    const opening = vi.spyOn(fs, "mkdir").mockImplementation(async (path, options) => {
      if (!held && String(path).startsWith(join(dataDir, "recordings") + sep)) {
        held = true;
        entered.resolve();
        await release.promise;
      }

      return make(path, options);
    });

    onTestFinished(() => {
      release.resolve();
      opening.mockRestore();
    });

    return { entered, release };
  }

  // Two app starts and a hundred schedules, every step awaited: no wait to shorten, only work that
  // slows with the CPU the parallel suite leaves it.
  it("rule safety: old missed airings release queue budget after a long absence", async () => {
    const { provider, guide, subscriptionId, channel, recordings, quit, dataDir } =
      await scheduling();

    const id = provider.catalogue.channels.find((each) => each.name === GUIDED)!.guideId!;

    const xml = (base: number) =>
      `<tv><channel id="${id}"><display-name>Test</display-name></channel>${Array.from(
        { length: 100 },
        (_, i) => {
          const start = base + (i + 1) * MINUTE;

          return `<programme channel="${id}" start="${xmltvTime(start)}" stop="${xmltvTime(start + MINUTE)}"><title>R2 title</title></programme>`;
        },
      ).join("")}</tv>`;

    provider.serveGuide(xml(TEN_PAST));
    await guide.refresh(subscriptionId);
    await recordings.saveRule({
      title: "R2 title",
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });
    await recordings.check();
    expect(await recordings.schedules()).toHaveLength(100);
    await quit();
    const now = TEN_PAST + 10 * 24 * 60 * MINUTE;
    vi.setSystemTime(now);
    provider.serveGuide(xml(now));
    const again = await app(dataDir);
    onTestFinished(again.quit);
    await again.library.refresh(subscriptionId);
    await again.guide.refresh(subscriptionId);

    for (let i = 0; i < 3; i++) await again.recordings.check();

    const preview = await again.recordings.previewRule({
      title: "R2 title",
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });

    expect(preview.matches).toHaveLength(100);
    const planned = await again.recordings.schedules();
    expect(planned).toHaveLength(100);
  }, 30_000);

  // A hundred schedules, a second provider's guide and a subscription's removal, every step awaited:
  // as above, only work that slows with the CPU the parallel suite leaves it.
  it("rule safety: removed busy subscription releases the shared queue", async () => {
    const {
      provider,
      guide,
      subscriptionId,
      channel,
      recordings,
      roster,
      subscriptions,
      library,
      listing,
    } = await scheduling();

    const { next } = await listing();
    const id = provider.catalogue.channels.find((each) => each.name === GUIDED)!.guideId!;
    provider.serveGuide(
      `<tv><channel id="${id}"><display-name>Test</display-name></channel>${Array.from(
        { length: 100 },
        (_, i) => {
          const start = TEN_PAST + (i + 1) * MINUTE;

          return `<programme channel="${id}" start="${xmltvTime(start)}" stop="${xmltvTime(start + MINUTE)}"><title>Fill</title></programme>`;
        },
      ).join("")}</tv>`,
    );
    await guide.refresh(subscriptionId);
    await recordings.saveRule({
      title: "Fill",
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });
    await recordings.check();
    expect(await recordings.schedules()).toHaveLength(100);

    const second = await fakeProvider({
      channels: 30,
      live: true,
      maxConnections: 1,
      slotReleaseMs: 0,
    });

    const added = await subscriptions.add(demoLogin(second));
    await library.refresh(added.id);
    await guide.refresh(added.id);
    await roster.remove(subscriptionId, false);
    await recordings.saveRule({
      title: next.title,
      channels: [{ subscriptionId: added.id, id: channel(GUIDED).id }],
      padding: { before: 0, after: 0 },
    });
    await recordings.check();
    await recordings.check();
    const all = await recordings.schedules();
    expect(all.length).toBeGreaterThan(0);
    expect(all.every((each) => each.plan.channel.subscriptionId === added.id)).toBe(true);
    expect((await recordings.rules())[0]?.error).toBe(
      "This rule's subscription is no longer there.",
    );
  }, 30_000);
  it("rule safety: global XMLTV supplies a subscription without its own guide", async () => {
    const { provider, guide, subscriptions, library, recordings, channel } = await scheduling();
    const source = await guide.addSource(`${provider.url}/xmltv.php?username=demo&password=demo`);
    await guide.refreshSource(source.id);
    const second = await fakeProvider({ channels: 30, live: true });
    second.serveGuide(503);
    const { id } = await subscriptions.add(demoLogin(second));
    await library.refresh(id);
    await expect(guide.refresh(id)).rejects.toMatchObject({
      error: { kind: "provider-error", status: 503 },
    });
    const own = { subscriptionId: id, id: channel(GUIDED).id };
    const listed = (await guide.listings([own]))[`${id}:${own.id}`]!;

    if (!listed.next) throw new Error("No next programme from global XMLTV");
    const status = (await guide.status()).find((each) => each.subscriptionId === id)!;
    expect(status.availability).not.toBe("available");
    expect(status.supplied.some((each) => each.source?.id === source.id)).toBe(true);
    const plan = { title: listed.next.title, channels: [own], padding: { before: 0, after: 0 } };
    expect((await recordings.previewRule(plan)).matches.length).toBeGreaterThan(0);
    await recordings.saveRule(plan);
    await recordings.check();
    expect(
      (await recordings.schedules()).some((each) => each.plan.channel.subscriptionId === id),
    ).toBe(true);
  });
  it("rule safety: cancellation stays settled through consecutive overlapping shifts", async () => {
    const { provider, guide, subscriptionId, channel, recordings, listing } = await scheduling();
    const { next } = await listing();
    const guideId = provider.catalogue.channels.find((each) => each.name === GUIDED)!.guideId!;
    const xml = `<tv><channel id="${guideId}"><display-name>Test</display-name></channel><programme channel="${guideId}" start="${xmltvTime(next.start)}" stop="${xmltvTime(next.stop)}"><title>${next.title}</title><episode-num system="xmltv_ns">0.1.</episode-num></programme></tv>`;
    provider.serveGuide(xml);
    await guide.refresh(subscriptionId);
    await recordings.saveRule({
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });
    await recordings.check();
    const [made] = await recordings.schedules();
    await recordings.cancel(made!.id);

    for (const offset of [0.6, 1.2].map((factor) =>
      Math.floor((next.stop - next.start) * factor),
    )) {
      provider.serveGuide(
        xml.replace(
          `start="${xmltvTime(next.start)}" stop="${xmltvTime(next.stop)}"`,
          `start="${xmltvTime(next.start + offset)}" stop="${xmltvTime(next.stop + offset)}"`,
        ),
      );
      await guide.refresh(subscriptionId);
      await recordings.check();
      expect(await recordings.schedules()).toEqual([]);
    }
  });
  it("rule safety: retained work reserves the global queue before new matches", async () => {
    const { provider, guide, subscriptionId, channel, recordings } = await scheduling();
    const id = provider.catalogue.channels.find((each) => each.name === GUIDED)!.guideId!;

    const xml = (a: boolean) =>
      `<tv><channel id="${id}"><display-name>Test</display-name></channel>${Array.from(
        { length: a ? 200 : 100 },
        (_, i) => {
          const start = TEN_PAST + (i + 1) * MINUTE;

          return `<programme channel="${id}" start="${xmltvTime(start)}" stop="${xmltvTime(start + MINUTE)}"><title>${i < 100 ? "Review B" : "Review A"}</title></programme>`;
        },
      ).join("")}</tv>`;

    provider.serveGuide(xml(false));
    await guide.refresh(subscriptionId);

    const plan = (title: string) => ({
      title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });

    const first = await recordings.saveRule(plan("Review A"));
    await recordings.saveRule(plan("Review B"));
    await recordings.check();
    expect(await recordings.schedules()).toHaveLength(100);
    provider.serveGuide(xml(true));
    await guide.refresh(subscriptionId);
    await recordings.check();
    expect((await recordings.schedules()).length).toBeLessThanOrEqual(100);
    await recordings.saveRule(plan("Review A"), first.id);
    await recordings.check();
    expect((await recordings.rules())[0]?.id).toBe(first.id);
    expect(await recordings.schedules()).toHaveLength(100);
  });
  it("rule safety: archived matches never hide current or future airings", async () => {
    const { provider, guide, subscriptionId, channel, recordings } = await scheduling();
    const id = provider.catalogue.channels.find((each) => each.name === GUIDED)!.guideId!;

    const programmes = Array.from({ length: 102 }, (_, i) => {
      const start = TEN_PAST + (i - 100) * 30 * MINUTE - 15 * MINUTE;

      return `<programme channel="${id}" start="${xmltvTime(start)}" stop="${xmltvTime(start + 30 * MINUTE)}"><title>Review series</title></programme>`;
    }).join("");

    provider.serveGuide(
      `<tv><channel id="${id}"><display-name>Test</display-name></channel>${programmes}</tv>`,
    );
    await guide.refresh(subscriptionId);

    const preview = await recordings.previewRule({
      title: "Review series",
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });

    expect(preview.matches).toHaveLength(2);
    expect(preview.matches[0]?.plan.start).toBe(TEN_PAST - 15 * MINUTE);
    await recordings.saveRule({
      title: "Review series",
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });
    await recordings.check();
    expect(
      (await recordings.schedules()).some(
        (each) => each.plan.kind === "programme" && each.plan.start === TEN_PAST - 15 * MINUTE,
      ),
    ).toBe(true);
  });
  it("rule safety: removed subscriptions never block healthy rules", async () => {
    const {
      subscriptionId,
      recordings,
      roster,
      listing,
      channel,
      subscriptions,
      library,
      guide,
      clockTo,
    } = await scheduling();

    const { next } = await listing();

    const plan = {
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    };

    await recordings.saveRule(plan);

    const second = await fakeProvider({
      channels: 30,
      live: true,
      maxConnections: 1,
      slotReleaseMs: 0,
    });

    const { id } = await subscriptions.add(demoLogin(second));
    await library.refresh(id);
    await guide.refresh(id);
    await recordings.saveRule({
      ...plan,
      channels: [{ subscriptionId: id, id: channel(GUIDED).id }],
    });
    await recordings.check();
    await roster.remove(subscriptionId, false);
    await clockTo(next.start);
    const made = await until(recordings.list, (list) => list.length > 0, 1000);
    expect(made).toHaveLength(1);
    expect(second.streamRequests()).toBe(1);
    expect((await recordings.rules())[0]?.error).toBe(
      "This rule's subscription is no longer there.",
    );
  });
  it.each(["cancelled", "deleted", "recording"] as const)(
    "rule safety: identity-less %s airings survive chained shifts and restart without revival",
    async (state) => {
      const {
        provider,
        guide,
        subscriptionId,
        channel,
        recordings,
        listing,
        clockTo,
        dataDir,
        quit,
      } = await scheduling({ maxConnections: 2 });

      const { next } = await listing();
      const guideId = provider.catalogue.channels.find((each) => each.name === GUIDED)!.guideId!;

      const xml = (offset: number) =>
        `<tv><channel id="${guideId}"><display-name>Test</display-name></channel><programme channel="${guideId}" start="${xmltvTime(next.start + offset)}" stop="${xmltvTime(next.stop + offset)}"><title>${next.title}</title></programme></tv>`;

      provider.serveGuide(xml(0));
      await guide.refresh(subscriptionId);
      await recordings.saveRule({
        title: next.title,
        channels: [channel(GUIDED)],
        padding: { before: 0, after: 0 },
      });
      await recordings.check();
      const [schedule] = await recordings.schedules();

      if (state === "cancelled") await recordings.cancel(schedule!.id);
      else {
        await clockTo(next.start);

        const [record] = await until(
          recordings.list,
          (list) => list[0]?.status.kind === "recording",
        );

        if (state === "deleted") {
          await recordings.stop(record!.id);
          await recordings.remove(record!.id);
        }
      }

      for (const offset of [0.6, 1.2].map((factor) =>
        Math.floor((next.stop - next.start) * factor),
      )) {
        provider.serveGuide(xml(offset));
        await guide.refresh(subscriptionId);
        await recordings.check();
        expect((await recordings.schedules()).filter((each) => each.id !== schedule!.id)).toEqual(
          [],
        );
        expect(provider.streamRequests()).toBe(state === "cancelled" ? 0 : 1);
      }

      if (state === "recording") {
        const [record] = await recordings.list();
        await recordings.stop(record!.id);
        await recordings.remove(record!.id);
      }

      await quit();
      const again = await app(dataDir);
      onTestFinished(again.quit);
      await again.library.refresh(subscriptionId);
      await again.guide.refresh(subscriptionId);
      await again.recordings.check();
      expect(await again.recordings.schedules()).toEqual([]);
      expect(provider.streamRequests()).toBe(state === "cancelled" ? 0 : 1);
    },
  );

  it("rule safety: retains a missed airing through restart and lists it as Missed", async () => {
    const { recordings, listing, channel, quit, dataDir, subscriptionId } = await scheduling();
    const { next } = await listing();
    await recordings.saveRule({
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });
    await recordings.check();
    await quit();
    vi.setSystemTime(next.stop + MINUTE);
    const again = await app(dataDir);
    onTestFinished(again.quit);
    await again.library.refresh(subscriptionId);
    await again.guide.refresh(subscriptionId);
    await again.recordings.check();
    expect(await again.recordings.list()).toMatchObject([
      { title: next.title, status: { kind: "missed" } },
    ]);
  });

  it("rechecks capacity without duplicating pending work or preempting active captures", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(TEN_PAST);
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const provider = await fakeProvider({
      channels: 30,
      live: true,
      maxConnections: 2,
      slotReleaseMs: 0,
    });

    let limit = 1;

    const host = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", provider.url);

      if (url.pathname !== "/player_api.php" || url.searchParams.has("action")) {
        response.writeHead(307, { Location: url.href }).end();

        return;
      }

      const answer = (await (await fetch(url)).json()) as { user_info: object };
      response.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          ...answer,
          user_info: { ...answer.user_info, max_connections: String(limit) },
        }),
      );
    });

    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      host.closeAllConnections();
      host.close();
    });
    const address = host.address();

    if (!address || arkType.keywords.string.root.allows(address)) throw new Error("No address");
    const dataDir = await tempDir();
    const { recordings, subscriptions, library, guide, quit } = await app(dataDir);

    const { id: subscriptionId } = await subscriptions.add({
      ...demoLogin(provider),
      server: `http://127.0.0.1:${address.port}`,
    });

    await library.refresh(subscriptionId);
    await guide.refresh(subscriptionId);

    const channel = (name: string) => ({
      subscriptionId,
      id: String(provider.catalogue.channels.find((each) => each.name === name)!.streamId),
    });

    const own = channel(GUIDED);
    const next = (await guide.listings([own]))[`${subscriptionId}:${own.id}`]?.next;

    if (!next) throw new Error("No guide");

    const plan = {
      title: next.title,
      channels: [own],
      priority: 90,
      padding: { before: 0, after: 0 },
    };

    const rule = await recordings.saveRule(plan);
    await recordings.check();
    const generated = (await recordings.schedules()).find((each) => each.rule === rule.id);
    await recordings.saveRule({ ...plan, priority: 95 }, rule.id);
    await recordings.check();
    expect((await recordings.schedules()).find((each) => each.rule === rule.id)?.id).toBe(
      generated?.id,
    );

    const at = new Date(next.start);

    const other = await recordings.schedule({
      kind: "slot",
      channel: channel(TRACKS),
      title: "Other",
      days: EVERY_DAY,
      at: at.getHours() * 60 + at.getMinutes(),
      minutes: (next.stop - next.start) / MINUTE,
      padding: plan.padding,
    });

    expect((await recordings.schedules()).find((each) => each.id === other.id)?.status.kind).toBe(
      "conflict",
    );
    limit = 2;
    await subscriptions.recheck(subscriptionId);
    await recordings.check();
    expect((await recordings.schedules()).find((each) => each.id === other.id)?.status.kind).toBe(
      "planned",
    );
    vi.setSystemTime(next.start);
    await recordings.check();

    const captured = await until(
      recordings.list,
      (list) => list.filter((each) => each.status.kind === "recording").length === 2,
    );

    expect(captured).toHaveLength(2);
    limit = 1;
    await subscriptions.recheck(subscriptionId);
    await recordings.check();
    await guide.refresh(subscriptionId);
    await recordings.check();
    expect((await recordings.list()).map((each) => each.id).sort()).toEqual(
      captured.map((each) => each.id).sort(),
    );
    expect((await recordings.list()).every((each) => each.status.kind === "recording")).toBe(true);
    await quit();
    const restarted = await app(dataDir);
    expect(
      (await restarted.recordings.rules()).find((each) => each.id === rule.id)?.plan.priority,
    ).toBe(95);
    await restarted.quit();
  });

  it.each([1, 2])(
    "forecasts padding against %i provider connections and shares same-channel schedules",
    async (limit) => {
      const { recordings, listing, programmePlan, channel } = await scheduling({
        maxConnections: limit,
      });

      const { next } = await listing();
      const before = new Date(next.start - 5 * MINUTE);

      const other = await recordings.schedule({
        kind: "slot",
        channel: channel(TRACKS),
        days: EVERY_DAY,
        at: before.getHours() * 60 + before.getMinutes(),
        minutes: 6,
        title: "Earlier slot",
        padding: { before: 0, after: 0 },
      });

      const plan = {
        title: next.title,
        channels: [channel(GUIDED)],
        priority: 100,
        padding: { before: 2, after: 5 },
      };

      expect((await recordings.previewRule(plan)).matches[0]?.capacity).toMatchObject({
        kind: limit === 1 ? "partial" : "available",
        start: limit === 1 ? next.start + MINUTE : next.start - 2 * MINUTE,
      });
      await recordings.cancel(other.id);
      await recordings.schedule(programmePlan(next, { before: 2, after: 5 }));
      expect((await recordings.previewRule(plan)).matches[0]?.capacity?.kind).toBe("available");
    },
  );

  it("keeps next-day conflicts after both current repeat recordings were stopped", async () => {
    const { recordings, listing, channel } = await scheduling();
    const { now } = await listing();
    const at = new Date(now.start);

    const plan = {
      kind: "slot" as const,
      channel: channel(GUIDED),
      title: "Repeat",
      days: EVERY_DAY,
      at: at.getHours() * 60 + at.getMinutes(),
      minutes: 30,
      padding: { before: 0, after: 0 },
    };

    for (const source of [GUIDED, TRACKS]) {
      await recordings.schedule({ ...plan, channel: channel(source) });

      const recording = await until(recordings.list, (list) =>
        list.some((each) => each.status.kind === "recording"),
      );

      const active = recording.find((each) => each.status.kind === "recording");

      if (!active) throw new Error("No active repeat");
      await recordings.stop(active.id);
    }

    await recordings.check();
    const rows = await recordings.schedules();

    expect(rows.every((row) => row.next!.start > now.stop)).toBe(true);
    expect(rows.map((row) => row.status.kind).sort()).toEqual(["conflict", "planned"]);
  });

  it.each([10_000, 10_001])(
    "shares a playing unmapped playlist source with %i groups without inspection or downloads",
    async (count) => {
      const provider = await fakeProvider({ channels: 30, live: true, slotReleaseMs: 0 });
      const target = provider.catalogue.channels.find((each) => each.name === TRACKS)!;

      const body =
        "#EXTM3U\n" +
        Array.from(
          { length: count },
          (_, i) =>
            `#EXTINF:-1 tvg-id="entry-${i}" group-title="Group ${i}",Entry ${i}\n${provider.url}/live/demo/demo/${target.streamId}.ts\n`,
        ).join("");

      let reads = 0;

      const host = createServer((_request, response) => {
        reads++;
        response.writeHead(200, { "Content-Type": "audio/x-mpegurl" }).end(body);
      });

      await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
      onTestFinished(() => {
        host.closeAllConnections();
        host.close();
      });
      const address = host.address();

      if (!address || arkType.keywords.string.root.allows(address)) throw new Error("No address");
      const runtime = await app(await tempDir());

      const { id: subscriptionId } = await runtime.subscriptions.add({
        server: `http://127.0.0.1:${address.port}/playlist.m3u`,
        username: "",
        password: "",
      });

      await runtime.library.refresh(subscriptionId);
      const channel = { subscriptionId, id: "entry-0" };
      const watching = await runtime.playback.open(channel, ["h264", "aac"]);
      await reading(await fetch(watching.url)).next(16 * 1024);
      const baseline = reads;
      const later = new Date(Date.now() + 60 * MINUTE);

      const saved = await runtime.recordings.schedule({
        kind: "slot",
        channel,
        title: "Same source",
        days: EVERY_DAY,
        at: later.getHours() * 60 + later.getMinutes(),
        minutes: 30,
        padding: { before: 0, after: 0 },
      });

      expect(
        (await runtime.recordings.schedules()).find((each) => each.id === saved.id)?.status.kind,
      ).toBe("planned");
      expect((await runtime.recordings.start(channel, Date.now() + MINUTE, {})).kind).toBe(
        "started",
      );
      expect(reads).toBe(baseline);
      await runtime.playback.close(watching.sessionId);
    },
  );

  it("lists schedules when an active playlist no longer resolves a pending channel", async () => {
    const provider = await fakeProvider({ channels: 30, live: true, slotReleaseMs: 0 });

    const entry = (name: string) => {
      const channel = provider.catalogue.channels.find((each) => each.name === name)!;

      return `#EXTINF:-1,${name}\n${provider.url}/live/demo/demo/${channel.streamId}.ts\n`;
    };

    let playlist = `#EXTM3U\n${entry(TRACKS)}${entry(GUIDED)}`;

    let playlistReads = 0;

    const host = createServer((_request, response) => {
      playlistReads++;
      response.writeHead(200, { "Content-Type": "audio/x-mpegurl" }).end(playlist);
    });

    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      host.closeAllConnections();
      host.close();
    });
    const address = host.address();

    if (!address || arkType.keywords.string.root.allows(address)) throw new Error("No address");
    const dataDir = await tempDir();
    const before = await app(dataDir);

    const { id: subscriptionId } = await before.subscriptions.add({
      server: `http://127.0.0.1:${address.port}/playlist.m3u`,
      username: "",
      password: "",
    });

    await before.library.refresh(subscriptionId);

    const channels = await until(
      () => before.library.channels({}),
      (all) => all.length === 2,
    );

    const channel = (name: string) => ({
      subscriptionId,
      id: channels.find((each) => each.id === name)!.id,
    });

    const saved = await before.recordings.schedule({
      kind: "programme",
      channel: channel(GUIDED),
      title: "Pending",
      start: Date.now() + MINUTE,
      stop: Date.now() + 10 * MINUTE,
      padding: { before: 0, after: 0 },
    });

    await before.quit();
    playlist = `#EXTM3U\n${entry(TRACKS)}`;
    const after = await app(dataDir);

    onTestFinished(after.quit);
    await after.library.channels({});
    await after.playback.open(channel(TRACKS), ["h264", "aac"]);
    expect((await after.recordings.schedules()).map((row) => row.id)).toContain(saved.id);
    const reads = playlistReads;

    for (let i = 0; i < 3; i++) {
      await after.recordings.check();
      expect((await after.recordings.schedules()).map((row) => row.id)).toContain(saved.id);
    }

    expect(playlistReads).toBe(reads);
  });

  it.each([0, 100])(
    "does not forecast a cancelled edited airing at priority %s",
    async (priority) => {
      const { recordings, listing, channel } = await scheduling();
      const { next } = await listing();

      const plan = {
        title: next.title,
        channels: [channel(GUIDED)],
        priority,
        padding: { before: 0, after: 0 },
      };

      const rule = await recordings.saveRule(plan);
      await recordings.check();
      const [airing] = await recordings.schedules();
      await recordings.cancel(airing!.id);

      const other = await recordings.schedule({
        kind: "programme",
        channel: channel(TRACKS),
        title: "Other",
        start: next.start,
        stop: next.stop,
        padding: plan.padding,
      });

      expect((await recordings.previewRule(plan)).matches[0]?.capacity).toBeDefined();
      const edited = await recordings.previewRule(plan, rule.id);
      expect(edited.matches).toHaveLength(1);
      expect(edited.matches[0]?.capacity).toBeUndefined();
      await recordings.saveRule(plan, rule.id);
      await recordings.check();
      expect((await recordings.schedules()).map((each) => each.id)).toEqual([other.id]);
    },
  );

  it("suppresses an ambiguous overlapping edited airing just as reconciliation does", async () => {
    const { provider, guide, subscriptionId, recordings, listing, channel } = await scheduling();
    const { next } = await listing();
    const guideId = provider.catalogue.channels.find((each) => each.name === GUIDED)!.guideId!;

    const xml = (offsets: number[]) =>
      `<tv><channel id="${guideId}"><display-name>Test</display-name></channel>${offsets.map((offset) => `<programme channel="${guideId}" start="${xmltvTime(next.start + offset)}" stop="${xmltvTime(next.stop + offset)}"><title>${next.title}</title></programme>`).join("")}</tv>`;

    provider.serveGuide(xml([0, 5 * MINUTE]));
    await guide.refresh(subscriptionId);

    const plan = {
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    };

    const rule = await recordings.saveRule(plan);
    await recordings.check();
    const airings = await recordings.schedules();
    expect(airings).toHaveLength(2);

    for (const airing of airings) await recordings.cancel(airing.id);
    provider.serveGuide(xml([2 * MINUTE]));
    await guide.refresh(subscriptionId);
    await recordings.check();

    expect((await recordings.previewRule(plan)).matches[0]?.capacity).toBeDefined();
    const edited = await recordings.previewRule(plan, rule.id);
    expect(edited.matches.some((match) => match.plan.start === next.start + 2 * MINUTE)).toBe(true);
    expect(edited.matches.every((match) => match.capacity === undefined)).toBe(true);
    await recordings.saveRule(plan, rule.id);
    await recordings.check();
    expect(await recordings.schedules()).toEqual([]);
  });

  it("publishes empty schedule snapshots when Watch opens and closes for an unchanged preview", async () => {
    const { recordings, runtime, playback, listing, channel } = await scheduling();
    const { next } = await listing();

    const plan = {
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    };

    await recordings.check();
    const events = await collect(runtime, recordings.scheduleChanges);
    expect((await recordings.previewRule(plan)).matches[0]?.capacity?.kind).toBe("available");
    const watching = await playback.open(channel(TRACKS), ["h264", "aac"]);
    await until(
      async () => events.length,
      (length) => length > 0,
    );
    expect(events.at(-1)).toEqual([]);
    expect((await recordings.previewRule(plan)).matches[0]?.capacity?.kind).toBe("missed");
    const opened = events.length;
    await playback.close(watching.sessionId);
    await until(
      async () => events.length,
      (length) => length > opened,
    );
    expect(events.at(-1)).toEqual([]);
    expect((await recordings.previewRule(plan)).matches[0]?.capacity?.kind).toBe("available");
  });

  it("refreshes an observed new-rule preview when a real download starts and pauses with no saved inventory", async () => {
    const { recordings, runtime, downloads, onDemand, provider, subscriptionId, listing, channel } =
      await scheduling();

    const { next } = await listing();

    const plan = {
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    };

    await onDemand.refresh(subscriptionId);

    const film = provider.titles.movies.find((each) =>
      each.name.startsWith("TEST | Two sound tracks and subtitles"),
    )!;

    provider.stallMovieFile(film.id, 200_000, 60_000);
    await recordings.check();
    expect(await recordings.rules()).toEqual([]);
    expect(await recordings.schedules()).toEqual([]);
    expect((await recordings.previewRule(plan)).matches[0]?.capacity?.kind).toBe("available");

    await runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scheduleChanged = yield* Stream.toPull(recordings.scheduleChanges);
          const downloadChanged = yield* Stream.toPull(downloads.changes);
          const acquired = yield* Effect.forkScoped(scheduleChanged, { startImmediately: true });

          const queued = yield* Effect.promise(() =>
            downloads.add({ kind: "movie", subscriptionId, id: String(film.id) }),
          );

          yield* Effect.addFinalizer(() => Effect.promise(() => downloads.pause(queued.id)));

          // Observe the real transfer, then refresh the unchanged preview only on its public event.
          for (;;) {
            const lists = yield* downloadChanged;

            if (
              lists.some((list) =>
                list.items.some(
                  (item) => item.id === queued.id && item.status.kind === "transferring",
                ),
              )
            )
              break;
          }

          expect(yield* Fiber.join(acquired).pipe(Effect.timeout("1500 millis"))).toEqual([[]]);
          expect(
            (yield* Effect.promise(() => recordings.previewRule(plan))).matches[0]?.capacity,
          ).toMatchObject({ kind: "missed", holders: [{ kind: "download" }] });

          const released = yield* Effect.forkScoped(scheduleChanged, { startImmediately: true });
          yield* Effect.promise(() => downloads.pause(queued.id));
          expect(yield* Fiber.join(released).pipe(Effect.timeout("1500 millis"))).toEqual([[]]);
          expect(
            (yield* Effect.promise(() => recordings.previewRule(plan))).matches[0]?.capacity?.kind,
          ).toBe("available");
          expect(yield* Effect.promise(() => recordings.rules())).toEqual([]);
          expect(yield* Effect.promise(() => recordings.schedules())).toEqual([]);
        }),
      ).pipe(Effect.timeout("3 seconds")),
    );
  });

  it("an older saved rule retains tie order in edit preview", async () => {
    const { recordings, listing, channel } = await scheduling();
    const { next } = await listing();

    const plan = {
      title: next.title,
      channels: [channel(GUIDED)],
      priority: 90,
      padding: { before: 0, after: 0 },
    };

    const rule = await recordings.saveRule(plan);
    await recordings.check();
    vi.setSystemTime(Date.now() + 2000);
    await recordings.schedule({
      kind: "programme",
      channel: channel(TRACKS),
      title: "Later manual",
      start: next.start,
      stop: next.stop,
      padding: plan.padding,
    });
    const lowered = { ...plan, priority: 0 };
    const preview = await recordings.previewRule(lowered, rule.id);
    await recordings.saveRule(lowered, rule.id);
    const saved = (await recordings.schedules()).find((each) => each.rule === rule.id);
    expect(preview.matches[0]?.capacity?.kind).toBe("available");
    expect(saved?.status.kind).toBe("planned");
  });
  it("Watch continues holding shared capture after recording end", async () => {
    const { recordings, listing, channel, playback } = await scheduling();
    const { next } = await listing();
    const active = await recordings.start(channel(TRACKS), next.start - 60000, {});
    expect(active.kind).toBe("started");

    const plan = {
      title: next.title,
      channels: [channel(GUIDED)],
      priority: 100,
      padding: { before: 0, after: 0 },
    };

    expect((await recordings.previewRule(plan)).matches[0]?.capacity?.kind).toBe("available");
    const watching = await playback.open(channel(TRACKS), ["h264", "aac"]);

    const preview = await recordings.previewRule({
      title: next.title,
      channels: [channel(GUIDED)],
      priority: 100,
      padding: { before: 0, after: 0 },
    });

    if (active.kind !== "started") throw new Error("No recording");
    await recordings.stop(active.recording.id);

    const after = await recordings.previewRule({
      title: next.title,
      channels: [channel(GUIDED)],
      priority: 100,
      padding: { before: 0, after: 0 },
    });

    expect(preview.matches[0]?.capacity?.kind).toBe("missed");
    expect(after.matches[0]?.capacity?.kind).toBe("missed");
    expect(await recordings.connections(channel(TRACKS).subscriptionId)).toMatchObject({
      limit: 1,
      uses: ["watch"],
    });
    expect((await recordings.start(channel(GUIDED), next.stop, {})).kind).toBe("busy");
    await playback.close(watching.sessionId);
    expect((await recordings.previewRule(plan)).matches[0]?.capacity?.kind).toBe("available");
    expect((await recordings.start(channel(GUIDED), next.stop, {})).kind).toBe("started");
  });

  it("previews a saved rule at its proposed priority without excluding other work", async () => {
    const { recordings, listing, channel, clockTo } = await scheduling();
    const { next } = await listing();
    const at = new Date(next.start);

    const other = await recordings.schedule({
      kind: "slot",
      channel: channel(TRACKS),
      title: "Other",
      days: EVERY_DAY,
      at: at.getHours() * 60 + at.getMinutes(),
      minutes: (next.stop - next.start) / MINUTE,
      padding: { before: 0, after: 0 },
    });

    const plan = {
      title: next.title,
      channels: [channel(GUIDED)],
      priority: 90,
      padding: { before: 0, after: 0 },
    };

    vi.setSystemTime(Date.now() + 1000);
    const rule = await recordings.saveRule(plan);
    await recordings.check();
    const lowered = { ...plan, priority: 0 };

    expect((await recordings.previewRule(lowered, rule.id)).matches[0]?.capacity?.kind).toBe(
      "missed",
    );
    // A new rule still sees the saved high-priority airing and shares its source.
    expect((await recordings.previewRule(lowered)).matches[0]?.capacity?.kind).toBe("available");
    await recordings.saveRule(lowered, rule.id);
    expect((await recordings.schedules()).find((each) => each.rule === rule.id)?.status.kind).toBe(
      "conflict",
    );
    await recordings.cancel(other.id);
    const active = await recordings.start(channel(TRACKS), next.stop, {});
    expect(active.kind).toBe("started");
    expect((await recordings.previewRule(lowered, rule.id)).matches[0]?.capacity?.kind).toBe(
      "missed",
    );
    await clockTo(next.start);
    expect(
      (await recordings.list()).filter((each) => each.status.kind === "recording"),
    ).toHaveLength(1);
  });

  it("forecasts padded rule conflicts and starts higher priority pending work without duplicates", async () => {
    const {
      recordings,
      listing,
      programmePlan,
      channel,
      clockTo,
      guide,
      subscriptionId,
      quit,
      dataDir,
    } = await scheduling();

    const { next } = await listing();

    const low = await recordings.schedule({
      ...programmePlan(next),
      channel: channel(TRACKS),
    });

    const plan = {
      title: next.title,
      channels: [channel(GUIDED)],
      priority: 80,
      padding: { before: 0, after: 5 },
    };

    const saved = await recordings.saveRule(plan);
    await recordings.check();
    expect((await recordings.previewRule(plan)).matches[0]?.capacity?.kind).toBe("available");
    await clockTo(next.start);

    const captured = await until(recordings.list, (list) =>
      list.some((each) => each.status.kind === "recording"),
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]?.channel).toEqual(channel(GUIDED));
    expect(captured[0]?.scheduled?.schedule).not.toBe(low.id);
    expect(captured[0]?.scheduled?.rule).toBe(saved.id);
    await recordings.recordProgress(captured[0]!.id, 0, 90);
    await guide.refresh(subscriptionId);
    await recordings.check();
    await recordings.check();
    expect(await recordings.list()).toHaveLength(1);
    await recordings.cancelRule(saved.id);
    await recordings.cancelRule(saved.id);
    await recordings.check();
    expect((await recordings.list())[0]?.status.kind).toBe("recording");
    await quit();
    const restarted = await app(dataDir);
    expect(await restarted.recordings.rules()).toEqual([]);
    expect((await restarted.recordings.resume()).items).toMatchObject([
      {
        recording: {
          id: captured[0]!.id,
          scheduled: { schedule: captured[0]!.scheduled!.schedule, rule: saved.id },
        },
        progress: { position: 0, duration: 90 },
      },
    ]);
  });

  it("previews partial and missed padded rule opportunities without preempting active viewers or captures", async () => {
    const { recordings, listing, channel, playback, clockTo } = await scheduling();
    const { next } = await listing();

    const plan = {
      title: next.title,
      channels: [channel(GUIDED)],
      priority: 100,
      padding: { before: 2, after: 5 },
    };

    const active = await recordings.start(channel(TRACKS), next.start + 5 * MINUTE, {});
    expect(active.kind).toBe("started");
    expect((await recordings.previewRule(plan)).matches[0]?.capacity).toMatchObject({
      kind: "partial",
      start: next.start + 5 * MINUTE,
    });
    await recordings.saveRule(plan);
    await clockTo(next.start);
    expect(
      (await recordings.list()).filter((each) => each.status.kind === "recording"),
    ).toHaveLength(1);

    if (active.kind !== "started") throw new Error("No capture");
    expect((await recordings.list())[0]?.id).toBe(active.recording.id);
    await recordings.stop(active.recording.id);
    await playback.open(channel(TRACKS), ["h264", "aac"]);
    expect((await recordings.previewRule(plan)).matches[0]?.capacity?.kind).toBe("missed");
    await recordings.check();
    expect((await recordings.connections(channel(TRACKS).subscriptionId)).uses).toContain("watch");
  });

  it("previews and saves selected-channel rules, defaults to every airing and requires proven first runs", async () => {
    const { provider, guide, subscriptionId, channel, recordings, listing } = await scheduling();
    const { next } = await listing();

    const plan = {
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    };

    expect((await recordings.previewRule(plan)).matches).toHaveLength(1);
    expect(await recordings.rules()).toEqual([]);
    expect((await recordings.previewRule({ ...plan, mode: "new-only" })).unproven).toBe(1);

    const xml = fakeGuide(provider.catalogue, TEN_PAST).replace(
      `<title lang="en">${next.title}</title>`,
      `<title lang="en">${next.title}</title><episode-num system="xmltv_ns">0.1.</episode-num><premiere/>`,
    );

    provider.serveGuide(xml);
    await guide.refresh(subscriptionId);
    expect((await recordings.previewRule({ ...plan, mode: "new-only" })).matches).toHaveLength(1);
    const saved = await recordings.saveRule(plan);
    expect(saved.plan.mode).toBe("every");
    await recordings.check();
    const [made] = await recordings.schedules();
    expect(made).toMatchObject({ rule: saved.id, plan: { title: next.title, start: next.start } });
    // The rule sets its airings: changing one as a manual schedule is refused, not reverted later.
    await expect(
      recordings.schedule({ ...made!.plan, padding: { before: 10, after: 10 } }, made!.id),
    ).rejects.toMatchObject({ error: { kind: "invalid-input" } });
    expect(await recordings.schedules()).toEqual([made]);
    await recordings.cancelRule(saved.id);
    await recordings.check();
    expect(await recordings.rules()).toEqual([]);
    expect(await recordings.schedules()).toEqual([]);
  });

  it("follows an observed episode's shifted guide time and never revives a cancelled occurrence after restart", async () => {
    const { provider, guide, subscriptionId, channel, recordings, listing, dataDir, quit } =
      await scheduling();

    const { next } = await listing();

    const xml = fakeGuide(provider.catalogue, TEN_PAST).replace(
      `<title lang="en">${next.title}</title>`,
      `<title lang="en">${next.title}</title><episode-num system="xmltv_ns">0.1.</episode-num>`,
    );

    provider.serveGuide(xml);
    await guide.refresh(subscriptionId);
    await recordings.saveRule({
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });
    await recordings.check();
    const [before] = await recordings.schedules();

    provider.serveGuide(
      xml.replace(
        `start="${xmltvTime(next.start)}" stop="${xmltvTime(next.stop)}"`,
        `start="${xmltvTime(next.start + MINUTE)}" stop="${xmltvTime(next.stop - MINUTE)}"`,
      ),
    );
    await guide.refresh(subscriptionId);
    await recordings.check();
    expect(await recordings.schedules()).toMatchObject([
      { id: before!.id, next: { start: next.start + MINUTE } },
    ]);
    await recordings.cancel(before!.id);
    await quit();
    const again = await app(dataDir);
    onTestFinished(again.quit);
    await again.library.refresh(subscriptionId);
    await again.guide.refresh(subscriptionId);
    await again.recordings.check();
    expect(await again.recordings.schedules()).toEqual([]);
    expect(provider.streamRequests()).toBe(0);
  });

  it("refuses failed rule writes and retries cancellation without losing its saved rule", async () => {
    const { recordings, listing, channel, dataDir, provider } = await scheduling();
    const { next } = await listing();

    const plan = {
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    };

    const saved = await recordings.saveRule(plan);
    await recordings.check();
    const path = join(dataDir, "recordings", "rules.json");
    await rename(path, `${path}.saved`);
    await mkdir(path);
    await expect(recordings.cancelRule(saved.id)).rejects.toMatchObject({
      error: { kind: "unexpected" },
    });
    expect((await recordings.rules()).map(({ id, plan }) => ({ id, plan }))).toEqual([saved]);
    await rm(path, { recursive: true });
    await rename(`${path}.saved`, path);
    await recordings.cancelRule(saved.id);
    await recordings.check();
    expect(await recordings.schedules()).toEqual([]);
    expect(provider.streamRequests()).toBe(0);
  });

  it("keeps repeated airings in every-match previews but deduplicates proven new-only episodes", async () => {
    const { provider, guide, subscriptionId, channel, recordings, listing } = await scheduling();
    const { next } = await listing();

    const xml = fakeGuide(provider.catalogue, TEN_PAST).replace(
      /<title lang="en">[^<]+<\/title>/g,
      `<title lang="en">Same episode</title><episode-num system="xmltv_ns">0.1.</episode-num><premiere>First showing</premiere>`,
    );

    provider.serveGuide(xml);
    await guide.refresh(subscriptionId);

    const plan = {
      title: "Same episode",
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    };

    const every = await recordings.previewRule(plan);
    expect(every.matches.length).toBeGreaterThan(1);
    expect(every.matches.some((each) => each.plan.start === next.start)).toBe(true);
    expect((await recordings.previewRule({ ...plan, mode: "new-only" })).matches).toHaveLength(1);
    provider.serveGuide(
      xml.replaceAll("<premiere>First showing</premiere>", "<previously-shown/>"),
    );
    await guide.refresh(subscriptionId);
    expect((await recordings.previewRule({ ...plan, mode: "new-only" })).matches).toEqual([]);
  });

  it("retries a failed rule start in the next check without settling its occurrence", async () => {
    const { provider, recordings, listing, channel, dataDir, quit } = await scheduling();

    const { next } = await listing();

    await recordings.saveRule({
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });

    await recordings.check();

    const schedule = (await recordings.schedules()).find(
      (each) => each.next?.start === next.start,
    )!;

    expect(schedule).toBeDefined();
    await quit();
    const root = join(dataDir, "recordings");
    const id = "00000000-0000-4000-8000-000000000001";
    await mkdir(join(root, id), { recursive: true });
    await writeFile(join(root, id, ".mrstreamer-failed"), "");
    await writeFile(
      join(root, "recordings.json"),
      JSON.stringify({
        version: 1,
        recordings: [
          {
            id,
            file: "a.ts",
            channel: channel(GUIDED),
            channelName: GUIDED,
            title: next.title,
            start: next.start,
            stop: next.stop,
            ended: null,
            bytes: 0,
            status: { kind: "recording" },
            scheduled: {
              schedule: schedule.id,
              from: next.start,
              late: null,
              rule: schedule.rule,
            },
          },
        ],
      }),
    );
    const original = fs.rename;
    let refuse = true;

    const adapter = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (refuse && to === join(root, "recordings.json")) throw new Error("inventory refused");

      return original(from, to);
    });

    onTestFinished(() => adapter.mockRestore());
    const again = await app(dataDir);
    onTestFinished(again.quit);
    await again.recordings.check();
    expect((await again.recordings.list()).map((each) => each.id)).toContain(id);
    refuse = false;
    vi.setSystemTime(next.start);
    await again.recordings.check();

    const made = await until(
      again.recordings.list,
      (rows) => rows.some((each) => each.id !== id && each.status.kind === "recording"),
      1500,
    );

    expect(made.some((each) => each.id !== id && each.status.kind === "recording")).toBe(true);
    expect(provider.streamRequests()).toBe(1);
  });

  it("settles a stopped and deleted rule occurrence durably before restart", async () => {
    const { provider, subscriptionId, channel, recordings, listing, clockTo, dataDir, quit } =
      await scheduling();

    const { next } = await listing();
    provider.serveGuide(fakeGuide(provider.catalogue, TEN_PAST));
    await recordings.saveRule({
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });
    await recordings.check();
    await clockTo(next.start);
    const [made] = await until(recordings.list, ([each]) => each?.status.kind === "recording");
    expect(made?.status.kind).toBe("recording");
    await recordings.stop(made!.id);
    await recordings.remove(made!.id);
    const requests = provider.streamRequests();
    await quit();
    const again = await app(dataDir);
    onTestFinished(again.quit);
    await again.library.refresh(subscriptionId);
    await again.guide.refresh(subscriptionId);
    await again.recordings.check();
    expect(await again.recordings.list()).toEqual([]);
    expect(await again.recordings.schedules()).toEqual([]);
    expect(provider.streamRequests()).toBe(requests);
  });

  it("starts no rule occurrence until its shifted identity is saved, then retries after a write failure", async () => {
    const { provider, guide, subscriptionId, channel, recordings, listing, clockTo, dataDir } =
      await scheduling();

    const { next } = await listing();

    const xml = fakeGuide(provider.catalogue, TEN_PAST).replace(
      `<title lang="en">${next.title}</title>`,
      `<title lang="en">${next.title}</title><episode-num system="xmltv_ns">0.1.</episode-num>`,
    );

    provider.serveGuide(xml);
    await guide.refresh(subscriptionId);
    await recordings.saveRule({
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });
    await recordings.check();
    const path = join(dataDir, "recordings", "rules.json");
    await rename(path, `${path}.saved`);
    await mkdir(path);

    provider.serveGuide(
      xml.replace(
        `start="${xmltvTime(next.start)}" stop="${xmltvTime(next.stop)}"`,
        `start="${xmltvTime(next.start + MINUTE)}" stop="${xmltvTime(next.stop - MINUTE)}"`,
      ),
    );
    await guide.refresh(subscriptionId);
    await clockTo(next.start + MINUTE);
    expect((await recordings.schedules())[0]?.next?.start).toBe(next.start);
    expect(provider.streamRequests()).toBe(0);
    expect(await recordings.rules()).toMatchObject([
      { error: "Recording rules could not be saved." },
    ]);
    expect(await recordings.list()).toEqual([]);
    await rm(path, { recursive: true });
    await rename(`${path}.saved`, path);
    await recordings.check();
    const [made] = await until(recordings.list, ([each]) => each?.status.kind === "recording");
    expect(made?.scheduled?.from).toBe(next.start + MINUTE);
    await recordings.stop(made!.id);
    await recordings.check();
    expect(await recordings.list()).toHaveLength(1);
    expect(provider.streamRequests()).toBe(1);
  });

  it("continues checking schedules after one lookup defect without another wake", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(TEN_PAST);
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const provider = await fakeProvider({
      channels: 30,
      live: true,
      maxConnections: 1,
      slotReleaseMs: 0,
    });

    const dataDir = await tempDir();

    const clock = Layer.effectDiscard(TestClock.setTime(TEN_PAST)).pipe(
      Layer.provideMerge(TestClock.layer({ warningDelay: "1 day" })),
    );

    const runtime = runtimeFor(
      mainLayer({ ...testConfig(dataDir), ffmpeg: "ffmpeg", ffprobe: "ffprobe" }).pipe(
        Layer.provideMerge(clock),
      ),
    );

    const subscriptions = await promised(runtime, Subscriptions);
    const library = await runtime.runPromise(Library);
    const guide = await promised(runtime, Guide);
    const recordings = await promised(runtime, Recordings);
    const { id } = await subscriptions.add(demoLogin(provider));
    await runtime.runPromise(library.refresh(id));
    await guide.refresh(id);
    const listed = provider.catalogue.channels.find((each) => each.name === GUIDED)!;
    const at = new Date(TEN_PAST + 2 * MINUTE);
    await recordings.schedule({
      kind: "slot",
      channel: { subscriptionId: id, id: String(listed.streamId) },
      days: EVERY_DAY,
      at: at.getHours() * 60 + at.getMinutes(),
      minutes: 5,
      title: "News",
      padding: { before: 0, after: 0 },
    });
    // Let the initial guide/catalogue notifications settle before the one failed lookup.
    await runtime.runPromise(TestClock.adjust(MINUTE));
    const entered = await runtime.runPromise(Deferred.make<void>());
    const release = await runtime.runPromise(Deferred.make<void>());

    const lookup = vi
      .spyOn(library, "lookup")
      .mockImplementationOnce(() =>
        Effect.andThen(
          Deferred.succeed(entered, undefined),
          Effect.andThen(
            Deferred.await(release),
            Effect.die(new Error("One scheduled lookup failed")),
          ),
        ),
      );

    onTestFinished(() => lookup.mockRestore());
    vi.setSystemTime(at.getTime());
    await runtime.runPromise(TestClock.adjust(MINUTE));
    // Advancing TestClock wakes the check, but does not await its asynchronous subscription read.
    await runtime.runPromise(Deferred.await(entered));
    expect(lookup).toHaveBeenCalled();
    expect(provider.streamRequests()).toBe(0);
    // Fail only after the clock is at the start, so the timed retry cannot run in the same jump.
    await runtime.runPromise(Deferred.succeed(release, undefined));
    await runtime.runPromise(TestClock.adjust(0));
    vi.setSystemTime(at.getTime() + MINUTE);
    await runtime.runPromise(TestClock.adjust(MINUTE));

    const [recording] = await until(
      recordings.list,
      ([first]) => first?.status.kind === "recording",
    );

    expect(recording?.status.kind).toBe("recording");
    expect(provider.streamRequests()).toBe(1);
    await recordings.stop(recording!.id);
  }, 10_000);

  it("records a programme from its padded start to its end, and lets it go once recorded", async () => {
    const { provider, recordings, listing, programmePlan, clockTo } = await scheduling();
    const { next } = await listing();
    const saved = await recordings.schedule(programmePlan(next, { before: 1, after: 0 }));
    expect(saved).toMatchObject({
      status: { kind: "planned" },
      next: { start: next.start - MINUTE, stop: next.stop },
    });
    expect(await recordings.schedules()).toEqual([saved]);
    expect(provider.streamRequests()).toBe(0);

    await clockTo(next.start - MINUTE);

    const [recording] = await until(
      recordings.list,
      ([first]) => first?.status.kind === "recording",
    );

    expect(recording).toMatchObject({
      title: next.title,
      stop: next.stop,
      scheduled: { schedule: saved.id, from: next.start - MINUTE, late: null },
    });
    expect((await recordings.schedules())[0]?.status).toEqual({
      kind: "recording",
      recording: recording?.id,
    });

    // The capture sees its stop time pass, as the clock reads it.
    vi.setSystemTime(next.stop + 1000);
    const [done] = await until(recordings.list, ([first]) => first?.status.kind !== "recording");
    expect(done?.status).toEqual({ kind: "complete" });
    expect(await allClosed(provider)).toBe(true);
    await recordings.check();
    expect(await until(recordings.schedules, (list) => list.length === 0)).toEqual([]);
    expect(await recordings.list()).toHaveLength(1);
  });

  it("writes how a scheduled recording ended once it can, after a failed write", async () => {
    const { dataDir, recordings, listing, programmePlan, clockTo, quit } = await scheduling();
    const { next } = await listing();
    await recordings.schedule(programmePlan(next));
    await clockTo(next.start);

    const [recording] = await until(
      recordings.list,
      ([first]) => first?.status.kind === "recording",
    );

    const manifest = join(dataDir, "recordings", "recordings.json");
    // Written a second time once it captures, with the stream it does.
    await written(dataDir, (record) => record.variants !== undefined);
    await rename(manifest, `${manifest}.saved`);
    await mkdir(manifest);
    vi.setSystemTime(next.stop + 1000);

    const [ended] = await until(
      recordings.list,
      ([first]) => first?.status.kind === "complete" && first.unsaved === true,
    );

    expect(ended).toMatchObject({ status: { kind: "complete" }, unsaved: true });

    // Nobody presses Stop for it: a check writes it. Do not restore the stale manifest,
    // which could overwrite a successful background retry once the directory is removed.
    await rm(manifest, { recursive: true });
    await recordings.check();
    await quit();
    const again = await app(dataDir);
    expect(await again.recordings.list()).toEqual([
      expect.objectContaining({ id: recording?.id, status: { kind: "complete" } }),
    ]);
    await again.quit();
  });

  it("waits while every connection is held, then records the rest, saying it started late", async () => {
    const {
      provider,
      dataDir,
      subscriptionId,
      recordings,
      playback,
      channel,
      listing,
      programmePlan,
      clockTo,
      quit,
    } = await scheduling();

    // Another channel: Watch of the one it records would share its connection.
    const watching = await playback.open(channel(TRACKS), ["h264", "aac"]);
    const player = await fetch(watching.url);
    await player.body?.getReader().read();
    const { now } = await listing();
    const before = provider.streamRequests();

    // Ten minutes into the programme.
    const savedFrom = Date.now();
    const saved = await recordings.schedule(programmePlan(now));
    const savedBy = Date.now();

    const [waiting] = await until(
      recordings.schedules,
      ([first]) => first?.status.kind === "waiting",
    );

    expect(waiting?.status).toEqual({ kind: "waiting", holders: [{ kind: "watch" }] });
    expect(await recordings.list()).toEqual([]);
    expect(provider.streamRequests()).toBe(before);

    // Nothing stops for it: it records once Watch lets its connection go.
    await playback.close(watching.sessionId);
    await clockTo(now.start + 15 * MINUTE);

    const [recording] = await until(
      recordings.list,
      ([first]) => first?.status.kind === "recording",
    );

    // Late from when it was saved, not the programme's start, which still names its time.
    expect(recording?.scheduled).toEqual({
      schedule: saved.id,
      from: now.start,
      owed: expect.any(Number),
      late: "busy",
    });
    expect(recording!.scheduled!.owed).toBeGreaterThanOrEqual(savedFrom);
    expect(recording!.scheduled!.owed).toBeLessThanOrEqual(savedBy);
    expect(recording?.stop).toBe(now.stop);
    expect(recording!.start).toBeGreaterThanOrEqual(now.start + 15 * MINUTE);

    // After the app starts again it is that time's one recording, and the programme is let go.
    const requests = provider.streamRequests();
    await quit();
    const again = await app(dataDir);
    await again.library.refresh(subscriptionId);
    await again.guide.refresh(subscriptionId);
    await again.recordings.check();

    const kept = [
      expect.objectContaining({
        id: recording?.id,
        scheduled: recording?.scheduled,
        status: { kind: "partial", cut: "quit" },
      }),
    ];

    expect(await again.recordings.list()).toEqual(kept);
    expect(await again.recordings.schedules()).toEqual([]);
    expect(provider.streamRequests()).toBe(requests);
    await again.quit();
  });

  it("misses a programme saved partway through from when it was saved, while every connection stays held", async () => {
    const { recordings, playback, channel, listing, programmePlan, clockTo } = await scheduling();
    // Another channel: Watch of the one it records would share its connection.
    const watching = await playback.open(channel(TRACKS), ["h264", "aac"]);
    const player = await fetch(watching.url);
    await player.body?.getReader().read();
    const { now } = await listing();
    const savedFrom = Date.now();
    const saved = await recordings.schedule(programmePlan(now));
    const savedBy = Date.now();
    await until(recordings.schedules, ([first]) => first?.status.kind === "waiting");

    await clockTo(now.stop + 1000);
    const [missed] = await until(recordings.list, (list) => list.length > 0);
    expect(missed).toMatchObject({
      start: now.start,
      status: { kind: "missed", why: "busy" },
      scheduled: { schedule: saved.id, from: now.start, late: "busy" },
    });
    expect(missed!.scheduled!.owed).toBeGreaterThanOrEqual(savedFrom);
    expect(missed!.scheduled!.owed).toBeLessThanOrEqual(savedBy);
    await playback.close(watching.sessionId);
  });

  it("owes a time a change moved it onto, already under way, from when the change was saved", async () => {
    const { dataDir, subscriptionId, channel, recordings, playback, quit } = await scheduling();

    const slot = (start: number): RecordingPlan => {
      const at = new Date(start);

      return {
        kind: "slot",
        channel: channel(GUIDED),
        days: EVERY_DAY,
        at: at.getHours() * 60 + at.getMinutes(),
        minutes: 30,
        title: "Evening",
        padding: { before: 0, after: 0 },
      };
    };

    // Watch holds the one connection, so nothing captures before the app closes.
    // Another channel: Watch of the one it records would share its connection.
    const watching = await playback.open(channel(TRACKS), ["h264", "aac"]);
    const player = await fetch(watching.url);
    await player.body?.getReader().read();
    // Saved at ten past for later; changed at forty past onto half past, ten minutes under way.
    const saved = await recordings.schedule(slot(TEN_PAST + 110 * MINUTE));
    vi.setSystemTime(TEN_PAST + 30 * MINUTE);
    const changedFrom = Date.now();
    await recordings.schedule(slot(TEN_PAST + 20 * MINUTE), saved.id);
    const changedBy = Date.now();
    await until(recordings.schedules, ([first]) => first?.status.kind === "waiting");
    await quit();

    // Kept with the schedule: after the app starts again, the time it records is still named by
    // its start and owed from the change, its minutes before that neither late nor missed.
    const kept = JSON.parse(await readFile(join(dataDir, "recordings", "schedules.json"), "utf8"));
    expect(kept.schedules[0].owed.from).toBe(TEN_PAST + 20 * MINUTE);
    vi.setSystemTime(TEN_PAST + 35 * MINUTE);
    const again = await app(dataDir);
    onTestFinished(again.quit);
    await again.library.refresh(subscriptionId);
    await again.recordings.check();

    const [recording] = await until(
      again.recordings.list,
      ([first]) => first?.status.kind === "recording",
    );

    expect(recording?.scheduled).toEqual({
      schedule: saved.id,
      from: TEN_PAST + 20 * MINUTE,
      owed: kept.schedules[0].owed.at,
      late: "away",
    });
    expect(recording!.scheduled!.owed).toBeGreaterThanOrEqual(changedFrom);
    expect(recording!.scheduled!.owed).toBeLessThanOrEqual(changedBy);
    await again.recordings.stop(recording!.id);
  });

  it("writes a missed result for a time that passed while the app was closed, and records the rest of one it wakes into", async () => {
    const { dataDir, subscriptionId, channel, recordings, quit } = await scheduling();
    // Twenty past seven, UTC, every day in this computer's time zone, for ten minutes.
    const at = new Date(TEN_PAST + 10 * MINUTE);

    const plan: RecordingPlan = {
      kind: "slot",
      channel: channel(GUIDED),
      days: EVERY_DAY,
      at: at.getHours() * 60 + at.getMinutes(),
      minutes: 10,
      title: "Evening",
      padding: { before: 0, after: 0 },
    };

    const saved = await recordings.schedule(plan);
    expect(saved.next).toEqual({ start: at.getTime(), stop: at.getTime() + 10 * MINUTE });
    await quit();

    vi.setSystemTime(TEN_PAST + 25 * MINUTE);
    const again = await app(dataDir);
    await again.library.refresh(subscriptionId);
    const [missed] = await until(again.recordings.list, (list) => list.length > 0);
    expect(missed).toMatchObject({
      title: "Evening",
      start: at.getTime(),
      stop: at.getTime() + 10 * MINUTE,
      bytes: 0,
      status: { kind: "missed", why: "away" },
    });

    const tomorrow = new Date(
      at.getFullYear(),
      at.getMonth(),
      at.getDate() + 1,
      at.getHours(),
      at.getMinutes(),
    );

    expect((await again.recordings.schedules())[0]).toMatchObject({
      next: { start: tomorrow.getTime() },
      status: { kind: "planned" },
    });
    // Removed, a missed result stays removed.
    await again.recordings.remove(missed!.id);
    await again.recordings.check();
    expect(await again.recordings.list()).toEqual([]);

    // The computer wakes three minutes into tomorrow's time: it records the rest.
    vi.setSystemTime(tomorrow.getTime() + 3 * MINUTE);
    await again.recordings.check();

    const [late] = await until(
      again.recordings.list,
      ([first]) => first?.status.kind === "recording",
    );

    expect(late?.scheduled).toEqual({ schedule: saved.id, from: tomorrow.getTime(), late: "away" });
    expect(late?.stop).toBe(tomorrow.getTime() + 10 * MINUTE);
  });

  it("holds a programme the guide no longer lists at its start, recording no other show", async () => {
    const { provider, recordings, listing, programmePlan, clockTo } = await scheduling();
    const { next } = await listing();
    const renamed = await recordings.schedule(programmePlan({ ...next, title: "Another show" }));
    expect(renamed.status).toEqual({ kind: "changed", title: next.title });

    const moved = await recordings.schedule(
      programmePlan({ ...next, start: next.start + 5 * MINUTE }),
    );

    expect(moved.status).toEqual({ kind: "gone" });

    await clockTo(next.start + 6 * MINUTE);
    await clockTo(next.stop + MINUTE);
    expect(provider.streamRequests()).toBe(0);
    // Each says it was missed, and why.
    expect(
      (await recordings.list()).map(({ title, status, bytes }) => ({ title, status, bytes })),
    ).toEqual([
      { title: next.title, status: { kind: "missed", why: "held" }, bytes: 0 },
      { title: "Another show", status: { kind: "missed", why: "held" }, bytes: 0 },
    ]);
    expect(await recordings.schedules()).toEqual([]);
  });

  it("shows who holds the connection when two schedules overlap, and records the first saved first", async () => {
    const { recordings, channel, listing, programmePlan, clockTo } = await scheduling();
    const { next } = await listing();
    const first = await recordings.schedule(programmePlan(next));
    const at = new Date(next.start);

    const overlapping: RecordingPlan = {
      kind: "slot",
      channel: channel(TRACKS),
      days: EVERY_DAY,
      at: at.getHours() * 60 + at.getMinutes(),
      minutes: 30,
      title: "Tracks",
      padding: { before: 0, after: 0 },
    };

    expect((await recordings.plan(overlapping)).status).toEqual({
      kind: "conflict",
      holders: [{ kind: "schedule", title: next.title, until: next.stop }],
    });
    // Previewed only: nothing was saved.
    expect(await recordings.schedules()).toEqual([first]);

    // Saved anyway, it waits at their time while the first saved records.
    const second = await recordings.schedule(overlapping);
    await clockTo(next.start);
    const [recording] = await until(recordings.list, ([each]) => each?.status.kind === "recording");
    expect(recording?.scheduled?.schedule).toBe(first.id);

    const waiting = await until(recordings.schedules, (list) =>
      list.some((each) => each.id === second.id && each.status.kind === "waiting"),
    );

    expect(waiting.find((each) => each.id === second.id)?.status).toEqual({
      kind: "waiting",
      holders: [{ kind: "recording", title: next.title, until: next.stop }],
    });
  });

  it("never records a time again once its recording was stopped and deleted", async () => {
    const { provider, recordings, listing, programmePlan } = await scheduling();
    const { now } = await listing();
    await recordings.schedule(programmePlan(now));
    const [recording] = await until(recordings.list, ([each]) => each?.status.kind === "recording");
    await recordings.stop(recording!.id);
    await recordings.remove(recording!.id);
    await recordings.check();
    expect(await recordings.list()).toEqual([]);
    expect(await recordings.schedules()).toEqual([]);
    expect(await allClosed(provider)).toBe(true);
  });

  it("stands at a repeat's next time once its recording on now was stopped", async () => {
    const { channel, recordings, listing } = await scheduling();
    const { now } = await listing();
    const at = new Date(now.start);

    const plan: RecordingPlan = {
      kind: "slot",
      channel: channel(GUIDED),
      days: EVERY_DAY,
      at: at.getHours() * 60 + at.getMinutes(),
      minutes: 30,
      title: now.title,
      padding: { before: 0, after: 0 },
    };

    await recordings.schedule(plan);
    const [recording] = await until(recordings.list, ([each]) => each?.status.kind === "recording");
    await recordings.stop(recording!.id);
    await recordings.check();
    // Today's time records no more: it says when it records next, not that today's is planned.
    const [following] = occurrences(plan, now.stop, now.stop + 2 * DAY);
    expect((await recordings.schedules())[0]).toMatchObject({
      next: following,
      status: { kind: "planned" },
    });
  });

  it("records a time once when a change moves its start and end later while it starts", async () => {
    const { promise: asked, resolve: arrived } = Promise.withResolvers<void>();
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();

    const { provider, recordings, listing, programmePlan, clockTo } = await scheduling({
      streams: (source, out, signal) => {
        arrived();
        void gate.then(() => liveStreams(source, out, signal));
      },
    });

    onTestFinished(() => open());
    const { next } = await listing();
    const saved = await recordings.schedule(programmePlan(next, { before: 2, after: 0 }));
    await clockTo(next.start - 2 * MINUTE);
    await asked;
    const changing = recordings.schedule(programmePlan(next, { before: 0, after: 2 }), saved.id);
    open();
    await changing;
    const [recording] = await until(recordings.list, ([each]) => each?.status.kind === "recording");

    // Its recording ends at the end it began with; the changed time's last minutes don't start
    // another, and nothing is missed.
    vi.setSystemTime(next.stop + 1000);
    await until(recordings.list, ([each]) => each?.status.kind === "complete");
    await recordings.check();
    await clockTo(next.stop + 3 * MINUTE);
    expect((await recordings.list()).map((each) => each.id)).toEqual([recording!.id]);
    expect(await recordings.schedules()).toEqual([]);
    expect(provider.streamRequests()).toBe(1);
  });

  it("records the changed time when the start a change waited for failed", async () => {
    // The first stream breaks off once the test lets it, before a packet; the next plays.
    let first = true;
    const { promise: asked, resolve: arrived } = Promise.withResolvers<void>();
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();

    const { recordings, listing, programmePlan, clockTo } = await scheduling({
      streams: (source, out, signal) => {
        if (!first) return liveStreams(source, out, signal);
        first = false;
        arrived();
        void gate.then(() => out.destroy());
      },
    });

    onTestFinished(() => open());
    const { next } = await listing();
    const saved = await recordings.schedule(programmePlan(next));
    await clockTo(next.start);
    await asked;
    const changing = recordings.schedule(programmePlan(next, { before: 2, after: 0 }), saved.id);
    open();
    await changing;
    const [recording] = await until(recordings.list, ([each]) => each?.status.kind === "recording");
    expect(recording?.scheduled).toMatchObject({
      schedule: saved.id,
      from: next.start - 2 * MINUTE,
    });
  });

  it("lets a programme go once its recording was stopped partway through", async () => {
    const { provider, recordings, listing, programmePlan } = await scheduling();
    const { now } = await listing();
    await recordings.schedule(programmePlan(now));
    const [recording] = await until(recordings.list, ([each]) => each?.status.kind === "recording");
    await recordings.stop(recording!.id);
    await recordings.check();
    expect(await recordings.schedules()).toEqual([]);
    expect((await recordings.list()).map((each) => each.id)).toEqual([recording!.id]);
    expect(await allClosed(provider)).toBe(true);
  });

  it("records a time once when its padding changes while its start is under way", async () => {
    // The stream answers once the test lets it, so the start stays under way until then.
    const { promise: asked, resolve: arrived } = Promise.withResolvers<void>();
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();

    const { provider, recordings, listing, programmePlan, clockTo } = await scheduling({
      streams: (source, out, signal) => {
        arrived();
        void gate.then(() => liveStreams(source, out, signal));
      },
    });

    onTestFinished(() => open());
    const { next } = await listing();
    const saved = await recordings.schedule(programmePlan(next));
    await clockTo(next.start);
    await asked;
    // The change waits for the start's answer, and the schedules go on meanwhile.
    const changing = recordings.schedule(programmePlan(next, { before: 2, after: 0 }), saved.id);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const listed = await Promise.race([
      recordings.schedules().then(() => "listed"),
      new Promise((resolve) => setTimeout(resolve, 2000, "held")),
    ]);

    expect(listed).toBe("listed");
    open();
    await changing;
    const [recording] = await until(recordings.list, ([each]) => each?.status.kind === "recording");

    // Its time ends as recorded: no missed result for the changed time, and no second start.
    vi.setSystemTime(next.stop + 1000);
    await until(recordings.list, ([each]) => each?.status.kind === "complete");
    await recordings.check();
    expect((await recordings.list()).map((each) => each.id)).toEqual([recording!.id]);
    expect(await recordings.schedules()).toEqual([]);
    expect(provider.streamRequests()).toBe(1);
  });

  it("records a repeat's time once through changes made after it was stopped or deleted", async () => {
    const { provider, channel, recordings, listing } = await scheduling();
    const { now } = await listing();
    const at = new Date(now.start);

    const slot = (before: number): RecordingPlan => ({
      kind: "slot",
      channel: channel(GUIDED),
      days: EVERY_DAY,
      at: at.getHours() * 60 + at.getMinutes(),
      minutes: 30,
      title: now.title,
      padding: { before, after: 0 },
    });

    const saved = await recordings.schedule(slot(0));
    const [recording] = await until(recordings.list, ([each]) => each?.status.kind === "recording");
    await recordings.stop(recording!.id);

    /** Preview waits for any start from the check to answer before checking for duplicates. */
    const recordedOnce = async (count: number, before: number) => {
      await recordings.plan(slot(before), saved.id);
      expect(await recordings.schedules()).toMatchObject([
        { next: { start: at.getTime() + DAY - before * MINUTE } },
      ]);
      expect(await recordings.list()).toHaveLength(count);
    };

    for (const before of [5, 2]) await recordings.schedule(slot(before), saved.id);
    await recordings.check();
    await recordedOnce(1, 2);
    await recordings.remove(recording!.id);
    await recordings.schedule(slot(0), saved.id);
    await recordings.check();
    await recordedOnce(0, 0);
    expect(await allClosed(provider)).toBe(true);
  });

  it("plans a programme listed more than a week ahead", async () => {
    const { recordings, listing, programmePlan } = await scheduling();
    const { next } = await listing();
    const later = { ...next, start: next.start + 9 * DAY, stop: next.stop + 9 * DAY };
    const planned = await recordings.plan(programmePlan(later));
    expect(planned.next).toEqual({ start: later.start, stop: later.stop });
  });

  it("cancels a schedule before its time, and leaves a recording it started going", async () => {
    const { provider, recordings, listing, programmePlan, clockTo } = await scheduling();
    const { now, next } = await listing();
    const later = await recordings.schedule(programmePlan(next));

    // Changed by its id: the same schedule, with padding.
    const changed = await recordings.schedule(
      programmePlan(next, { before: 2, after: 3 }),
      later.id,
    );

    expect(changed).toMatchObject({
      id: later.id,
      next: { start: next.start - 2 * MINUTE, stop: next.stop + 3 * MINUTE },
    });
    await recordings.cancel(later.id);
    expect(await recordings.schedules()).toEqual([]);

    // On air as it is saved: it records the rest, not late, as it had no earlier time to record.
    const current = await recordings.schedule(programmePlan(now));

    const [recording] = await until(
      recordings.list,
      ([first]) => first?.status.kind === "recording",
    );

    expect(recording?.scheduled).toEqual({
      schedule: current.id,
      from: now.start,
      owed: expect.any(Number),
      late: null,
    });
    await recordings.cancel(current.id);
    // At the padded start the change gave it: nothing records, and the first goes on.
    await clockTo(next.start - 2 * MINUTE + 1000);
    expect(await recordings.schedules()).toEqual([]);
    const list = await recordings.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: recording?.id, status: { kind: "recording" } });
    expect(provider.activeStreams()).toBe(1);
  });

  it("takes a change made while it records from its next time, which it records", async () => {
    const { recordings, channel, listing, programmePlan, clockTo } = await scheduling();
    const { now } = await listing();
    const saved = await recordings.schedule(programmePlan(now));
    const [first] = await until(recordings.list, ([each]) => each?.status.kind === "recording");
    // Changed to every day at the same time, ten minutes longer: today's recording goes on to
    // its own end, today's longer time doesn't start again, and tomorrow's comes.
    const at = new Date(now.start);

    const tomorrow = new Date(
      at.getFullYear(),
      at.getMonth(),
      at.getDate() + 1,
      at.getHours(),
      at.getMinutes(),
    );

    const changed = await recordings.schedule(
      {
        kind: "slot",
        channel: channel(GUIDED),
        days: EVERY_DAY,
        at: at.getHours() * 60 + at.getMinutes(),
        minutes: 40,
        title: now.title,
        padding: { before: 0, after: 0 },
      },
      saved.id,
    );

    expect(changed.status).toEqual({ kind: "recording", recording: first?.id });
    // Its row says when today's recording stops, not the changed time's end.
    expect(changed.next).toEqual({ start: now.start, stop: first?.stop });

    // Today's recording ends at the programme's end, inside the changed time.
    vi.setSystemTime(now.stop + 1000);
    await until(recordings.list, ([each]) => each?.status.kind !== "recording");
    await recordings.check();
    expect(await recordings.list()).toHaveLength(1);

    await clockTo(tomorrow.getTime());

    const list = await until(recordings.list, (each) =>
      each.some((recording) => recording.scheduled?.from === tomorrow.getTime()),
    );

    expect(list).toHaveLength(2);
    expect(list.find((each) => each.scheduled?.from === tomorrow.getTime())).toMatchObject({
      status: { kind: "recording" },
      stop: tomorrow.getTime() + 40 * MINUTE,
      scheduled: { schedule: saved.id, late: null },
    });
  });

  it("follows the guide's revised end until it records, then keeps the end it started with", async () => {
    const { provider, subscriptionId, guide, recordings, listing, programmePlan, clockTo } =
      await scheduling();

    const { next } = await listing();
    const saved = await recordings.schedule(programmePlan(next));

    /** The guide, with the next programme ending `minutes` later (earlier, below 0). */
    const ending = async (minutes: number) => {
      provider.serveGuide(
        fakeGuide(provider.catalogue, TEN_PAST).replace(
          `start="${xmltvTime(next.start)}" stop="${xmltvTime(next.stop)}"`,
          `start="${xmltvTime(next.start)}" stop="${xmltvTime(next.stop + minutes * MINUTE)}"`,
        ),
      );
      await guide.refresh(subscriptionId);
      await recordings.check();
    };

    // Sooner: a later end would overlap the programme after it.
    await ending(-10);
    expect((await recordings.schedules())[0]?.next?.stop).toBe(next.stop - 10 * MINUTE);

    await clockTo(next.start);
    const [recording] = await until(recordings.list, ([each]) => each?.status.kind === "recording");
    expect(recording?.stop).toBe(next.stop - 10 * MINUTE);
    await ending(-20);
    expect((await recordings.schedules())[0]).toMatchObject({
      id: saved.id,
      next: { stop: next.stop - 10 * MINUTE },
      status: { kind: "recording", recording: recording?.id },
    });
  });

  it("holds a repeat whose channel is listed under another name, as after a playlist was replaced", async () => {
    const { provider, subscriptionId, library, channel, recordings, clockTo } = await scheduling();
    const at = new Date(TEN_PAST + 10 * MINUTE);
    await recordings.schedule({
      kind: "slot",
      channel: channel(GUIDED),
      days: EVERY_DAY,
      at: at.getHours() * 60 + at.getMinutes(),
      minutes: 10,
      title: "Evening",
      padding: { before: 0, after: 0 },
    });
    // The same id, another channel.
    provider.serveChannels((all) =>
      all.map((each) => (each.name === GUIDED ? { ...each, name: "Another channel" } : each)),
    );
    await library.refresh(subscriptionId);
    await recordings.check();
    expect((await recordings.schedules())[0]?.status).toEqual({ kind: "gone" });

    await clockTo(at.getTime() + MINUTE);
    await clockTo(at.getTime() + 11 * MINUTE);
    expect(provider.streamRequests()).toBe(0);
    expect((await recordings.list())[0]?.status).toEqual({ kind: "missed", why: "held" });
  });

  it("reports a lost login as a provider problem, not a disk failure", async () => {
    const first = await scheduling();
    const at = new Date(TEN_PAST + 2 * MINUTE);
    await first.recordings.schedule({
      kind: "slot",
      channel: first.channel(GUIDED),
      days: EVERY_DAY,
      at: at.getHours() * 60 + at.getMinutes(),
      minutes: 5,
      title: "Evening",
      padding: { before: 0, after: 0 },
    });
    await first.quit();
    vi.setSystemTime(at.getTime() + MINUTE);

    const locked = await app(first.dataDir, {
      seal: testSecrets.seal,
      open: () => {
        throw new Error("The keychain opens nothing.");
      },
    });

    await locked.library.channels({});
    await locked.recordings.check();

    const [retrying] = await until(
      locked.recordings.schedules,
      ([each]) => each?.status.kind === "retrying",
    );

    expect(retrying?.status).toEqual({ kind: "retrying", why: "stream" });
    vi.setSystemTime(at.getTime() + 6 * MINUTE);
    await locked.recordings.check();
    expect((await locked.recordings.list())[0]?.status).toEqual({ kind: "missed", why: "stream" });
    expect(first.provider.streamRequests()).toBe(0);
  });

  it("tries a start that failed again, and says why it was missed", async () => {
    // Hold the retried start response until after the stop-time check, so the stop time
    // comes while that start is still answering.
    const end = ServerResponse.prototype.end;
    let offline = 0;
    const { promise: retryReleased, resolve: releaseRetry } = Promise.withResolvers<void>();

    const responseDelay = vi.spyOn(ServerResponse.prototype, "end").mockImplementation(function (
      this: ServerResponse,
      ...args: Parameters<ServerResponse["end"]>
    ) {
      const answer = () => end.apply(this, args);

      if (this.statusCode === 404 && this.req.url?.includes("/live/") && ++offline === 2)
        void retryReleased.then(answer);
      else answer();

      return this;
    });

    onTestFinished(() => {
      releaseRetry();
      responseDelay.mockRestore();
    });
    const { provider, channel, recordings, clockTo } = await scheduling();
    const at = new Date(TEN_PAST - 5 * MINUTE);
    await recordings.schedule({
      kind: "slot",
      channel: channel("TEST | Offline"),
      days: EVERY_DAY,
      at: at.getHours() * 60 + at.getMinutes(),
      minutes: 10,
      title: "Offline",
      padding: { before: 0, after: 0 },
    });

    const [retrying] = await until(
      recordings.schedules,
      ([each]) => each?.status.kind === "retrying",
    );

    expect(retrying?.status).toEqual({ kind: "retrying", why: "stream" });
    const asked = provider.streamRequests();
    // Not before a minute has passed.
    await clockTo(TEN_PAST + 30_000);
    expect(provider.streamRequests()).toBe(asked);
    await clockTo(TEN_PAST + 2 * MINUTE);
    await until(recordings.schedules, () => provider.streamRequests() > asked);
    expect(provider.streamRequests()).toBeGreaterThan(asked);
    // While the retry answers, the schedule still says it is trying that time again.
    const time = { start: at.getTime(), stop: at.getTime() + 10 * MINUTE };
    const trying = { next: time, status: { kind: "retrying", why: "stream" } };
    expect((await recordings.schedules())[0]).toMatchObject(trying);

    // The retry is still answering at its stop: the schedule stands on that time, not the next,
    // and the missed result follows its answer.
    await clockTo(at.getTime() + 11 * MINUTE);
    expect((await recordings.schedules())[0]).toMatchObject(trying);
    releaseRetry();
    await until(recordings.list, ([each]) => each?.status.kind === "missed");
    expect((await recordings.list())[0]?.status).toEqual({ kind: "missed", why: "stream" });
  });

  it("keeps a programme retry ahead of a refreshed guide hold past its end", async () => {
    // Every stream breaks off before a packet; the second only once the test lets it.
    let opened = 0;
    const { promise: asked, resolve: arrived } = Promise.withResolvers<void>();
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();

    const { provider, guide, subscriptionId, recordings, listing, programmePlan, clockTo } =
      await scheduling({
        streams: (_source, out) => {
          if (++opened !== 2) return void out.destroy();
          arrived();
          void gate.then(() => out.destroy());
        },
      });

    onTestFinished(() => open());
    const { next } = await listing();
    await recordings.schedule(programmePlan(next));
    await clockTo(next.start);
    await until(recordings.schedules, ([each]) => each?.status.kind === "retrying");
    await clockTo(next.start + 2 * MINUTE);
    await asked;

    const trying = {
      next: { start: next.start, stop: next.stop },
      status: { kind: "retrying", why: "stream" },
    };

    provider.serveGuide(
      fakeGuide(provider.catalogue, TEN_PAST).replaceAll(next.title, "Another show"),
    );
    await guide.refresh(subscriptionId);
    await recordings.check();
    expect(await recordings.schedules()).toMatchObject([trying]);

    await clockTo(next.stop + MINUTE);
    expect(await recordings.schedules()).toMatchObject([trying]);
    open();
    await until(recordings.list, ([each]) => each?.status.kind === "missed");
    expect((await recordings.list())[0]?.status).toEqual({ kind: "missed", why: "stream" });
  });

  it.each([false, true])(
    "releases a held guide lookup after deadline or sleep (%s)",
    async (sleep) => {
      const { runtime, recordings, channel, clockTo } = await scheduling();
      const guide = await runtime.runPromise(Guide);
      const at = new Date(TEN_PAST + 2 * MINUTE);

      const plan: RecordingPlan = {
        kind: "slot",
        channel: channel(GUIDED),
        days: EVERY_DAY,
        at: at.getHours() * 60 + at.getMinutes(),
        minutes: 5,
        title: "Evening",
        padding: { before: 0, after: 0 },
      };

      const saved = await recordings.schedule(plan);
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      const schedule = guide.schedule;
      let held = false;

      const lookup = vi.spyOn(guide, "schedule").mockImplementation((channel, from, to) => {
        if (held || to !== from + 1) return schedule(channel, from, to);
        held = true;

        return Effect.promise(async () => {
          asked.resolve();
          await answer.promise;

          return [];
        });
      });

      onTestFinished(() => {
        answer.resolve();
        lookup.mockRestore();
      });
      await clockTo(at.getTime());
      await asked.promise;

      if (sleep) await recordings.suspend();
      await clockTo(at.getTime() + 150_000);

      if (sleep) {
        await until(recordings.list, (list) => list[0]?.status.kind === "recording", 2000);
      } else {
        await until(recordings.list, (list) => list[0]?.status.kind === "missed", 2000);
        // An edit waits for the old start, and must finish without its guide answering.
        await recordings.schedule(plan, saved.id);
        await clockTo(at.getTime() + DAY);
        await until(
          recordings.list,
          (list) => list.some((each) => each.status.kind === "recording"),
          2000,
        );
      }

      answer.resolve();
      await recordings.check();
      expect(
        (await recordings.list()).filter((each) => each.status.kind === "recording"),
      ).toHaveLength(1);
    },
  );

  it("names a pending guide start as holder until its deadline releases it", async () => {
    const { runtime, recordings, channel, clockTo } = await scheduling();
    const guide = await runtime.runPromise(Guide);
    const at = new Date(TEN_PAST + 2 * MINUTE);

    const plan: RecordingPlan = {
      kind: "slot",
      channel: channel(GUIDED),
      days: EVERY_DAY,
      at: at.getHours() * 60 + at.getMinutes(),
      minutes: 5,
      title: "Evening",
      padding: { before: 0, after: 0 },
    };

    await recordings.schedule(plan);

    const sibling = await recordings.schedule({
      ...plan,
      channel: channel(TRACKS),
      title: "Sibling",
    });

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const schedule = guide.schedule;
    let held = false;

    const lookup = vi.spyOn(guide, "schedule").mockImplementation((channel, from, to) => {
      if (held || to !== from + 1) return schedule(channel, from, to);
      held = true;

      return Effect.promise(async () => {
        entered.resolve();
        await release.promise;

        return [];
      });
    });

    onTestFinished(() => {
      release.resolve();
      lookup.mockRestore();
    });

    await clockTo(at.getTime());
    await entered.promise;
    await recordings.check();
    expect((await recordings.schedules()).find((each) => each.id === sibling.id)?.status).toEqual({
      kind: "waiting",
      holders: [{ kind: "schedule", title: "Evening", until: at.getTime() + 5 * MINUTE }],
    });
    await clockTo(at.getTime() + 151_000);

    const list = await until(recordings.schedules, (list) =>
      list.some((each) => each.id === sibling.id && each.status.kind === "recording"),
    );

    expect(list.find((each) => each.id === sibling.id)?.status.kind).toBe("recording");
  });

  it("starts the next schedule as soon as a timed-out capture releases its connection", async () => {
    const { recordings, listing, programmePlan, channel, clockTo, dataDir, subscriptionId } =
      await scheduling();

    const { next } = await listing();
    await recordings.schedule(programmePlan(next));
    const at = new Date(next.start);

    const sibling = await recordings.schedule(siblingAt(channel(TRACKS), at, 30));

    const { entered, release } = holdFirstCapture(dataDir);

    try {
      await clockTo(next.start);
      await entered.promise;
      expect((await recordings.connections(subscriptionId)).uses).toEqual(["recording"]);
      await clockTo(next.start + 151_000);
      await until(recordings.list, (list) => list.some((each) => each.status.kind === "missed"));
      await recordings.check();
      // Queued behind the held start, never asked: it waits, and starts once that start lets go.
      expect((await recordings.schedules()).find((each) => each.id === sibling.id)?.status).toEqual(
        {
          kind: "waiting",
          holders: [{ kind: "schedule", title: next.title, until: next.stop }],
        },
      );
    } finally {
      release.resolve();
    }

    const list = await until(
      recordings.list,
      (list) =>
        list.some(
          (each) => each.scheduled?.schedule === sibling.id && each.status.kind === "recording",
        ),
      2000,
    );

    expect(list.find((each) => each.scheduled?.schedule === sibling.id)).toMatchObject({
      status: { kind: "recording" },
      scheduled: { late: "busy" },
    });
  });

  it("names a paused recording while its resume owns admission", async () => {
    const { recordings, channel, clockTo, dataDir } = await scheduling();
    const stop = Date.now() + 30 * MINUTE;
    const answer = await recordings.start(channel(GUIDED), stop, {});

    if (answer.kind !== "started") throw new Error("Not started");
    await recordings.suspend();
    const at = new Date(TEN_PAST + 2 * MINUTE);
    const sibling = await recordings.schedule(siblingAt(channel(TRACKS), at, 10));
    const { entered, release } = holdFirstCapture(dataDir);

    try {
      await clockTo(at.getTime());
      await entered.promise;
      await recordings.check();
      expect((await recordings.schedules()).find((each) => each.id === sibling.id)?.status).toEqual(
        {
          kind: "waiting",
          holders: [{ kind: "recording", title: answer.recording.title, until: stop }],
        },
      );
    } finally {
      release.resolve();
    }

    await until(recordings.list, (list) =>
      list.some((each) => each.id === answer.recording.id && each.status.kind === "recording"),
    );
    await recordings.check();
    expect((await recordings.schedules()).find((each) => each.id === sibling.id)?.status).toEqual({
      kind: "waiting",
      holders: [{ kind: "recording", title: answer.recording.title, until: stop }],
    });
  });

  it("names a cancelled start until its folder cleanup releases admission", async () => {
    const { recordings, listing, programmePlan, channel, clockTo, dataDir, subscriptionId } =
      await scheduling();

    const { next } = await listing();
    await recordings.schedule(programmePlan(next));
    const sibling = await recordings.schedule(siblingAt(channel(TRACKS), new Date(next.start), 30));
    const opening = holdFirstCapture(dataDir);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const remove = fs.rm;

    const cleanup = vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
      if (options?.recursive && String(path).startsWith(join(dataDir, "recordings") + sep)) {
        entered.resolve();
        await release.promise;
      }

      return remove(path, options);
    });

    onTestFinished(() => {
      release.resolve();
      cleanup.mockRestore();
    });

    try {
      await clockTo(next.start);
      await opening.entered.promise;
      await clockTo(next.start + 151_000);
      opening.release.resolve();
      await entered.promise;
      expect((await recordings.connections(subscriptionId)).uses).toEqual([]);
      await recordings.check();
      expect((await recordings.schedules()).find((each) => each.id === sibling.id)?.status).toEqual(
        {
          kind: "waiting",
          holders: [{ kind: "schedule", title: next.title, until: next.stop }],
        },
      );
    } finally {
      opening.release.resolve();
      release.resolve();
    }

    await until(recordings.list, (list) =>
      list.some(
        (each) => each.scheduled?.schedule === sibling.id && each.status.kind === "recording",
      ),
    );
  });

  it("keeps an unread guide after relaunch planned without inventing connection holders", async () => {
    const { recordings, listing, programmePlan, dataDir, subscriptionId, quit } =
      await scheduling();

    const { next } = await listing();
    const saved = await recordings.schedule(programmePlan(next));
    await quit();
    vi.setSystemTime(next.start + 3 * MINUTE);
    const again = await app(dataDir);
    onTestFinished(again.quit);
    const guide = await again.runtime.runPromise(Guide);

    const lookup = vi
      .spyOn(guide, "startingAt")
      .mockReturnValue(Effect.succeed({ kind: "unknown" }));

    onTestFinished(() => lookup.mockRestore());
    await again.library.refresh(subscriptionId);
    await again.recordings.check();
    expect(
      (await again.recordings.schedules()).find((each) => each.id === saved.id)?.status,
    ).toEqual({ kind: "planned" });
    expect(await again.recordings.list()).toEqual([]);
    lookup.mockRestore();
    await again.guide.refresh(subscriptionId);
    await again.recordings.check();

    const list = await until(again.recordings.list, (list) =>
      list.some(
        (each) => each.scheduled?.schedule === saved.id && each.status.kind === "recording",
      ),
    );

    expect(list.find((each) => each.scheduled?.schedule === saved.id)).toMatchObject({
      scheduled: { late: "away" },
    });
  });

  it("keeps Watch refusal as the earliest cause after sleep", async () => {
    const { recordings, playback, channel, listing, programmePlan, clockTo } = await scheduling();
    const watching = await playback.open(channel(TRACKS), ["h264", "aac"]);
    const player = await fetch(watching.url);
    await player.body?.getReader().read();
    const { next } = await listing();
    const saved = await recordings.schedule(programmePlan(next));
    await clockTo(next.start);
    await until(recordings.schedules, (list) =>
      list.some((each) => each.status.kind === "waiting"),
    );
    await recordings.suspend();
    await clockTo(next.start + 3 * MINUTE);
    await playback.close(watching.sessionId);
    await clockTo(next.start + 4 * MINUTE);

    const list = await until(recordings.list, (list) =>
      list.some((each) => each.status.kind === "recording"),
    );

    expect(list.find((each) => each.scheduled?.schedule === saved.id)).toMatchObject({
      scheduled: { late: "busy" },
    });
  });

  it("keeps Watch refusal when sleep interrupts a retry guide lookup", async () => {
    const { runtime, recordings, playback, channel, clockTo } = await scheduling();
    const guide = await runtime.runPromise(Guide);
    const watching = await playback.open(channel(TRACKS), ["h264", "aac"]);
    const player = await fetch(watching.url);
    await player.body?.getReader().read();
    const at = new Date(TEN_PAST + 2 * MINUTE);
    const saved = await recordings.schedule(siblingAt(channel(GUIDED), at, 30));
    await clockTo(at.getTime());
    await until(recordings.schedules, (list) =>
      list.some((each) => each.id === saved.id && each.status.kind === "waiting"),
    );

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const schedule = guide.schedule;

    const lookup = vi.spyOn(guide, "schedule").mockImplementation((channel, from, to) =>
      to !== from + 1
        ? schedule(channel, from, to)
        : Effect.promise(async () => {
            entered.resolve();
            await release.promise;

            return [];
          }),
    );

    onTestFinished(() => {
      release.resolve();
      lookup.mockRestore();
    });
    await clockTo(at.getTime() + 11_000);
    await entered.promise;
    await recordings.suspend();
    release.resolve();
    lookup.mockRestore();
    await playback.close(watching.sessionId);
    await clockTo(at.getTime() + 3 * MINUTE);

    const list = await until(recordings.list, (list) =>
      list.some(
        (each) => each.scheduled?.schedule === saved.id && each.status.kind === "recording",
      ),
    );

    expect(list.find((each) => each.scheduled?.schedule === saved.id)).toMatchObject({
      scheduled: { late: "busy" },
    });
  });

  it("keeps Watch refusal when sleep interrupts a retry before start registration", async () => {
    const { runtime, recordings, playback, channel, listing, programmePlan, clockTo } =
      await scheduling();

    const guide = await runtime.runPromise(Guide);
    const watching = await playback.open(channel(TRACKS), ["h264", "aac"]);
    const player = await fetch(watching.url);
    await player.body?.getReader().read();
    const { next } = await listing();
    const saved = await recordings.schedule(programmePlan(next));
    await clockTo(next.start);

    const waiting = await until(recordings.schedules, (list) =>
      list.some((each) => each.id === saved.id && each.status.kind === "waiting"),
    );

    expect(waiting.find((each) => each.id === saved.id)?.status.kind).toBe("waiting");

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const startingAt = guide.startingAt;

    const lookup = vi.spyOn(guide, "startingAt").mockImplementation((channel, at) =>
      Effect.andThen(
        Effect.promise(async () => {
          entered.resolve();
          await release.promise;
        }),
        startingAt(channel, at),
      ),
    );

    onTestFinished(() => {
      release.resolve();
      lookup.mockRestore();
    });

    const checking = clockTo(next.start + 11_000);
    await entered.promise;
    await recordings.suspend();
    release.resolve();
    await checking;
    lookup.mockRestore();
    await playback.close(watching.sessionId);
    await clockTo(next.start + 3 * MINUTE);

    const list = await until(recordings.list, (list) =>
      list.some(
        (each) => each.scheduled?.schedule === saved.id && each.status.kind === "recording",
      ),
    );

    expect(list.find((each) => each.scheduled?.schedule === saved.id)).toMatchObject({
      scheduled: { late: "busy" },
    });
  });

  it("keeps an earlier busy reason when sleep interrupts its retry capture", async () => {
    const { recordings, listing, programmePlan, channel, clockTo, dataDir } = await scheduling();
    const { next } = await listing();
    const first = await recordings.schedule(programmePlan(next));
    const sibling = await recordings.schedule(siblingAt(channel(TRACKS), new Date(next.start), 30));
    await clockTo(next.start);

    const list = await until(recordings.list, (list) =>
      list.some(
        (each) => each.scheduled?.schedule === first.id && each.status.kind === "recording",
      ),
    );

    await recordings.check();
    expect((await recordings.schedules()).find((each) => each.id === sibling.id)?.status.kind).toBe(
      "waiting",
    );
    const hold = holdFirstCapture(dataDir);
    await recordings.stop(list.find((each) => each.scheduled?.schedule === first.id)!.id);
    await clockTo(next.start + MINUTE);
    await hold.entered.promise;
    const sleeping = recordings.suspend();
    hold.release.resolve();
    await sleeping;
    await clockTo(next.start + 3 * MINUTE);

    const resumed = await until(recordings.list, (list) =>
      list.some(
        (each) => each.scheduled?.schedule === sibling.id && each.status.kind === "recording",
      ),
    );

    expect(resumed.find((each) => each.scheduled?.schedule === sibling.id)).toMatchObject({
      scheduled: { late: "busy" },
    });
  });

  it("keeps an occurrence that expired before sleep missed as busy", async () => {
    const { recordings, listing, programmePlan, channel, clockTo } = await scheduling();
    const { next } = await listing();
    const first = await recordings.schedule(programmePlan(next));
    const sibling = await recordings.schedule(siblingAt(channel(TRACKS), new Date(next.start), 1));
    await clockTo(next.start);
    await until(recordings.list, (list) =>
      list.some(
        (each) => each.scheduled?.schedule === first.id && each.status.kind === "recording",
      ),
    );
    await recordings.check();
    expect((await recordings.schedules()).find((each) => each.id === sibling.id)?.status.kind).toBe(
      "waiting",
    );
    vi.setSystemTime(next.start + 61_000);
    await recordings.suspend();
    await clockTo(next.start + 3 * MINUTE);

    const list = await until(recordings.list, (list) =>
      list.some((each) => each.scheduled?.schedule === sibling.id),
    );

    expect(list.find((each) => each.scheduled?.schedule === sibling.id)).toMatchObject({
      status: { kind: "missed", why: "busy" },
    });
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "keeps the earliest cause across sleep (already queued: %s, expires: %s)",
    async (queued, expires) => {
      const { recordings, listing, programmePlan, channel, clockTo } = await scheduling();
      const { next } = await listing();
      const first = await recordings.schedule(programmePlan(next));
      const at = new Date(next.start);

      const sibling = await recordings.schedule(siblingAt(channel(TRACKS), at, expires ? 1 : 30));

      if (queued) {
        await clockTo(next.start);
        await until(recordings.schedules, (list) =>
          list.some((each) => each.id === sibling.id && each.status.kind === "waiting"),
        );
      }

      await recordings.suspend();
      await clockTo(next.start + 3 * MINUTE);

      const list = await until(recordings.list, (list) =>
        list.some(
          (each) => each.scheduled?.schedule === first.id && each.status.kind === "recording",
        ),
      );

      if (expires) {
        const missed = await until(recordings.list, (list) =>
          list.some((each) => each.scheduled?.schedule === sibling.id),
        );

        expect(missed.find((each) => each.scheduled?.schedule === sibling.id)).toMatchObject({
          status: { kind: "missed", why: queued ? "busy" : "away" },
          scheduled: { late: queued ? "busy" : "away" },
        });

        return;
      }

      const recording = list.find((each) => each.scheduled?.schedule === first.id)!;
      await recordings.stop(recording.id);
      await clockTo(next.start + 4 * MINUTE);

      const resumed = await until(recordings.list, (list) =>
        list.some(
          (each) => each.scheduled?.schedule === sibling.id && each.status.kind === "recording",
        ),
      );

      expect(resumed.find((each) => each.scheduled?.schedule === sibling.id)).toMatchObject({
        status: { kind: "recording" },
        scheduled: { late: queued ? "busy" : "away" },
      });
    },
  );

  it("keeps a queued sibling late as away after relaunch during its broadcast", async () => {
    const { recordings, listing, programmePlan, channel, dataDir, subscriptionId, quit } =
      await scheduling();

    const { next } = await listing();
    await recordings.schedule(programmePlan(next));
    const at = new Date(next.start);

    const sibling = await recordings.schedule(siblingAt(channel(TRACKS), at, 30));

    await quit();

    const { entered, release } = holdFirstCapture(dataDir);

    vi.setSystemTime(next.start + 3 * MINUTE);
    const again = await app(dataDir);
    onTestFinished(again.quit);

    try {
      await again.library.refresh(subscriptionId);
      await again.recordings.check();
      await entered.promise;
      // The sibling's broadcast began while closed, even though it now queues behind a start.
      vi.setSystemTime(next.start + 6 * MINUTE);
      await again.recordings.check();
      await until(again.recordings.list, (list) =>
        list.some((each) => each.status.kind === "missed"),
      );
    } finally {
      release.resolve();
    }

    const list = await until(again.recordings.list, (list) =>
      list.some(
        (each) => each.scheduled?.schedule === sibling.id && each.status.kind === "recording",
      ),
    );

    expect(list.find((each) => each.scheduled?.schedule === sibling.id)).toMatchObject({
      status: { kind: "recording" },
      scheduled: { late: "away" },
    });
  });

  it("misses a schedule as busy when its whole time passes behind another start on its connection", async () => {
    const { recordings, listing, programmePlan, channel, clockTo, dataDir } = await scheduling();

    const { next } = await listing();
    await recordings.schedule(programmePlan(next));
    const at = new Date(next.start);

    const sibling = await recordings.schedule(siblingAt(channel(TRACKS), at, 1));

    const { entered, release } = holdFirstCapture(dataDir);

    try {
      await clockTo(next.start);
      await entered.promise;
      await clockTo(next.start + 61_000);

      const list = await until(recordings.list, (list) =>
        list.some((each) => each.scheduled?.schedule === sibling.id),
      );

      expect(list.find((each) => each.scheduled?.schedule === sibling.id)).toMatchObject({
        status: { kind: "missed", why: "busy" },
        scheduled: { late: "busy" },
      });
    } finally {
      // The held start lets go, so the app can quit.
      release.resolve();
    }
  });

  it("starts a second scheduled recording on a spare connection while the first is stalled, and queues a third", async () => {
    const { provider, recordings, listing, programmePlan, channel, clockTo, dataDir } =
      await scheduling({ maxConnections: 2 });

    const { next } = await listing();
    const first = await recordings.schedule(programmePlan(next));
    const at = new Date(next.start);
    const second = await recordings.schedule(siblingAt(channel(TRACKS), at, 30));

    const third = await recordings.schedule({
      ...siblingAt(channel("TEST | H.264 + MP2"), at, 30),
      title: "Third",
    });

    // Hold only `first`'s folder so scheduling order under load cannot stall `second` instead.
    const entered = Promise.withResolvers<number>();
    void entered.promise.catch(() => {});
    const release = Promise.withResolvers<void>();
    const make = fs.mkdir;
    const prefix = join(dataDir, "recordings") + sep;
    const inventory = join(dataDir, "recordings", "recordings.json");
    let held = false;

    const opening = vi.spyOn(fs, "mkdir").mockImplementation(async (path, options) => {
      const target = String(path);

      if (!held && target.startsWith(prefix)) {
        const id = target.slice(prefix.length).split(sep)[0];
        let saved: Awaited<ReturnType<typeof readRecordings>>;

        try {
          saved = await readRecordings(inventory);
        } catch (error) {
          entered.reject(
            new Error(`Could not inspect recordings inventory for ${target}: ${String(error)}`),
          );
          throw error;
        }

        if (saved.kind === "refused") {
          const error = new Error(
            `Recordings inventory was unreadable while matching ${target} against ${first.id}`,
          );

          entered.reject(error);
          throw error;
        }

        if (
          !held &&
          saved.items.some((each) => each.id === id && each.scheduled?.schedule === first.id)
        ) {
          held = true;
          entered.resolve(Date.now());
          await release.promise;
        }
      }

      return make(path, options);
    });

    onTestFinished(() => {
      release.resolve();
      opening.mockRestore();
    });

    try {
      await clockTo(next.start);
      const startedAt = await entered.promise;

      const recorded = await until(recordings.list, (list) =>
        list.some(
          (each) => each.scheduled?.schedule === second.id && each.status.kind === "recording",
        ),
      );

      expect(recorded.find((each) => each.scheduled?.schedule === second.id)).toMatchObject({
        status: { kind: "recording" },
        scheduled: { late: null },
      });

      await clockTo(startedAt + 10_000);
      const shown = await recordings.schedules();

      expect(shown.find((each) => each.id === first.id)?.status).toEqual({
        kind: "retrying",
        why: "disk",
      });

      const waiting = shown.find((each) => each.id === third.id)?.status;
      expect(waiting?.kind).toBe("waiting");

      if (waiting?.kind === "waiting") {
        expect(waiting.holders).toHaveLength(2);
        expect(waiting.holders).toEqual(
          expect.arrayContaining([
            { kind: "schedule", title: next.title, until: next.stop },
            { kind: "recording", title: "Sibling", until: next.start + 30 * MINUTE },
          ]),
        );
      }

      expect(provider.activeStreams()).toBe(1);
    } finally {
      release.resolve();
    }

    await until(
      recordings.list,
      (list) =>
        list.some(
          (each) => each.scheduled?.schedule === first.id && each.status.kind === "recording",
        ) &&
        list.some(
          (each) => each.scheduled?.schedule === second.id && each.status.kind === "recording",
        ),
    );
    expect(provider.activeStreams()).toBe(2);
    expect((await recordings.schedules()).find((each) => each.id === third.id)?.status.kind).toBe(
      "waiting",
    );
  });

  it("respects Watch without preemption while a first start stalls in guide lookup, then uses the freed slot", async () => {
    const { runtime, provider, recordings, playback, channel, clockTo } = await scheduling({
      maxConnections: 2,
      // Watch repairs its sound, for which ffmpeg waits until it read enough of it.
      streams: atOnce,
    });

    const guide = await runtime.runPromise(Guide);
    const watching = await playback.open(channel("TEST | H.264 + MP2"), ["h264", "aac"]);
    const player = await fetch(watching.url);
    await player.body?.getReader().read();

    const at = new Date(TEN_PAST + 2 * MINUTE);

    const first = await recordings.schedule({
      ...siblingAt(channel(GUIDED), at, 30),
      title: "First",
    });

    const second = await recordings.schedule({
      ...siblingAt(channel(TRACKS), at, 30),
      title: "Second",
    });

    const entered = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const schedule = guide.schedule;
    let held = false;

    const lookup = vi.spyOn(guide, "schedule").mockImplementation((ch, from, to) => {
      if (held || to !== from + 1) return schedule(ch, from, to);
      held = true;

      return Effect.promise(async () => {
        entered.resolve(Date.now());
        await release.promise;

        return [];
      });
    });

    onTestFinished(() => {
      release.resolve();
      lookup.mockRestore();
    });

    try {
      await clockTo(at.getTime());
      const startedAt = await entered.promise;
      await clockTo(startedAt + 10_000);

      const shown = await recordings.schedules();
      expect(shown.find((each) => each.id === first.id)?.status).toEqual({
        kind: "retrying",
        why: "stream",
      });

      const waiting = shown.find((each) => each.id === second.id)?.status;
      expect(waiting?.kind).toBe("waiting");

      if (waiting?.kind === "waiting") {
        expect(waiting.holders).toEqual(
          expect.arrayContaining([
            { kind: "schedule", title: "First", until: at.getTime() + 30 * MINUTE },
            { kind: "watch" },
          ]),
        );
      }

      expect(provider.activeStreams()).toBe(1);
      await playback.close(watching.sessionId);
      await clockTo(startedAt + 20_000);

      await until(recordings.list, (list) =>
        list.some(
          (each) => each.scheduled?.schedule === second.id && each.status.kind === "recording",
        ),
      );
      expect(provider.activeStreams()).toBe(1);
    } finally {
      release.resolve();
    }

    await until(recordings.list, (list) =>
      list.some(
        (each) => each.scheduled?.schedule === first.id && each.status.kind === "recording",
      ),
    );
    expect(provider.activeStreams()).toBe(2);
  });

  it("treats an unknown provider connection limit conservatively as one", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(TEN_PAST);
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const provider = await fakeProvider({
      channels: 30,
      live: true,
      maxConnections: 2,
      slotReleaseMs: 0,
    });

    const host = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", provider.url);

      if (url.pathname !== "/player_api.php" || url.searchParams.has("action")) {
        response.writeHead(307, { Location: url.href }).end();

        return;
      }

      const answer = (await (await fetch(url)).json()) as { user_info: object };
      const user_info = { ...answer.user_info, max_connections: "" };
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ ...answer, user_info }));
    });

    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      host.closeAllConnections();
      host.close();
    });
    const address = host.address();

    if (!address || arkType.keywords.string.root.allows(address)) throw new Error("No address");
    const dataDir = await tempDir();
    const started = await app(dataDir);
    onTestFinished(started.quit);

    const { id: subscriptionId } = await started.subscriptions.add({
      ...demoLogin(provider),
      server: `http://127.0.0.1:${address.port}`,
    });

    await started.library.refresh(subscriptionId);
    await started.guide.refresh(subscriptionId);

    const channel = (name: string) => ({
      subscriptionId,
      id: String(provider.catalogue.channels.find((each) => each.name === name)!.streamId),
    });

    const at = new Date(TEN_PAST + 2 * MINUTE);
    await started.recordings.schedule(siblingAt(channel(GUIDED), at, 30));
    const second = await started.recordings.schedule(siblingAt(channel(TRACKS), at, 30));
    const { entered, release } = holdFirstCapture(dataDir);

    try {
      vi.setSystemTime(at.getTime());
      await started.recordings.check();
      await entered.promise;
      await started.recordings.check();
      expect(
        (await started.recordings.schedules()).find((each) => each.id === second.id)?.status.kind,
      ).toBe("waiting");
      expect(provider.activeStreams()).toBe(0);
    } finally {
      release.resolve();
    }

    await until(started.recordings.list, (list) =>
      list.some((each) => each.status.kind === "recording"),
    );
    expect(provider.activeStreams()).toBe(1);
  });

  it("clears stale reason and absence history when a rule schedule is dropped and restored", async () => {
    const { provider, guide, recordings, playback, listing, channel, subscriptionId, clockTo } =
      await scheduling();

    const { next } = await listing();
    const guideId = provider.catalogue.channels.find((each) => each.name === GUIDED)!.guideId!;
    const laterStart = next.stop + 30 * MINUTE;
    const laterStop = laterStart + 30 * MINUTE;

    const guideWithBoth =
      `<tv><channel id="${guideId}"><display-name>Test</display-name></channel>` +
      `<programme channel="${guideId}" start="${xmltvTime(next.start)}" stop="${xmltvTime(next.stop)}"><title>${next.title}</title></programme>` +
      `<programme channel="${guideId}" start="${xmltvTime(laterStart)}" stop="${xmltvTime(laterStop)}"><title>${next.title}</title></programme></tv>`;

    const guideWithoutNext =
      `<tv><channel id="${guideId}"><display-name>Test</display-name></channel>` +
      `<programme channel="${guideId}" start="${xmltvTime(next.start)}" stop="${xmltvTime(next.stop)}"><title>Breaking Special</title></programme>` +
      `<programme channel="${guideId}" start="${xmltvTime(laterStart)}" stop="${xmltvTime(laterStop)}"><title>${next.title}</title></programme></tv>`;

    provider.serveGuide(guideWithBoth);
    await guide.refresh(subscriptionId);
    await recordings.saveRule({
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });
    await recordings.check();
    const airing = (await recordings.schedules()).find((each) => each.next?.start === next.start)!;
    expect(airing).toBeDefined();

    // Sleep past the airing's start while Watch holds the connection so absent, why and tried are all set.
    const watching = await playback.open(channel(TRACKS), ["h264", "aac"]);
    const player = await fetch(watching.url);
    await player.body?.getReader().read();
    await recordings.suspend();
    await clockTo(next.start + 3 * MINUTE);
    await until(recordings.schedules, (list) =>
      list.some((each) => each.id === airing.id && each.status.kind === "waiting"),
    );

    // Drop the airing from the guide (leaving the later match) so reconcileRules removes its schedule.
    provider.serveGuide(guideWithoutNext);
    await guide.refresh(subscriptionId);
    await recordings.check();
    expect((await recordings.schedules()).some((each) => each.id === airing.id)).toBe(false);

    // Close Watch and restore the airing: the re-added rule schedule must not inherit stale busy/away state.
    await playback.close(watching.sessionId);
    provider.serveGuide(guideWithBoth);
    await guide.refresh(subscriptionId);
    await recordings.check();

    const list = await until(recordings.list, (list) =>
      list.some(
        (each) => each.scheduled?.schedule === airing.id && each.status.kind === "recording",
      ),
    );

    expect(list.find((each) => each.scheduled?.schedule === airing.id)).toMatchObject({
      status: { kind: "recording" },
      scheduled: { late: null },
    });
  });

  it("keeps a schedule's waiting state when cancel write fails, and drops stale state when shifted or cancelled", async () => {
    const { recordings, playback, listing, programmePlan, channel, dataDir, clockTo } =
      await scheduling();

    const { next } = await listing();
    const saved = await recordings.schedule(programmePlan(next));
    const watching = await playback.open(channel(TRACKS), ["h264", "aac"]);
    const player = await fetch(watching.url);
    await player.body?.getReader().read();
    await recordings.suspend();
    await clockTo(next.start + 3 * MINUTE);
    await until(recordings.schedules, (list) =>
      list.some((each) => each.id === saved.id && each.status.kind === "waiting"),
    );

    const move = fs.rename;

    const failWrite = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === join(dataDir, "recordings", "schedules.json")) throw new Error("disk full");
      await move(from, to);
    });

    onTestFinished(() => failWrite.mockRestore());
    await expect(recordings.cancel(saved.id)).rejects.toThrow();
    expect((await recordings.schedules()).find((each) => each.id === saved.id)?.status.kind).toBe(
      "waiting",
    );
    failWrite.mockRestore();

    // Shifting the occurrence's padded start away and back clears stale retry/reason/absence history.
    await recordings.schedule(programmePlan(next, { before: 2, after: 0 }), saved.id);
    await playback.close(watching.sessionId);
    await recordings.schedule(programmePlan(next, { before: 0, after: 0 }), saved.id);

    const recorded = await until(recordings.list, (list) =>
      list.some(
        (each) => each.scheduled?.schedule === saved.id && each.status.kind === "recording",
      ),
    );

    expect(recorded.find((each) => each.scheduled?.schedule === saved.id)).toMatchObject({
      status: { kind: "recording" },
      scheduled: { late: null },
    });

    await recordings.cancel(saved.id);
    expect(await recordings.schedules()).toEqual([]);
  });

  it("does not mark a second start as a stream failure when sleep lands during capacity check", async () => {
    const { runtime, recordings, listing, programmePlan, channel, clockTo } = await scheduling({
      maxConnections: 2,
    });

    const coordination = await runtime.runPromise(PlaybackCoordination);
    const { next } = await listing();
    await recordings.schedule(programmePlan(next));
    const second = await recordings.schedule(siblingAt(channel(TRACKS), new Date(next.start), 1));

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const originalUses = coordination.uses;
    let intercepted = false;

    const usesSpy = vi.spyOn(coordination, "uses").mockImplementation((sub) => {
      if (intercepted) return originalUses(sub);
      intercepted = true;

      return Effect.andThen(
        Effect.promise(async () => {
          entered.resolve();
          await release.promise;
        }),
        originalUses(sub),
      );
    });

    onTestFinished(() => {
      release.resolve();
      usesSpy.mockRestore();
    });

    const checking = clockTo(next.start);
    await entered.promise;
    await recordings.suspend();
    release.resolve();
    await checking;
    usesSpy.mockRestore();

    // Wake after the 1-minute slot ended: it must settle as away, never as a stream failure.
    await clockTo(next.start + 3 * MINUTE);

    const list = await until(recordings.list, (list) =>
      list.some((each) => each.scheduled?.schedule === second.id && each.status.kind === "missed"),
    );

    expect(list.find((each) => each.scheduled?.schedule === second.id)).toMatchObject({
      status: { kind: "missed", why: "away" },
    });
  });

  it.each(["guide", "disk", "provider"] as const)(
    "releases a stalled scheduled start on cancel in the %s phase without overbooking",
    async (phase) => {
      let opened = 0;
      const streamEntered = Promise.withResolvers<void>();
      const streamRelease = Promise.withResolvers<void>();

      const { runtime, provider, recordings, listing, programmePlan, channel, clockTo, dataDir } =
        await scheduling(
          phase === "provider"
            ? {
                streams: (ch, out, signal) => {
                  if (++opened !== 1) return liveStreams(ch, out, signal);
                  streamEntered.resolve();
                  void streamRelease.promise.then(() => {
                    if (!signal.aborted) liveStreams(ch, out, signal);
                  });
                },
              }
            : undefined,
        );

      onTestFinished(() => streamRelease.resolve());
      const { next } = await listing();
      const at = new Date(next.start);

      const first = await recordings.schedule(
        phase === "guide"
          ? { ...siblingAt(channel(GUIDED), at, 30), title: "First" }
          : programmePlan(next),
      );

      const second = await recordings.schedule({
        ...siblingAt(channel(TRACKS), at, 30),
        title: "Second",
      });

      const phaseEntered = Promise.withResolvers<void>();
      const phaseRelease = Promise.withResolvers<void>();
      const cleanupEntered = Promise.withResolvers<void>();
      const cleanupRelease = Promise.withResolvers<void>();

      if (phase === "guide") {
        const guide = await runtime.runPromise(Guide);
        const schedule = guide.schedule;
        let held = false;

        const lookup = vi.spyOn(guide, "schedule").mockImplementation((ch, from, to) => {
          if (held || to !== from + 1) return schedule(ch, from, to);
          held = true;

          return Effect.promise(async () => {
            phaseEntered.resolve();
            await phaseRelease.promise;

            return [];
          });
        });

        onTestFinished(() => {
          phaseRelease.resolve();
          lookup.mockRestore();
        });
      } else if (phase === "disk") {
        const make = fs.mkdir;
        let held = false;

        const opening = vi.spyOn(fs, "mkdir").mockImplementation(async (path, options) => {
          const target = String(path);

          if (!held && target.startsWith(join(dataDir, "recordings") + sep)) {
            held = true;
            phaseEntered.resolve();
            await phaseRelease.promise;
          }

          return make(path, options);
        });

        onTestFinished(() => {
          phaseRelease.resolve();
          opening.mockRestore();
        });
      } else {
        const remove = fs.rm;
        let holdCleanup = true;

        const removing = vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
          const target = String(path);

          if (
            holdCleanup &&
            options?.recursive === true &&
            target.startsWith(join(dataDir, "recordings") + sep)
          ) {
            cleanupEntered.resolve();
            await cleanupRelease.promise;
          }

          return remove(path, options);
        });

        onTestFinished(() => {
          holdCleanup = false;
          cleanupRelease.resolve();
          removing.mockRestore();
        });
      }

      try {
        await clockTo(next.start);

        if (phase === "provider") await streamEntered.promise;
        else await phaseEntered.promise;

        await until(recordings.schedules, (list) =>
          list.some((each) => each.id === second.id && each.status.kind === "waiting"),
        );

        await recordings.cancel(first.id);
        expect((await recordings.schedules()).some((each) => each.id === first.id)).toBe(false);

        if (phase === "guide") {
          // Guide lookup holds no provider or disk resource, so the slot frees immediately.
          const recorded = await until(recordings.list, (list) =>
            list.some(
              (each) => each.scheduled?.schedule === second.id && each.status.kind === "recording",
            ),
          );

          expect(recorded).toHaveLength(1);
          expect(provider.streamRequests()).toBe(1);
          phaseRelease.resolve();
          await recordings.check();
          expect(await recordings.list()).toHaveLength(1);
          expect(provider.streamRequests()).toBe(1);

          return;
        }

        if (phase === "disk") {
          // While disk setup/cleanup is still running, the slot stays reserved with no overbooking.
          await recordings.check();
          expect(
            (await recordings.schedules()).find((each) => each.id === second.id)?.status.kind,
          ).toBe("waiting");
          expect(provider.streamRequests()).toBe(0);
          phaseRelease.resolve();
        } else {
          // Provider request aborts, and while dropStart folder cleanup runs after connection
          // release, the slot must remain reserved so the next schedule cannot overbook.
          expect(await allClosed(provider)).toBe(true);
          await cleanupEntered.promise;
          expect((await recordings.connections(channel(GUIDED).subscriptionId)).uses).toEqual([]);
          await recordings.check();
          expect(
            (await recordings.schedules()).find((each) => each.id === second.id)?.status.kind,
          ).toBe("waiting");
          expect(opened).toBe(1);
          cleanupRelease.resolve();
        }

        const recorded = await until(recordings.list, (list) =>
          list.some(
            (each) => each.scheduled?.schedule === second.id && each.status.kind === "recording",
          ),
        );

        expect(recorded).toHaveLength(1);
        expect(recorded[0]).toMatchObject({
          scheduled: { schedule: second.id },
          status: { kind: "recording" },
        });

        if (phase === "disk") expect(provider.streamRequests()).toBe(1);
        else {
          streamRelease.resolve();
          await recordings.check();
          expect(opened).toBe(2);
        }

        expect(await recordings.list()).toHaveLength(1);

        const dirs = (await readdir(join(dataDir, "recordings"))).filter(
          (name) => !name.includes("."),
        );

        expect(dirs).toEqual([recorded[0]!.id]);
      } finally {
        phaseRelease.resolve();
        cleanupRelease.resolve();
        streamRelease.resolve();
      }
    },
  );

  it("does not activate a cancelled scheduled start when capture opens during cancel", async ({
    signal,
  }) => {
    let opened = 0;
    let source: Writable | undefined;
    const { promise: asked, resolve: arrived } = Promise.withResolvers<void>();

    const { provider, dataDir, recordings, listing, programmePlan, channel, clockTo } =
      await scheduling({
        streams: (ch, out, streamSignal) => {
          if (++opened !== 1) return liveStreams(ch, out, streamSignal);
          source = out;
          out.write(Buffer.alloc(0));
          arrived();
        },
      });

    const { next } = await listing();
    const folder = join(dataDir, "recordings");
    const { promise: written, resolve: wrote } = Promise.withResolvers<void>();
    const { promise: cancelled, resolve: allowWrite } = Promise.withResolvers<void>();
    const opening = fs.open;
    let intercepted = false;

    const opens = vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
      const file = await opening(path, flags, mode);

      if (intercepted || !String(path).startsWith(folder) || !String(path).endsWith(".ts"))
        return file;
      intercepted = true;
      const write = file.write.bind(file);

      return Object.assign(file, {
        write: async (...args: Parameters<typeof write>) => {
          const done = await write(...args);
          wrote();
          await cancelled;

          return done;
        },
      });
    });

    const cleanup = () => {
      allowWrite();
      signal.removeEventListener("abort", cleanup);
      opens.mockRestore();
    };

    signal.addEventListener("abort", cleanup, { once: true });

    try {
      const first = await recordings.schedule(programmePlan(next));

      const second = await recordings.schedule({
        ...siblingAt(channel(TRACKS), new Date(next.start), 30),
        title: "Second",
      });

      await clockTo(next.start);
      await asked;
      source!.write(fixture("h264-aac.mpegts"));
      await written;
      await recordings.cancel(first.id);
      allowWrite();

      const recorded = await until(recordings.list, (list) =>
        list.some(
          (each) => each.scheduled?.schedule === second.id && each.status.kind === "recording",
        ),
      );

      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        scheduled: { schedule: second.id },
        status: { kind: "recording" },
      });
      expect(provider.activeStreams()).toBe(1);

      const dirs = await until(
        () => readdir(folder),
        (names) => names.filter((name) => !name.includes(".")).length === 1,
      );

      expect(dirs.filter((name) => !name.includes("."))).toEqual([recorded[0]!.id]);
    } finally {
      cleanup();
    }
  });

  it("preserves an already active recording when its schedule is cancelled during activation save", async () => {
    const { provider, recordings, listing, programmePlan, clockTo, dataDir } = await scheduling();
    const { next } = await listing();
    const saved = await recordings.schedule(programmePlan(next));

    const move = fs.rename;
    const saveEntered = Promise.withResolvers<void>();
    const saveRelease = Promise.withResolvers<void>();
    let inventoryWrites = 0;

    const writes = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === join(dataDir, "recordings", "recordings.json") && ++inventoryWrites === 2) {
        saveEntered.resolve();
        await saveRelease.promise;
      }

      await move(from, to);
    });

    onTestFinished(() => {
      saveRelease.resolve();
      writes.mockRestore();
    });

    await clockTo(next.start);
    await saveEntered.promise;
    // The capture has already activated, while the post-activation inventory save is still running.
    await recordings.cancel(saved.id);
    expect(await recordings.schedules()).toEqual([]);
    saveRelease.resolve();
    await recordings.check();

    const list = await recordings.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      scheduled: { schedule: saved.id },
      status: { kind: "recording" },
    });
    expect(provider.activeStreams()).toBe(1);
  });

  it.each(["schedule", "rule", "rule-airing"] as const)(
    "keeps a stalled start alive when %s cancel persistence fails, and releases it on retry",
    async (kind) => {
      let opened = 0;
      const asked = Promise.withResolvers<void>();
      const aborted = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();

      const { provider, recordings, listing, programmePlan, channel, clockTo, dataDir } =
        await scheduling({
          streams: (ch, out, signal) => {
            if (++opened !== 1) return liveStreams(ch, out, signal);
            asked.resolve();
            signal.addEventListener("abort", () => aborted.resolve(), { once: true });
            void answer.promise.then(() => {
              if (!signal.aborted) liveStreams(ch, out, signal);
            });
          },
        });

      onTestFinished(() => answer.resolve());
      const { next } = await listing();

      let ruleId: string | undefined;
      let scheduleId: string;

      if (kind === "rule" || kind === "rule-airing") {
        const rule = await recordings.saveRule({
          title: next.title,
          channels: [channel(GUIDED)],
          padding: { before: 0, after: 0 },
        });

        ruleId = rule.id;
        await recordings.check();
        scheduleId = (await recordings.schedules()).find((each) => each.rule === rule.id)!.id;
      } else {
        scheduleId = (await recordings.schedule(programmePlan(next))).id;
      }

      const second = await recordings.schedule({
        ...siblingAt(channel(TRACKS), new Date(next.start), 30),
        title: "Second",
      });

      await clockTo(next.start);
      await asked.promise;

      const targetFile = join(
        dataDir,
        "recordings",
        kind === "schedule" ? "schedules.json" : "rules.json",
      );

      const move = fs.rename;

      const failWrite = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (to === targetFile) throw new Error("disk full");
        await move(from, to);
      });

      onTestFinished(() => failWrite.mockRestore());

      await expect(
        kind === "rule" ? recordings.cancelRule(ruleId!) : recordings.cancel(scheduleId),
      ).rejects.toThrow();

      // Failed persistence must keep the schedule saved and its stalled start untouched.
      expect((await recordings.schedules()).some((each) => each.id === scheduleId)).toBe(true);
      expect(provider.activeStreams()).toBe(1);
      await recordings.check();
      expect(
        (await recordings.schedules()).find((each) => each.id === second.id)?.status.kind,
      ).toBe("waiting");

      failWrite.mockRestore();

      if (kind === "rule") await recordings.cancelRule(ruleId!);
      else await recordings.cancel(scheduleId);

      expect((await recordings.schedules()).some((each) => each.id === scheduleId)).toBe(false);
      await aborted.promise;

      const recorded = await until(recordings.list, (list) =>
        list.some(
          (each) => each.scheduled?.schedule === second.id && each.status.kind === "recording",
        ),
      );

      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        scheduled: { schedule: second.id },
        status: { kind: "recording" },
      });
      expect(opened).toBe(2);
      expect(provider.activeStreams()).toBe(1);
      answer.resolve();
      await recordings.check();
      expect(await recordings.list()).toHaveLength(1);
    },
  );

  it.each([-10, 10])(
    "settles the original timed-out occurrence when the guide revises its end by %s minutes",
    async (minutes) => {
      const { recordings, provider, guide, subscriptionId, next, clockTo, answer } =
        await firstStartHeld();

      const id = provider.catalogue.channels.find((each) => each.name === GUIDED)!.guideId!;
      provider.serveGuide(
        `<tv><channel id="${id}"><display-name>Test</display-name></channel><programme channel="${id}" start="${xmltvTime(next.start)}" stop="${xmltvTime(next.stop + minutes * MINUTE)}"><title>${next.title}</title></programme></tv>`,
      );
      await guide.refresh(subscriptionId);
      await clockTo(next.start + 151_000);

      const list = await until(recordings.list, (list) =>
        list.some((each) => each.status.kind === "missed"),
      );

      expect(list).toMatchObject([
        { start: next.start, stop: next.stop, status: { kind: "missed", why: "stream" } },
      ]);
      expect(await recordings.schedules()).toEqual([]);
      answer();
    },
  );

  it.each([false, true])(
    "does not resume an inventory write that committed after its start deadline (recover before restart: %s)",
    async (recover) => {
      const { recordings, listing, programmePlan, clockTo, dataDir, quit, provider } =
        await scheduling();

      const { next } = await listing();
      await recordings.schedule(programmePlan(next));
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const move = fs.rename;
      let count = 0;

      const writes = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (to === join(dataDir, "recordings", "recordings.json")) {
          if (++count === 1) {
            entered.resolve();
            await release.promise;
          } else throw new Error("inventory unavailable");
        }

        await move(from, to);
      });

      onTestFinished(() => {
        release.resolve();
        writes.mockRestore();
      });
      await clockTo(next.start);
      await entered.promise;
      vi.setSystemTime(next.start + 150_000);
      const checking = recordings.check();
      await until(recordings.list, (list) => list.some((each) => each.status.kind === "missed"));
      release.resolve();
      await checking;
      await until(() => allClosed(provider), Boolean);
      const disk = await readRecordings(join(dataDir, "recordings", "recordings.json"));

      if (disk.kind !== "read" || disk.items.length !== 1) throw new Error("No pending inventory");
      const marker = join(dataDir, "recordings", disk.items[0]!.id, ".mrstreamer-failed");
      expect(await until(() => Promise.resolve(existsSync(marker)), Boolean)).toBe(true);

      const failedList = await until(
        recordings.list,
        (list) => list.length === 1 && list[0]?.status.kind === "missed",
        1000,
      );

      expect(failedList).toMatchObject([
        { status: { kind: "missed", why: "stream" }, unsaved: true },
      ]);

      if (recover) {
        writes.mockRestore();
        await recordings.check();
        const recovered = await recordings.list();
        expect(recovered).toHaveLength(1);
        expect(recovered).toMatchObject([{ status: { kind: "missed", why: "stream" } }]);
        expect(recovered[0]?.unsaved).toBeUndefined();
      }

      await quit();
      const relaunched = await app(dataDir);
      onTestFinished(relaunched.quit);
      await relaunched.recordings.check();
      expect(
        (await relaunched.recordings.list()).some(
          (each) => each.status.kind === "recording" || each.status.kind === "paused",
        ),
      ).toBe(false);
      const pending = await relaunched.recordings.list();
      expect(pending.length).toBeGreaterThan(0);
      expect(pending.every((each) => Boolean(each.unsaved) === !recover)).toBe(true);
      expect(await allClosed(provider)).toBe(true);
      writes.mockRestore();
      await relaunched.recordings.check();
      expect((await relaunched.recordings.list()).every((each) => !each.unsaved)).toBe(true);
    },
  );

  it("settles a rule deadline while its guide reconciliation and inventory writes fail", async () => {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();

    const { recordings, runtime, listing, channel, clockTo, dataDir } = await scheduling({
      streams: (channel, out, signal) => {
        asked.resolve();
        void answer.promise.then(() => liveStreams(channel, out, signal));
      },
    });

    onTestFinished(() => answer.resolve());
    const { next } = await listing();
    await recordings.saveRule({
      title: next.title,
      channels: [channel(GUIDED)],
      padding: { before: 0, after: 0 },
    });
    await recordings.check();
    const airing = (await recordings.schedules()).find((each) => each.next?.start === next.start)!;
    await clockTo(next.start);
    await asked.promise;
    const guide = await runtime.runPromise(Guide);

    const search = vi
      .spyOn(guide, "searchPage")
      .mockImplementation(() =>
        Effect.fail(new Failed({ error: { kind: "unexpected", detail: "Guide unavailable" } })),
      );

    const move = fs.rename;

    const writes = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === join(dataDir, "recordings", "recordings.json"))
        throw new Error("Inventory unavailable");
      await move(from, to);
    });

    onTestFinished(() => {
      search.mockRestore();
      writes.mockRestore();
    });
    await clockTo(next.start + 150_000);

    const list = await until(
      recordings.list,
      (list) => list.some((each) => each.status.kind === "missed"),
      2000,
    );

    expect(
      list.find((each) => each.scheduled?.schedule === airing.id && each.status.kind === "missed")
        ?.status,
    ).toEqual({ kind: "missed", why: "stream" });
    search.mockRestore();
    writes.mockRestore();
    answer.resolve();
    await clockTo(next.start + 180_000);
    const settled = await until(recordings.list, (list) => list.length === 1 && !list[0]?.unsaved);
    expect(settled).toMatchObject([{ status: { kind: "missed", why: "stream" } }]);
    expect(settled).toHaveLength(1);
  });

  /** A schedule of the next programme whose first stream request waits for `answer`. */
  async function firstStartHeld(remaining?: number) {
    let opened = 0;
    const { promise: asked, resolve: arrived } = Promise.withResolvers<void>();
    const { promise: gate, resolve: answer } = Promise.withResolvers<void>();

    const started = await scheduling({
      streams: (channel, out, signal) => {
        if (++opened !== 1) return liveStreams(channel, out, signal);
        arrived();
        void gate.then(() => liveStreams(channel, out, signal));
      },
    });

    onTestFinished(() => answer());
    const { next } = await started.listing();
    await started.recordings.schedule(started.programmePlan(next));
    await started.clockTo(remaining === undefined ? next.start : next.stop - remaining);
    await asked;

    return { ...started, next, answer, opened: () => opened };
  }

  it.each([
    { limit: 150_000, remaining: undefined, by: "its total start limit" },
    { limit: 30_000, remaining: 30_000, by: "its stop when sooner" },
  ])("settles a first unanswered start as missed at $by", async ({ limit, remaining }) => {
    const { provider, recordings, next, clockTo, opened, answer, dataDir, quit } =
      await firstStartHeld(remaining);

    const time = { start: next.start, stop: next.stop };
    const asked = remaining === undefined ? next.start : next.stop - remaining;

    await clockTo(asked + limit - 10_000);
    expect(provider.activeStreams()).toBe(1);
    expect(await recordings.schedules()).toMatchObject([
      { next: time, status: { kind: "retrying", why: "stream" } },
    ]);

    // Missed as a stream that couldn't be opened; the request is given up, so the provider's late
    // answer records nothing and writes nothing.
    await clockTo(asked + limit);

    const [recording] = await until(
      recordings.list,
      (list) => list.length === 1 && list[0]?.status.kind === "missed" && !list[0].unsaved,
      2000,
    );

    expect(recording?.status).toEqual({ kind: "missed", why: "stream" });
    expect(await recordings.schedules()).toEqual([]);
    expect(await allClosed(provider)).toBe(true);
    answer();
    await clockTo(asked + limit + MINUTE);
    expect(opened()).toBe(1);
    expect(await until(recordings.list, (list) => list.length === 1)).toEqual([recording]);

    const kept = await until(
      () => readdir(join(dataDir, "recordings")),
      (names) => names.every((name) => name.includes(".")),
    );

    expect(kept.filter((name) => !name.includes("."))).toEqual([]);
    await quit();
    const again = await app(dataDir);
    onTestFinished(again.quit);
    expect(await again.recordings.list()).toEqual([recording]);
    expect(await again.recordings.schedules()).toEqual([]);
  });

  it.each([
    { minutes: 3, late: 0, limit: 150_000, succeeds: false },
    { minutes: 3, late: 0, limit: 80_000, succeeds: true },
    { minutes: 1, late: 30_000, limit: 30_000, succeeds: false },
  ])(
    "handles a held playlist after restart at $limit ms (answers: $succeeds)",
    async ({ minutes, late, limit, succeeds }) => {
      vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
      vi.setSystemTime(TEN_PAST);

      onTestFinished(() => {
        vi.useRealTimers();
      });

      const provider = await fakeProvider({ channels: 30, live: true, slotReleaseMs: 0 });

      const tracks = provider.catalogue.channels.find((each) => each.name === TRACKS)!;

      const playlist = `#EXTM3U\n#EXTINF:-1,${TRACKS}\n${provider.url}/live/demo/demo/${tracks.streamId}.ts\n`;
      let hold = false;

      const asked = Promise.withResolvers<void>();

      const answer = Promise.withResolvers<void>();

      const host = createServer(async (_request, response) => {
        if (hold) {
          asked.resolve();
          await answer.promise;
        }

        response.writeHead(200, { "Content-Type": "audio/x-mpegurl" }).end(playlist);
      });

      await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));

      onTestFinished(() => {
        answer.resolve();
        host.closeAllConnections();
        host.close();
      });

      const address = host.address();

      if (!address || arkType.keywords.string.root.allows(address)) throw new Error("No address");

      const dataDir = await tempDir();

      const before = await app(dataDir);

      const { id: subscriptionId } = await before.subscriptions.add({
        server: `http://127.0.0.1:${address.port}/playlist.m3u`,
        username: "",
        password: "",
      });

      await before.library.refresh(subscriptionId);

      const channel = (await before.library.channels({})).find((each) => each.title === TRACKS)!;

      const at = new Date(TEN_PAST + 2 * MINUTE);

      const plan: RecordingPlan = {
        kind: "slot",
        channel: { subscriptionId, id: channel.id },
        days: EVERY_DAY,
        at: at.getHours() * 60 + at.getMinutes(),
        minutes,
        title: TRACKS,
        padding: { before: 0, after: 0 },
      };

      const saved = await before.recordings.schedule(plan);
      await before.quit();

      const { recordings, quit } = await app(dataDir);

      onTestFinished(quit);
      hold = true;
      vi.setSystemTime(at.getTime() + late);
      await recordings.check();
      await asked.promise;
      expect(provider.streamRequests()).toBe(0);
      vi.setSystemTime(at.getTime() + late + limit - 1000);
      await recordings.check();
      expect(await recordings.list()).toEqual([]);
      expect(await recordings.schedules()).toMatchObject([
        { status: { kind: "retrying", why: "stream" } },
      ]);
      vi.setSystemTime(at.getTime() + late + limit);

      if (succeeds) {
        answer.resolve();

        const list = await until(
          recordings.list,
          (list) => list.some((each) => each.status.kind === "recording"),
          2000,
        );

        expect(list).toMatchObject([{ status: { kind: "recording" } }]);
        expect(list).toHaveLength(1);

        return;
      }

      await recordings.check();

      const [missed] = await until(
        recordings.list,
        (list) => list[0]?.status.kind === "missed",
        2000,
      );

      expect(missed?.status).toEqual({ kind: "missed", why: "stream" });
      expect(await recordings.schedules()).toMatchObject([{ next: { start: at.getTime() + DAY } }]);
      answer.resolve();
      // Preview waits for that schedule's start to answer without changing or cancelling it.
      await recordings.plan(plan, saved.id);
      await recordings.check();
      expect(await recordings.list()).toEqual([missed]);
      expect(provider.streamRequests()).toBe(0);
      expect(
        (await readdir(join(dataDir, "recordings"))).filter((name) => !name.includes(".")),
      ).toEqual([]);
    },
  );

  it("keeps an occurrence missed when its capture opens as the deadline cancels it", async ({
    signal,
  }) => {
    let source: Writable | undefined;
    const { promise: asked, resolve: arrived } = Promise.withResolvers<void>();

    const { provider, dataDir, recordings, listing, programmePlan, clockTo } = await scheduling({
      streams: (_channel, out) => {
        source = out;
        out.write(Buffer.alloc(0));
        arrived();
      },
    });

    const { next } = await listing();

    const folder = join(dataDir, "recordings");
    // startCapture writes its table through fs.open and FileHandle.write. Hold that write after
    // it lands, so the deadline cancels the start before activation can win the race.
    const { promise: written, resolve: wrote } = Promise.withResolvers<void>();
    const { promise: deadline, resolve: passed } = Promise.withResolvers<void>();
    const opening = fs.open;

    const opens = vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
      const file = await opening(path, flags, mode);

      if (!String(path).startsWith(folder) || !String(path).endsWith(".ts")) return file;
      const write = file.write.bind(file);

      return Object.assign(file, {
        write: async (...args: Parameters<typeof write>) => {
          const done = await write(...args);
          wrote();
          await deadline;

          return done;
        },
      });
    });

    // Abort can leave the body suspended before finally, so it restores the spy too.
    const cleanup = () => {
      passed();
      signal.removeEventListener("abort", cleanup);
      opens.mockRestore();
    };

    signal.addEventListener("abort", cleanup, { once: true });

    try {
      await recordings.schedule(programmePlan(next));
      await clockTo(next.start);
      await asked;
      source!.write(fixture("h264-aac.mpegts"));
      await written;
      // The start check samples an auto-advancing clock. Pass its 150s answer window from
      // this observed write, after the start began, so a tick cannot leave it short of the deadline.
      await clockTo(Date.now() + 150_000 + 1000);
      passed();
      expect(
        await until(
          recordings.list,
          (list) => list.length === 1 && list[0]?.status.kind === "missed",
          2000,
        ),
      ).toMatchObject([{ status: { kind: "missed", why: "stream" } }]);
      expect(await allClosed(provider)).toBe(true);

      const kept = await until(
        () => readdir(folder),
        (names) => names.every((name) => name.includes(".")),
      );

      expect(kept.filter((name) => !name.includes("."))).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it("keeps a timed-out repeat missed while saving fails, then records only its next occurrence", async () => {
    let opened = 0;
    const { promise: asked, resolve: arrived } = Promise.withResolvers<void>();
    const { promise: gate, resolve: answer } = Promise.withResolvers<void>();

    const { provider, channel, recordings, dataDir, clockTo, quit } = await scheduling({
      streams: (channel, out, signal) => {
        if (++opened !== 1) return liveStreams(channel, out, signal);
        arrived();
        void gate.then(() => liveStreams(channel, out, signal));
      },
    });

    onTestFinished(() => answer());
    const at = new Date(TEN_PAST + 2 * MINUTE);
    await recordings.schedule({
      kind: "slot",
      channel: channel(GUIDED),
      days: EVERY_DAY,
      at: at.getHours() * 60 + at.getMinutes(),
      minutes: 5,
      title: "Evening",
      padding: { before: 0, after: 0 },
    });
    await clockTo(at.getTime());
    await asked;
    const move = fs.rename;

    const writes = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === join(dataDir, "recordings", "recordings.json"))
        throw new Error("The disk refuses the inventory.");
      await move(from, to);
    });

    onTestFinished(() => writes.mockRestore());
    await clockTo(at.getTime() + 150_000);

    const missedList = await until(
      recordings.list,
      (list) =>
        list.some((each) => each.status.kind === "missed" && each.scheduled?.from === at.getTime()),
      2000,
    );

    const missed = missedList.find(
      (each) => each.status.kind === "missed" && each.scheduled?.from === at.getTime(),
    );

    expect(missed).toMatchObject({ status: { kind: "missed", why: "stream" } });
    const inventory = await readRecordings(join(dataDir, "recordings", "recordings.json"));

    if (inventory.kind !== "read") throw new Error("Inventory not read");
    expect(inventory.items.some((each) => each.id === missed!.id)).toBe(false);
    expect(await recordings.schedules()).toMatchObject([
      { next: { start: at.getTime() + DAY }, status: { kind: "planned" } },
    ]);
    answer();
    await clockTo(at.getTime() + 180_000);
    expect(opened).toBe(1);
    expect(await allClosed(provider)).toBe(true);
    writes.mockRestore();
    await recordings.check();
    await until(
      recordings.list,
      (list) => list.length === 1 && list[0]?.id === missed?.id && !list[0]?.unsaved,
    );
    await quit();
    const again = await app(dataDir);
    onTestFinished(again.quit);
    expect(await again.recordings.list()).toMatchObject([
      { id: missed!.id, status: { kind: "missed", why: "stream" } },
    ]);
    expect(await again.recordings.schedules()).toMatchObject([
      { next: { start: at.getTime() + DAY }, status: { kind: "planned" } },
    ]);
    vi.setSystemTime(at.getTime() + DAY);
    await again.recordings.check();

    const list = await until(again.recordings.list, (list) =>
      list.some((each) => each.status.kind === "recording"),
    );

    expect(list).toHaveLength(2);
    expect(list.find((each) => each.status.kind === "recording")?.scheduled?.from).toBe(
      at.getTime() + DAY,
    );
    expect(opened).toBe(2);
  });

  it("records a first start that answers inside its budget as it would at once", async () => {
    const { provider, recordings, next, clockTo, answer, opened } = await firstStartHeld();

    await clockTo(next.start + 80_000);
    answer();
    const [recording] = await until(recordings.list, ([each]) => each !== undefined, 2000);
    expect(recording?.status).toEqual({ kind: "recording" });
    expect(recording?.scheduled?.late).toBeNull();
    await clockTo(next.start + 180_000);
    expect(opened()).toBe(1);
    expect(provider.activeStreams()).toBe(1);
  });

  it("leaves a schedules file it can't read as it is, and schedules nothing meanwhile", async () => {
    const { dataDir, listing, programmePlan } = await scheduling();
    const { next } = await listing();
    const path = join(dataDir, "recordings", "schedules.json");
    await mkdir(join(dataDir, "recordings"), { recursive: true });

    for (const unreadable of [
      JSON.stringify({ version: 2, schedules: [] }),
      // A plan outside what the window may send.
      JSON.stringify({
        version: 1,
        schedules: [
          {
            id: "a",
            plan: { ...programmePlan(next), padding: { before: 600, after: 0 } },
            channelName: GUIDED,
            created: 0,
            through: 0,
          },
        ],
      }),
    ]) {
      await writeFile(path, unreadable);
      const { recordings } = await app(dataDir);
      await expect(recordings.schedules()).rejects.toMatchObject({ error: { kind: "unexpected" } });
      await expect(recordings.schedule(programmePlan(next))).rejects.toMatchObject({
        error: { kind: "unexpected" },
      });
      expect(await readFile(path, "utf8")).toBe(unreadable);
    }
  });

  it("goes with its subscription", async () => {
    const { subscriptionId, recordings, roster, listing, programmePlan } = await scheduling();
    await recordings.schedule(programmePlan((await listing()).next));
    await roster.remove(subscriptionId, false);
    expect(await recordings.schedules()).toEqual([]);
  });
});

describe("recording slot times", () => {
  /** Runs `body` with this computer's time zone as `zone`. */
  function inZone(zone: string, body: () => void) {
    const was = process.env.TZ;
    process.env.TZ = zone;

    try {
      body();
    } finally {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    }
  }

  const slot = (at: number, minutes: number): RecordingPlan => ({
    kind: "slot",
    channel: { subscriptionId: "s", id: "1" },
    days: EVERY_DAY,
    at,
    minutes,
    title: "Night",
    padding: { before: 2, after: 5 },
  });

  it("keeps a slot at its local time across daylight saving, an hour later where the clocks skip it", () => {
    inZone("Europe/Amsterdam", () => {
      // 02:30 for an hour: the clocks go forward at 02:00 on 29 March 2026 and back at 03:00 on
      // 25 October.
      const night = slot(150, 60);

      const day = (from: string) =>
        occurrences(night, Date.parse(from), Date.parse(from) + 20 * 60 * MINUTE)[0];

      // CET, before the change: 02:28 local is 01:28 UTC.
      expect(day("2026-03-28T00:00:00Z")).toEqual({
        start: Date.parse("2026-03-28T01:28:00Z"),
        stop: Date.parse("2026-03-28T02:35:00Z"),
      });
      // 02:30 doesn't happen: it starts at 03:30 CEST, 01:30 UTC.
      expect(day("2026-03-29T00:00:00Z")).toEqual({
        start: Date.parse("2026-03-29T01:28:00Z"),
        stop: Date.parse("2026-03-29T02:35:00Z"),
      });
      // 02:30 happens twice: the first, in CEST.
      expect(day("2026-10-24T23:00:00Z")).toEqual({
        start: Date.parse("2026-10-25T00:28:00Z"),
        stop: Date.parse("2026-10-25T01:35:00Z"),
      });
    });
  });

  it("carries a slot's padding and length past midnight, and only on its days", () => {
    inZone("UTC", () => {
      const fridays = { ...slot(23 * 60 + 30, 60), days: [5] };
      // Friday 30 October 2026, 23:28 to Saturday 00:35.
      expect(
        occurrences(
          fridays,
          Date.parse("2026-10-29T00:00:00Z"),
          Date.parse("2026-11-07T00:00:00Z"),
        ),
      ).toEqual([
        { start: Date.parse("2026-10-30T23:28:00Z"), stop: Date.parse("2026-10-31T00:35:00Z") },
        { start: Date.parse("2026-11-06T23:28:00Z"), stop: Date.parse("2026-11-07T00:35:00Z") },
      ]);
      // One under way at midnight is found from after it.
      expect(
        occurrences(
          fridays,
          Date.parse("2026-10-31T00:10:00Z"),
          Date.parse("2026-10-31T01:00:00Z"),
        ),
      ).toHaveLength(1);
    });
  });
});
