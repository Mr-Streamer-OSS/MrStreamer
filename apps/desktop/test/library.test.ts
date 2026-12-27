import * as Effect from "effect/Effect";
import { AdmittedKids } from "../src/main/services/profile-policy.ts";
import { type as arkType } from "arktype";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as Layer from "effect/Layer";
import { describe, expect, it, vi } from "vitest";
import { Library } from "../src/main/services/library.ts";
import { Settings } from "../src/main/services/preferences.ts";
import { Subscriptions } from "../src/main/services/subscription.ts";
import { QUALITY_STREAM_IDS } from "./fake-provider.ts";
import {
  collect,
  demoLogin,
  fakeProvider,
  promised,
  runtimeFor,
  tempDir,
  testSecrets,
  userAgent,
} from "./support.ts";
import { defined } from "@mrstreamer/core/defined";
import { playlistGroupId } from "@mrstreamer/core/playlist/import";
import type { LiveCatalogue, ProviderCategory, ProviderChannel } from "@mrstreamer/core/provider";
import { fallbackAfter, type LiveChannel } from "@mrstreamer/contracts/library";
import { RESTORE_CHANNEL } from "@mrstreamer/contracts/preferences";

/** The library, settings and subscriptions on `dataDir`, as a start of the app reads them. */
async function started(dataDir: string, fetchImpl?: typeof fetch) {
  const runtime = runtimeFor(
    Library.layer({ confirmDelay: 0 }).pipe(
      Layer.provideMerge(Settings.layer(dataDir)),
      Layer.provideMerge(
        Subscriptions.layer({
          dataDir,
          secrets: testSecrets,
          providerOptions: { userAgent, ...defined({ fetch: fetchImpl }) },
        }),
      ),
    ),
  );

  const library = await promised(runtime, Library);

  return {
    library,
    settings: await promised(runtime, Settings),
    subscriptions: await promised(runtime, Subscriptions),
    updates: await collect(runtime, library.changes),
  };
}

/**
 * A library on a connected fake provider, and the statuses it reports. `own` names a channel or
 * category of the connected subscription by the provider's id, and the library's calls about one
 * subscription are about that one. `restart` starts another on the same data folder.
 */
async function connectedLibrary(channels = 300, adultChannels = false) {
  const provider = await fakeProvider({ channels, adultChannels });
  const dataDir = await tempDir();
  const { library: all, settings, subscriptions, updates } = await started(dataDir);
  const { id: subscriptionId } = await subscriptions.add(demoLogin(provider));
  const own = (id: string) => ({ subscriptionId, id });

  const ofOwn = (library: typeof all) => ({
    ...library,
    refresh: () => library.refresh(subscriptionId),
    isStale: (maxAge: number) => library.isStale(subscriptionId, maxAge),
    status: async () => {
      const [status] = await library.status();

      if (!status) throw new Error("No subscription is saved");

      return status;
    },
  });

  const restart = async () => ofOwn((await started(dataDir)).library);

  return {
    provider,
    dataDir,
    library: ofOwn(all),
    settings,
    subscriptions,
    subscriptionId,
    updates,
    restart,
    own,
  };
}

describe("live library", () => {
  it("keeps duplicate category memberships, unknown references and raw selections through refresh and restart", async () => {
    const provider = await fakeProvider({ channels: 60 });

    let channels = [
      { stream_id: 10, name: "First", category_id: "001", category_ids: ["001", 2, "2"] },
      { stream_id: 11, name: "Second", category_id: 2 },
      { stream_id: 12, name: "Unknown", category_id: 99 },
      { stream_id: 13, name: "Unassigned" },
      { stream_id: 14, name: "Adult", category_ids: [2, 3] },
      { stream_id: 15, name: "Unnamed category", category_id: 9 },
    ];

    const dataDir = await tempDir();

    const services = await started(dataDir, async (input, init) => {
      const action = new URL(String(input)).searchParams.get("action");

      if (action === "get_live_categories")
        return Response.json([
          { category_id: "001", category_name: "News" },
          { category_id: 2, category_name: "News" },
          { category_id: 3, category_name: "XXX" },
          { category_id: 9, category_name: "" },
        ]);

      if (action === "get_live_streams") return Response.json(channels);

      return fetch(input, init);
    });

    const { id: subscriptionId } = await services.subscriptions.add(demoLogin(provider));
    const category = { subscriptionId, id: "001" };

    const ids = async (library: typeof services.library) =>
      (await library.channels({ category })).map((channel) => channel.id);

    expect(await ids(services.library)).toEqual(["10", "11"]);
    expect(await services.library.categories()).toMatchObject([
      {
        id: "001",
        title: "News",
        channelCount: 2,
        members: [category, { subscriptionId, id: "2" }],
      },
      { id: "9", title: "Category 9", channelCount: 1 },
    ]);
    expect((await services.library.channels({})).map((channel) => channel.id)).toEqual([
      "10",
      "11",
      "12",
      "13",
      "15",
    ]);
    await services.settings.update({ adultTitles: true });
    expect(await ids(services.library)).toEqual(["10", "11", "14"]);
    expect(await services.library.channels({ query: "Adult" })).toEqual([]);
    channels = channels.toReversed();
    await services.library.refresh(subscriptionId);
    expect(await ids(services.library)).toEqual(["10", "14", "11"]);
    expect((await services.library.channels({})).map((channel) => channel.id)).toEqual([
      "15",
      "14",
      "13",
      "12",
      "11",
      "10",
    ]);
    const restarted = (await started(dataDir)).library;
    expect(await ids(restarted)).toEqual(["10", "14", "11"]);
    expect(await restarted.channel({ subscriptionId, id: "12" })).toMatchObject({
      title: "Unknown",
      categoryIds: ["99"],
    });
  });

  it("loads categories and channels from the provider, without separator entries", async () => {
    const { provider, library, updates, own, subscriptionId } = await connectedLibrary();

    const categories = await library.categories();
    const all = await library.channels({});

    const separators = provider.catalogue.channels.filter((channel) =>
      channel.name.startsWith("#####"),
    );

    expect(separators.length).toBeGreaterThan(0);
    expect(all.flatMap((channel) => channel.variants)).toHaveLength(
      provider.catalogue.channels.length - separators.length,
    );
    expect(all.some((channel) => channel.name.startsWith("#####"))).toBe(false);
    expect(categories[0]).toEqual({
      ...own("1"),
      name: "TEST | Formats and failures",
      group: null,
      title: "TEST | Formats and failures",
      channelCount: 14,
      members: [own("1")],
    });
    expect(categories[1]).toMatchObject({ group: "United Kingdom", title: "Entertainment" });
    expect(updates).toContainEqual({
      subscriptionId,
      channelCount: all.length,
      fetchedAt: expect.any(Number),
      failure: null,
      failedAt: null,
    });
  });

  it("normalises the provider's loose fields", async () => {
    const { library, own } = await connectedLibrary(2000);

    const channels = await library.channels({ category: own("2") });

    // The mock sends every third channel number as a string and some logos as "".
    expect(channels.every((channel) => arkType("number | number.NaN").allows(channel.number))).toBe(
      true,
    );
    expect(channels.some((channel) => channel.logoUrl === null)).toBe(true);
    expect(
      channels
        .filter((channel) => channel.logoUrl)
        .every((channel) => channel.logoUrl?.startsWith("http")),
    ).toBe(true);
    expect(channels.every((channel) => channel.categoryIds.includes("2"))).toBe(true);
  });

  it("ranks names that start with the query first and ignores case and punctuation", async () => {
    const { library } = await connectedLibrary();

    const results = await library.channels({ query: "arena" });

    expect(results.every((channel) => channel.name.toLowerCase().includes("arena"))).toBe(true);

    const firstLater = results.findIndex(
      (channel) => !channel.name.toLowerCase().startsWith("arena"),
    );

    const lastStart = results.findLastIndex((channel) =>
      channel.name.toLowerCase().startsWith("arena"),
    );

    // The fake provider names some channels "ARENA…" and others "UK: ARENA…".
    expect(lastStart).toBeGreaterThanOrEqual(0);
    expect(firstLater).toBeGreaterThan(lastStart);

    expect(await library.channels({ query: "test h 264 ac 3" })).toMatchObject([
      { name: "TEST | H.264 + AC-3" },
      { name: "TEST | H.264 + AC-3 DVB" },
      { name: "TEST | H.264 + E-AC-3" },
    ]);
  });

  it("shows a channel's qualities as one channel, found by any of its streams' ids", async () => {
    const { library, own } = await connectedLibrary();
    const fhd = String(QUALITY_STREAM_IDS);
    const hd = String(QUALITY_STREAM_IDS + 1);
    const sd = String(QUALITY_STREAM_IDS + 2);

    const found = await library.channels({ query: "kwaliteit" });

    expect(found).toMatchObject([
      {
        ...own(fhd),
        title: "Kwaliteit 1",
        tags: [],
        variants: [
          { id: fhd, tags: ["FHD"], quality: "fhd" },
          { id: hd, tags: ["HD"], quality: "hd" },
          { id: sd, tags: ["SD"], quality: "sd" },
        ],
      },
    ]);
    const canonical = found.map(({ searchGroup: _group, ...channel }) => channel);
    const { searchIdentity, ...playbackChannel } = await library.channel(own(sd));
    expect(searchIdentity).toBeDefined();
    expect(playbackChannel).toEqual(canonical[0]);
    expect(await library.channels({ channels: [sd, hd, fhd].map(own) })).toEqual(canonical);
  });

  it("finds nothing by an id that names another subscription", async () => {
    const { library, own } = await connectedLibrary();
    const [channel] = await library.channels({ category: own("2") });

    if (!channel) throw new Error("Category 2 needs a channel");
    const elsewhere = (id: string) => ({ subscriptionId: "another-subscription", id });

    // The same provider ids, as another subscription's lists could hold them.
    await expect(library.channel(elsewhere(channel.id))).rejects.toMatchObject({
      error: { kind: "no-subscription" },
    });
    expect(await library.channels({ channels: [elsewhere(channel.id)] })).toEqual([]);
    expect(await library.channels({ category: elsewhere("2") })).toEqual([]);
    expect(await library.channels({ channels: [elsewhere(channel.id), channel] })).toEqual([
      channel,
    ]);
  });

  it("drops channels that arrive for a subscription that went meanwhile", async () => {
    const { provider, library, subscriptions, subscriptionId, own } = await connectedLibrary();
    const other = await fakeProvider({ channels: 40 });
    const held = provider.hold("channels");

    const first = library.refresh();
    first.catch(() => {});
    await held.arrived;
    await subscriptions.remove(subscriptionId);
    const replaced = await subscriptions.add(demoLogin(other));
    held.release();

    await expect(first).rejects.toMatchObject({ error: { kind: "unexpected" } });
    const channels = await library.channels({});
    expect(channels.length).toBeLessThan(300);
    expect(new Set(channels.map((channel) => channel.subscriptionId))).toEqual(
      new Set([replaced.id]),
    );
    // What named the subscription before names nothing now.
    await expect(library.channel(own(channels[0]?.id ?? ""))).rejects.toMatchObject({
      error: { kind: "no-subscription" },
    });
  });

  it("keeps its channels, and reports no failure, when a refresh begun before the login was entered again ends", async () => {
    const { provider, library, subscriptions, updates } = await connectedLibrary();
    await library.refresh();
    const before = await library.status();
    const told = updates.length;
    const held = provider.hold("channels");

    const late = library.refresh();
    late.catch(() => {});
    await held.arrived;
    await subscriptions.add(demoLogin(provider));
    held.release();

    await expect(late).rejects.toMatchObject({ error: { kind: "unexpected" } });
    expect(await library.status()).toEqual(before);
    expect(updates).toHaveLength(told);
  });

  it("serves the cached catalogue after a restart without the provider", async () => {
    const { provider, restart, library } = await connectedLibrary();
    const before = await library.channels({});
    await provider.close();

    const restarted = await restart();

    expect(await restarted.channels({})).toEqual(before);
    expect((await restarted.status()).channelCount).toBe(before.length);
  });

  it("keeps a catalogue saved before guide ids, and counts it as due for a refresh", async () => {
    const { provider, library, restart, dataDir } = await connectedLibrary();
    await library.refresh();
    const path = join(dataDir, "catalogue.json");
    const saved = JSON.parse(await readFile(path, "utf8"));
    // What a version without guide ids wrote: the same file, without the key.
    await writeFile(
      path,
      JSON.stringify(saved, (key, value) => (key === "guideId" ? undefined : value)),
    );
    provider.failCatalogue(500);

    const restarted = await restart();

    const loaded = await restarted.channels({});
    // Missing guide ids preserve ordinary channel/stream ownership, while search cannot trust
    // guide identities the old cache never stored.
    expect(
      loaded.map(({ searchIdentity: _identity, searchGroup: _group, ...channel }) => channel),
    ).toEqual(
      (await library.channels({})).map(
        ({ searchIdentity: _identity, searchGroup: _group, ...channel }) => channel,
      ),
    );
    const canonical = await Promise.all(loaded.map((channel) => restarted.channel(channel)));
    expect(canonical.every((channel) => channel.searchIdentity?.guideId == null)).toBe(true);
    expect(loaded.every((channel) => !Object.hasOwn(channel, "searchIdentity"))).toBe(true);
    expect(await restarted.isStale(60 * 60 * 1000)).toBe(true);
    expect(await library.isStale(60 * 60 * 1000)).toBe(false);
  });

  it("keeps its channels when a refresh lists the same, and says when that was", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const dataDir = await tempDir();

    const playlist = async () =>
      new Response(
        ["One", "Two"]
          .map((name) => `#EXTINF:-1 group-title="News",${name}\nhttps://tv.test/${name}.ts`)
          .join("\n")
          .replace(/^/, "#EXTM3U\n"),
      );

    try {
      const first = await started(dataDir, playlist);
      const link = { server: "https://tv.test/list.m3u", username: "", password: "" };
      const { id } = await first.subscriptions.add(link);
      await first.library.refresh(id);

      // A playlist never says which channels are for adults, so its saved copy is due a refresh.
      const { library, updates } = await started(dataDir, playlist);
      const before = await library.channels({});
      const kept = (await library.lookup(id))("One");
      expect(kept).toMatchObject({ title: "One" });
      expect(await library.isStale(id, "1 day")).toBe(true);
      vi.setSystemTime(Date.now() + 60_000);
      const status = await library.refresh(id);

      expect(status).toMatchObject({ channelCount: 2, fetchedAt: Date.now(), failure: null });
      expect(await library.status()).toEqual([status]);
      expect(updates).toEqual([status]);
      expect(await library.isStale(id, "1 day")).toBe(false);
      expect(JSON.parse(await readFile(join(dataDir, "catalogue.json"), "utf8"))).toMatchObject({
        fetchedAt: status.fetchedAt,
        channels: [{ id: "One" }, { id: "Two" }],
      });
      expect(await library.channels({})).toEqual(before);
      // The very same channel: a long list isn't worked out again while video plays.
      expect((await library.lookup(id))("One")).toBe(kept);
    } finally {
      vi.useRealTimers();
    }
  });

  it("isn't due a refresh once one ran for a mapping that left its channels alone", async () => {
    const { library, subscriptions } = await started(
      await tempDir(),
      async () =>
        new Response(
          '#EXTM3U\n#EXTINF:-1 group-title="News",One\nhttps://tv.test/One.ts\n' +
            '#EXTINF:-1 group-title="Films",Film\nhttps://tv.test/Film.mp4',
        ),
    );

    const link = { server: "https://tv.test/list.m3u", username: "", password: "" };
    const { id } = await subscriptions.add(link);
    await subscriptions.mapPlaylist(id, playlistGroupId("Films"), "movie");
    await library.refresh(id);
    const before = await library.channels({});
    await subscriptions.mapPlaylist(id, playlistGroupId("Films"), "skip");
    expect(await library.isStale(id, "1 day")).toBe(true);
    await library.refresh(id);

    expect(await library.channels({})).toEqual(before);
    expect(await library.isStale(id, "1 day")).toBe(false);
  });

  it("shows whatever one thing a refresh lists differently, as a new start would", async () => {
    const provider = await fakeProvider({ channels: 60 });

    const channel = (id: number, changes = {}) => ({
      stream_id: id,
      num: id,
      name: `UK: Channel ${id} HD`,
      stream_icon: `https://img.test/${id}.png`,
      epg_channel_id: `channel${id}.uk`,
      category_id: "1",
      is_adult: 0,
      tv_archive: 1,
      tv_archive_duration: 7,
      ...changes,
    });

    const category = (id: number, name: string) => ({ category_id: id, category_name: name });
    // The second names a category the provider doesn't list yet.
    const channels = [channel(1), channel(2, { category_id: "3" }), channel(3)];
    const categories = [category(1, "UK | News"), category(2, "UK | Sports")];

    const last = (changes = {}) => ({
      channels: [...channels.slice(0, 2), channel(3, changes)],
      categories,
    });

    let lists = { channels, categories };
    const dataDir = await tempDir();

    const served: typeof fetch = async (input, init) => {
      const action = new URL(String(input)).searchParams.get("action");

      if (action === "get_live_categories") return Response.json(lists.categories);

      if (action === "get_live_streams") return Response.json(lists.channels);

      return fetch(input, init);
    };

    const { library, settings, subscriptions } = await started(dataDir, served);
    const { id } = await subscriptions.add(demoLogin(provider));
    await settings.update({ adultTitles: true });

    const shown = async (from: typeof library) => ({
      channels: await from.channels({}),
      guideIds: (await from.guideChannels(id)).guideIdsOf("3"),
      categories: await from.categories(),
    });

    // One for every field, so that a field added later is compared too.
    const channelFields = {
      id: { stream_id: 4 },
      name: { name: "UK: Channel 4 HD" },
      number: { num: 9 },
      logoUrl: { stream_icon: "https://img.test/new.png" },
      categoryIds: { category_id: "2" },
      guideId: { epg_channel_id: "new.uk" },
      adult: { is_adult: 1 },
      catchupDays: { tv_archive_duration: 3 },
    } satisfies Record<keyof ProviderChannel, Partial<ReturnType<typeof channel>>>;

    const categoryFields = {
      id: [category(1, "UK | News"), category(3, "UK | Sports")],
      name: [category(1, "UK | Films"), category(2, "UK | Sports")],
    } satisfies Record<keyof ProviderCategory, typeof categories>;

    const changed = {
      channels: [
        ...Object.values(channelFields).map(last),
        last({ category_ids: [1, 2] }),
        { channels: channels.toReversed(), categories },
        { channels: [...channels, channel(4)], categories },
        { channels: channels.slice(0, 2), categories },
      ],
      categories: [
        ...Object.values(categoryFields).map((each) => ({ channels, categories: each })),
        { channels, categories: [...categories, category(3, "UK | Kids")] },
      ],
    } satisfies Record<keyof LiveCatalogue, (typeof lists)[]>;

    for (const next of Object.values(changed).flat()) {
      lists = { channels, categories };
      await library.refresh(id);
      const before = await shown(library);
      lists = next;
      await library.refresh(id);
      const after = await shown(library);

      expect(after).not.toEqual(before);
      expect(after).toEqual(await shown((await started(dataDir, served)).library));
    }
  });

  it("keeps the last catalogue when a refresh fails", async () => {
    const { provider, library, updates, subscriptionId } = await connectedLibrary();
    const before = await library.channels({});
    const { fetchedAt } = await library.status();

    provider.failCatalogue(503);
    await expect(library.refresh()).rejects.toMatchObject({
      error: { kind: "provider-error", status: 503 },
    });

    expect(await library.channels({})).toEqual(before);
    expect(await library.status()).toEqual({
      subscriptionId,
      channelCount: before.length,
      fetchedAt,
      failure: { kind: "provider-error", status: 503 },
      failedAt: expect.any(Number),
    });
    expect(updates.at(-1)).toEqual(await library.status());

    provider.failCatalogue(null);
    await library.refresh();
    expect(await library.status()).toMatchObject({ failure: null, failedAt: null });
  });

  it("does not let an empty channel list replace the catalogue", async () => {
    const { provider, library } = await connectedLibrary();
    const before = await library.channels({});

    provider.serveChannels(() => []);

    await expect(library.refresh()).rejects.toMatchObject({
      error: { kind: "incomplete-catalogue", received: 0 },
    });
    expect(await library.channels({})).toEqual(before);
  });

  it("keeps the catalogue when the confirming fetch comes back empty", async () => {
    const { provider, library, restart } = await connectedLibrary();
    const before = await library.channels({});
    let requests = 0;
    provider.serveChannels((all) => (++requests === 1 ? all.slice(0, 5) : []));

    await expect(library.refresh()).rejects.toMatchObject({
      error: { kind: "incomplete-catalogue", received: 5 },
    });

    expect(await library.channels({})).toEqual(before);
    expect((await library.status()).failure).toMatchObject({ kind: "incomplete-catalogue" });
    expect(await (await restart()).channels({})).toEqual(before);
  });

  it("uses a much shorter channel list only when a second fetch confirms it", async () => {
    const { provider, library } = await connectedLibrary();
    const before = await library.channels({});
    let requests = 0;
    // A glitch: one short answer, then the full list again.
    provider.serveChannels((all) => (++requests === 1 ? all.slice(0, 40) : all));

    await expect(library.refresh()).rejects.toMatchObject({
      error: { kind: "incomplete-catalogue", received: 40 },
    });
    expect(await library.channels({})).toEqual(before);

    // A real change: the panel keeps sending the short list.
    provider.serveChannels((all) => all.slice(0, 40));
    await library.refresh();
    expect((await library.channels({})).length).toBeLessThan(40);
  });

  it("keeps channels by provider id when names and order change", async () => {
    const { provider, library, own } = await connectedLibrary();
    const [first, second] = await library.channels({ category: own("2") });

    if (!first || !second) throw new Error("Category 2 needs two channels");

    provider.serveChannels((all) =>
      all
        .filter((channel) => String(channel.streamId) !== second.id)
        .map((channel) =>
          String(channel.streamId) === first.id ? { ...channel, name: "UK: RENAMED ONE" } : channel,
        )
        .reverse(),
    );
    await library.refresh();

    // What the recently watched list asks for: the renamed channel stays, the removed one drops out.
    expect(await library.channels({ channels: [second, first] })).toMatchObject([
      { id: first.id, title: "Renamed One" },
    ]);
    await expect(library.channel(second)).rejects.toMatchObject({
      error: { kind: "channel-not-found", channelId: second.id },
    });
  });

  it("keeps channels for adults to Live TV's lists while Settings shows them, and out of search", async () => {
    const { library, settings, own } = await connectedLibrary(300, true);
    const guideChannels = () => library.guideChannels(own("").subscriptionId);
    // One flagged by the provider in an ordinary category, two in a category named for adults.
    const names = ["AFTER HOURS", "LATE SHOW", "NIGHT CLUB"];
    const all = async () => (await library.channels({})).map((channel) => channel.name);
    const channels = [own("4000")];

    const adultCategory = async () =>
      (await library.categories()).find((category) => category.name === "XXX | ADULTS");

    expect((await all()).filter((name) => names.includes(name))).toEqual([]);
    expect(await adultCategory()).toBeUndefined();
    expect(await library.channels({ channels })).toEqual([]);
    await expect(library.channel(own("4000"))).rejects.toMatchObject({
      error: { kind: "channel-not-found" },
    });
    expect((await guideChannels()).guideIdsOf("4000")).toEqual([]);

    await settings.update({ adultTitles: true });

    expect((await all()).filter((name) => names.includes(name))).toEqual(names);
    expect(await adultCategory()).toMatchObject({ channelCount: 2 });
    expect((await library.channels({ channels })).map((channel) => channel.adult)).toEqual([true]);
    expect((await guideChannels()).guideIdsOf("4000")).toEqual(["afterhours.adult"]);
    expect(await library.channels({ query: "night club" })).toEqual([]);
    expect(await library.channels({ query: "after hours" })).toEqual([]);
  });
});

describe("the channels of several subscriptions", () => {
  /**
   * A library on two providers that number their channels and categories alike, as two panels of
   * one kind do, so every id is taken twice: 300 channels, then 200 others beside them. Both list
   * the "TEST" channels and "Kwaliteit 1" under the same names.
   */
  async function two() {
    const [first, second] = [
      await fakeProvider({ channels: 300 }),
      await fakeProvider({ channels: 200 }),
    ];

    const dataDir = await tempDir();
    const services = await started(dataDir);
    const a = (await services.subscriptions.add(demoLogin(first))).id;
    const b = (await services.subscriptions.add(demoLogin(second))).id;

    const statusOf = async (subscriptionId: string) =>
      (await services.library.status()).find((each) => each.subscriptionId === subscriptionId);

    return { ...services, dataDir, first, second, a, b, statusOf };
  }

  const of = (subscriptionId: string, id: string) => ({ subscriptionId, id });

  it("shows them together, each subscription's in its own order and the subscriptions in theirs", async () => {
    const { library, dataDir, first, second, a, b, statusOf } = await two();

    const all = await library.channels({});

    const [ofA, ofB] = [a, b].map((id) => all.filter((each) => each.subscriptionId === id));
    expect(all).toEqual([...(ofA ?? []), ...(ofB ?? [])]);
    expect(ofA?.length).toBe((await statusOf(a))?.channelCount);
    expect(ofB?.length).toBe((await statusOf(b))?.channelCount);
    // The same id names another channel in each, and finds the one of the subscription asked.
    expect(await library.channel(of(a, "2014"))).toMatchObject({
      ...of(a, "2014"),
      name: "EARTH XTRA HD",
    });
    expect(await library.channel(of(b, "2014"))).toMatchObject({
      ...of(b, "2014"),
      name: "UK: OPEN PLUS HD",
    });
    expect(
      (await library.channels({ channels: [of(b, "2014"), of(a, "2014")] })).map(
        (each) => each.subscriptionId,
      ),
    ).toEqual([b, a]);

    // Each keeps its own cache, and both show again without a provider.
    await Promise.all([first.close(), second.close()]);
    const restarted = (await started(dataDir)).library;
    expect(await restarted.channels({})).toEqual(all);
  });

  it("shows categories of the same country and name as one, with whose each is underneath", async () => {
    const { library, a, b } = await two();

    const categories = await library.categories();

    const entertainment = categories.find(
      (each) => each.group === "United Kingdom" && each.title === "Entertainment",
    );

    // One list for both, named by the first subscription's category.
    expect(entertainment).toMatchObject({ ...of(a, "2"), members: [of(a, "2"), of(b, "2")] });
    const listed = await library.channels({ category: of(a, "2") });
    expect(listed.map((each) => each.subscriptionId)).toEqual([a, a, a, a, a, b, b, b]);
    expect(entertainment?.channelCount).toBe(listed.length);
    // Either of its categories names the same list.
    expect(await library.channels({ category: of(b, "2") })).toEqual(listed);

    // A category only one of them has stays that one's.
    const spanishMovies = categories.find(
      (each) => each.group === "Spain" && each.title === "Movies",
    );

    expect(spanishMovies).toMatchObject({ ...of(a, "49"), members: [of(a, "49")] });
    const spanishMoviesListed = await library.channels({ category: of(a, "49") });
    expect(spanishMoviesListed.length).toBeGreaterThan(0);
    expect(spanishMoviesListed.every((each) => each.subscriptionId === a)).toBe(true);
    expect(spanishMovies?.channelCount).toBe(spanishMoviesListed.length);
    expect(new Set(categories.map((each) => `${each.group}|${each.title}`)).size).toBe(
      categories.length,
    );
  });

  it("marks the channels another subscription lists under the same name, and no other", async () => {
    const { library, subscriptions, a, b } = await two();

    const named = async (name: string) =>
      (await library.channels({})).filter((each) => each.name === name);

    expect(await named("TEST | H.264 + AAC")).toMatchObject([
      { subscriptionId: a, ambiguous: true },
      { subscriptionId: b, ambiguous: true },
    ]);
    // Told apart wherever it shows: by id, in a category and in a search.
    expect(await library.channel(of(b, "1000"))).toMatchObject({ ambiguous: true });
    expect(
      (await library.channels({ query: "h 264 aac" })).map((each) => [
        each.subscriptionId,
        each.ambiguous,
      ]),
    ).toEqual([
      [a, true],
      [b, true],
    ]);
    // Marked exactly where the other subscription has a channel that shows under that name.
    const all = await library.channels({});

    const titles = (subscriptionId: string) =>
      new Set(
        all.flatMap((each) =>
          each.subscriptionId === subscriptionId ? [each.title.toLowerCase()] : [],
        ),
      );

    const others = { [a]: titles(b), [b]: titles(a) };
    expect(all.some((each) => !each.ambiguous)).toBe(true);

    for (const each of all) {
      expect([each.name, each.ambiguous ?? false]).toEqual([
        each.name,
        others[each.subscriptionId]?.has(each.title.toLowerCase()),
      ]);
    }

    // Once the other one is gone, nothing is left to tell it from.
    const gone = (await subscriptions.saved()).find((each) => each.id === b);
    await subscriptions.remove(b);
    await library.forget(gone!);

    const left = await library.channels({});
    expect(new Set(left.map((each) => each.subscriptionId))).toEqual(new Set([a]));
    expect(left.some((each) => each.ambiguous)).toBe(false);
    expect((await library.categories()).every((each) => each.members.length === 1)).toBe(true);
    await expect(library.channel(of(b, "1000"))).rejects.toMatchObject({
      error: { kind: "no-subscription" },
    });
  });

  it("searches every subscription before it cuts the list", async () => {
    const dataDir = await tempDir();
    const { library, subscriptions } = await started(dataDir);
    // The first has more matches than a search returns, none of them good: the word only sits
    // inside its names. The second, added later, has three names that start with it.
    const [many, few] = [await fakeProvider({ channels: 400 }), await fakeProvider()];
    many.serveChannels((all) => all.map((each, at) => ({ ...each, name: `Bravo ${at}` })));
    few.serveChannels((all) =>
      all.map((each, at) => ({ ...each, name: at < 3 ? `Ravo ${at}` : `Other ${at}` })),
    );
    const a = (await subscriptions.add(demoLogin(many))).id;
    const b = (await subscriptions.add(demoLogin(few))).id;
    await library.refresh(a);
    await library.refresh(b);

    const results = await library.channels({ query: "ravo" });

    expect(results).toHaveLength(200);
    expect(results.slice(0, 3).map(({ subscriptionId, title }) => [subscriptionId, title])).toEqual(
      [0, 1, 2].map((at) => [b, `Ravo ${at}`]),
    );
    expect(new Set(results.slice(3).map((each) => each.subscriptionId))).toEqual(new Set([a]));
  });

  it("keeps one subscription's channels when it can't be reached, and holds no other back", async () => {
    const { library, first, a, b, statusOf, updates } = await two();
    const before = await library.channels({});

    first.failCatalogue(503);
    await expect(library.refresh(a)).rejects.toMatchObject({
      error: { kind: "provider-error", status: 503 },
    });
    await library.refresh(b);

    expect(await library.channels({})).toEqual(before);
    expect(await statusOf(a)).toMatchObject({
      failure: { kind: "provider-error", status: 503 },
      failedAt: expect.any(Number),
    });
    expect(await statusOf(b)).toMatchObject({ failure: null, failedAt: null });
    expect(updates.filter((each) => each.failure).map((each) => each.subscriptionId)).toEqual([a]);
    // Failing again doesn't move the moment it began to fail.
    const since = (await statusOf(a))?.failedAt;
    await library.refresh(a).catch(() => {});
    expect((await statusOf(a))?.failedAt).toBe(since);
  });

  it("shows what is there while a new subscription's channels load, and then with them", async () => {
    const provider = await fakeProvider({ channels: 300 });
    const other = await fakeProvider({ channels: 200 });
    const dataDir = await tempDir();
    const { library, subscriptions, updates } = await started(dataDir);
    const a = (await subscriptions.add(demoLogin(provider))).id;
    const first = await library.channels({});
    const held = other.hold("channels");

    const b = (await subscriptions.add(demoLogin(other))).id;
    // Asked for while the new one's list is still on its way: no wait, and nothing missing.
    expect(await library.channels({})).toEqual(first);
    await held.arrived;
    held.release();
    await expect.poll(() => updates.some((each) => each.subscriptionId === b)).toBe(true);

    const both = await library.channels({});
    expect(new Set(both.map((each) => each.subscriptionId))).toEqual(new Set([a, b]));
  });

  it("shows the others' channels when one never answered, and fails only with nothing to show", async () => {
    const provider = await fakeProvider({ channels: 300 });
    const down = await fakeProvider({ channels: 200 });
    const dataDir = await tempDir();
    const { library, subscriptions, updates } = await started(dataDir);
    const b = (await subscriptions.add(demoLogin(down))).id;
    down.failCatalogue(500);

    // Alone, it has nothing to show but why.
    await expect(library.channels({})).rejects.toMatchObject({
      error: { kind: "provider-error", status: 500 },
    });

    const a = (await subscriptions.add(demoLogin(provider))).id;
    await library.refresh(a);

    const channels = await library.channels({});
    expect(new Set(channels.map((each) => each.subscriptionId))).toEqual(new Set([a]));
    expect(updates.findLast((each) => each.subscriptionId === b)).toMatchObject({
      channelCount: 0,
      fetchedAt: null,
      failure: { kind: "provider-error", status: 500 },
    });
  });
});

it("browses exact ordered scope with OR/AND facets, uncertain facts and main-enforced adult policy", async () => {
  const provider = await fakeProvider({ channels: 60 });
  const dataDir = await tempDir();

  const services = await started(dataDir, async (input, init) => {
    const action = new URL(String(input)).searchParams.get("action");

    if (action === "get_live_categories")
      return Response.json([
        { category_id: "1", category_name: "BE - FR | SPORT NEWS" },
        { category_id: "2", category_name: "UK - EN | SPORTS" },
        { category_id: "3", category_name: "BE | VLAANDEREN" },
        { category_id: "4", category_name: "Mystery" },
      ]);

    if (action === "get_live_streams")
      return Response.json([
        { stream_id: 10, name: "Studio", category_id: 1 },
        { stream_id: 11, name: "Match", category_id: 2 },
        { stream_id: 12, name: "Local", category_id: 3 },
        { stream_id: 13, name: "Unknown", category_id: 4 },
        { stream_id: 14, name: "Conflicting", category_ids: [1, 2] },
        { stream_id: 15, name: "Adult", category_id: 1, is_adult: "1" },
      ]);

    return fetch(input, init);
  });

  const first = await services.subscriptions.add(demoLogin(provider));
  const otherProvider = await fakeProvider({ channels: 60 });
  const second = await services.subscriptions.add(demoLogin(otherProvider));
  await services.library.refresh(first.id);
  await services.library.refresh(second.id);
  const scope = { kind: "all" as const };

  const filters = {
    browseTopics: ["sport" as const],
    countries: [],
    languages: [],
    subscriptions: [],
  };

  const result = await services.library.browse({
    scope,
    filters: { ...filters, countries: ["Belgium", "United Kingdom"], languages: ["fr"] },
    visibility: "viewer",
  });

  expect(result.channels.map((channel) => [channel.subscriptionId, channel.id])).toEqual([
    [first.id, "10"],
    [second.id, "10"],
  ]);
  expect(result.facets.languages).toEqual([
    { value: "fr", count: 2 },
    { value: "en", count: 2 },
  ]);
  expect(result.facets.countries).toEqual([{ value: "Belgium", count: 2 }]);
  expect(result.counts.languages).toBe(4);
  expect(result.counts.countries).toBe(2);
  expect(
    (await services.library.browse({ scope, filters, visibility: "viewer" })).channels,
  ).toHaveLength(6);

  const ordered = [
    { subscriptionId: second.id, id: "11" },
    { subscriptionId: first.id, id: "10" },
  ];

  expect(
    (
      await services.library.browse({
        scope: { kind: "channels", channels: ordered },
        filters: { ...filters, browseTopics: [] },
        visibility: "viewer",
      })
    ).channels.map((channel) => [channel.subscriptionId, channel.id]),
  ).toEqual(ordered.map((id) => [id.subscriptionId, id.id]));
  await services.settings.update({ adultTitles: true });
  const allFilters = { ...filters, browseTopics: [] };
  expect(
    (await services.library.browse({ scope, filters: allFilters, visibility: "viewer" })).channels,
  ).toHaveLength(12);
  expect(
    (await services.library.browse({ scope, filters, visibility: "viewer" })).channels,
  ).toHaveLength(6);
  expect(
    (await services.library.browse({ scope, filters: allFilters, visibility: "ordinary" }))
      .channels,
  ).toHaveLength(10);

  const other = await services.library.browse({
    scope,
    filters: { ...filters, browseTopics: ["other"] },
    visibility: "viewer",
  });

  expect(other.channels.map((channel) => channel.id)).toEqual(["13", "15", "13", "15"]);
});

describe("a viewer's channel choices", () => {
  const fhd = String(QUALITY_STREAM_IDS);
  const hd = String(QUALITY_STREAM_IDS + 1);
  const sd = String(QUALITY_STREAM_IDS + 2);
  const names = (channels: readonly LiveChannel[]) => channels.map((channel) => channel.title);

  /** The channel a change answers with: one its catalogue lists always comes back. */
  const listed = async (change: Promise<LiveChannel | null>) => {
    const channel = await change;

    if (!channel) throw new Error("The change answered no channel");

    return channel;
  };

  it("ignores adult choices for an admitted kids viewer", async () => {
    const { dataDir, own, library } = await connectedLibrary();
    const alternative = (await library.channels({})).find((channel) => channel.id !== fhd)!;
    await library.choose(own(fhd), {
      name: "Adult name",
      hidden: true,
      audio: { id: 257, language: "de" },
      fallbacks: [alternative],
    });

    const runtime = runtimeFor(
      Library.layer({ confirmDelay: 0 }).pipe(
        Layer.provide(Settings.layer(dataDir)),
        Layer.provide(
          Subscriptions.layer({ dataDir, secrets: testSecrets, providerOptions: { userAgent } }),
        ),
      ),
    );

    try {
      const service = await runtime.runPromise(Library);

      const read = await runtime.runPromise(
        service
          .channel(own(fhd))
          .pipe(
            Effect.provideService(AdmittedKids, { approved: [{ kind: "channel", ...own(fhd) }] }),
          ),
      );

      expect(read.title).toBe("Kwaliteit 1");
      expect(read.choices).toBeUndefined();

      const chosen = await runtime.runPromise(
        service.chosen.pipe(
          Effect.provideService(AdmittedKids, { approved: [{ kind: "channel", ...own(fhd) }] }),
        ),
      );

      expect(chosen).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it("shows the viewer's name and number, hides from lists only, and restores the provider's", async () => {
    const { library, own, restart } = await connectedLibrary();
    const before = await library.channel(own(fhd));
    const lists = await library.channels({});

    const everything = async () =>
      library.browse({
        scope: { kind: "all" },
        filters: { browseTopics: [], countries: [], languages: [], subscriptions: [] },
        visibility: "viewer",
      });

    const browsed = await everything();

    // Named by one of its streams, kept by the channel's own id.
    const renamed = await library.choose(own(sd), { name: "  Zebra Nieuws ", number: 7 });

    expect(renamed).toMatchObject({
      ...own(fhd),
      name: before.name,
      title: "Zebra Nieuws",
      number: 7,
      variants: before.variants,
      choices: { name: "Zebra Nieuws", number: 7 },
      provided: { title: "Kwaliteit 1", number: before.number },
    });
    expect(names(await library.channels({ query: "zebra" }))).toEqual(["Zebra Nieuws"]);
    expect((await (await restart()).channel(own(hd))).title).toBe("Zebra Nieuws");

    await library.choose(own(fhd), { hidden: true });
    const all = await library.channels({});

    expect(all).toHaveLength(lists.length - 1);
    expect(all.some((channel) => channel.id === fhd)).toBe(false);
    expect(await library.channels({ query: "zebra" })).toEqual([]);
    expect(await library.channels({ query: "kwaliteit" })).toEqual([]);
    expect(
      (
        await library.browse({
          scope: { kind: "channels", channels: [own(fhd)] },
          filters: { browseTopics: [], countries: [], languages: [], subscriptions: [] },
          visibility: "viewer",
        })
      ).channels,
    ).toEqual([]);
    expect((await everything()).total).toBe(browsed.total - 1);
    // Asked for by id, as playback, favourites and undoing it ask, it is there.
    expect(await library.channel(own(fhd))).toMatchObject({ choices: { hidden: true } });
    expect(names(await library.channels({ channels: [own(hd)] }))).toEqual(["Zebra Nieuws"]);
    expect(await library.chosen()).toMatchObject([
      {
        choices: { channel: own(fhd), name: "Zebra Nieuws", number: 7, hidden: true },
        channel: { ...own(fhd), title: "Zebra Nieuws" },
      },
    ]);

    // The provider's own name restores it, as does undoing every choice.
    expect(await library.choose(own(fhd), { name: "Kwaliteit 1" })).not.toHaveProperty(
      "choices.name",
    );
    const restored = await library.choose(own(fhd), RESTORE_CHANNEL);

    expect(restored).toEqual(before);
    expect(await library.chosen()).toEqual([]);
    expect(await library.channels({})).toEqual(lists);
    expect(await (await restart()).channel(own(fhd))).toEqual(before);
  });

  it("remembers the tracks picked for a channel alone", async () => {
    const { library, own, restart } = await connectedLibrary();
    const audio = { id: 257, language: "nl" };

    await library.choose(own(fhd), { audio, subtitles: "off" });

    expect((await (await restart()).channel(own(sd))).choices).toEqual({ audio, subtitles: "off" });
    expect((await listed(library.choose(own(fhd), { audio: null }))).choices).toEqual({
      subtitles: "off",
    });
    expect((await listed(library.choose(own(fhd), { subtitles: null }))).choices).toBeUndefined();
    expect(await library.chosen()).toEqual([]);
  });

  it("falls back only to other channels the viewer named and sees, and stops at a refusal", async () => {
    const [first, second] = [
      await fakeProvider({ channels: 300 }),
      await fakeProvider({ channels: 200 }),
    ];

    const { library, subscriptions } = await started(await tempDir());
    const a = (await subscriptions.add(demoLogin(first))).id;
    const b = (await subscriptions.add(demoLogin(second))).id;
    const of = (subscriptionId: string, id: string) => ({ subscriptionId, id });

    await expect(
      library.choose(of(a, fhd), { fallbacks: [of(b, fhd), of(a, sd)] }),
    ).rejects.toMatchObject({ error: { kind: "invalid-input" } });
    await expect(
      library.choose(of(a, fhd), { fallbacks: [of(b, "999999")] }),
    ).rejects.toMatchObject({ error: { kind: "channel-not-found", channelId: "999999" } });
    expect(await library.chosen()).toEqual([]);

    // The same channel named by two of its streams is one fallback, by its own id.
    const channel = await listed(
      library.choose(of(a, fhd), { fallbacks: [of(b, hd), of(b, sd), of(b, "1000")] }),
    );

    expect(channel.choices).toEqual({ fallbacks: [of(b, fhd), of(b, "1000")] });
    // Not a name: "Kwaliteit 1" of another subscription that wasn't named plays nowhere here.
    expect((await library.channel(of(b, fhd))).choices).toBeUndefined();

    const unavailable = { kind: "stream", failure: { kind: "unavailable", status: 404 } } as const;
    const refused = { kind: "stream", failure: { kind: "refused", status: 429 } } as const;

    expect(fallbackAfter(channel, unavailable, [])).toEqual(of(b, fhd));
    expect(fallbackAfter(channel, unavailable, [of(b, fhd)])).toEqual(of(b, "1000"));
    expect(fallbackAfter(channel, unavailable, [of(b, fhd), of(b, "1000")])).toBeNull();
    expect(fallbackAfter(channel, refused, [])).toBeNull();
    expect(fallbackAfter(channel, { kind: "invalid-login" }, [])).toBeNull();

    // Fallbacks of a subscription that went are not offered.
    await subscriptions.remove(b);

    expect((await library.channel(of(a, fhd))).choices).toBeUndefined();
  });

  it("undoes the choices of a channel its provider no longer lists", async () => {
    const provider = await fakeProvider({ channels: 60 });

    let channels = [
      { stream_id: 10, name: "First", category_id: "1" },
      { stream_id: 11, name: "Second", category_id: "1" },
      { stream_id: 12, name: "Third", category_id: "1" },
    ];

    const services = await started(await tempDir(), async (input, init) => {
      const action = new URL(String(input)).searchParams.get("action");

      if (action === "get_live_categories")
        return Response.json([{ category_id: "1", category_name: "News" }]);

      if (action === "get_live_streams") return Response.json(channels);

      return fetch(input, init);
    });

    const { library, subscriptions } = services;
    const { id: subscriptionId } = await subscriptions.add(demoLogin(provider));
    const gone = { subscriptionId, id: "12" };

    await library.choose(gone, { name: "Kept", hidden: true });
    channels = channels.slice(0, 2);
    await library.refresh(subscriptionId);

    expect(await library.chosen()).toMatchObject([{ choices: { channel: gone }, channel: null }]);
    // Only undoing it all applies to a channel that isn't listed.
    await expect(library.choose(gone, { hidden: false })).rejects.toMatchObject({
      error: { kind: "channel-not-found" },
    });
    expect(await library.choose(gone, RESTORE_CHANNEL)).toBeNull();
    expect(await library.chosen()).toEqual([]);
  });

  it("offers no fallback the viewer may not see now", async () => {
    const { library, settings, own } = await connectedLibrary(300, true);

    await expect(library.choose(own(fhd), { fallbacks: [own("4000")] })).rejects.toMatchObject({
      error: { kind: "channel-not-found" },
    });
    await settings.update({ adultTitles: true });
    expect((await listed(library.choose(own(fhd), { fallbacks: [own("4000")] }))).choices).toEqual({
      fallbacks: [own("4000")],
    });
    await library.choose(own(fhd), { fallbacks: [own("4000"), own("1000"), own("1001")] });
    await settings.update({ adultTitles: false });
    expect((await library.channel(own(fhd))).choices).toEqual({
      fallbacks: [own("1000"), own("1001")],
    });

    // A change names the fallbacks the viewer sees; the one they can't see now stays saved.
    await expect(
      library.choose(own(fhd), { fallbacks: [own("1000"), own("1001"), own("1002")] }),
    ).rejects.toMatchObject({ error: { kind: "invalid-input" } });
    expect((await listed(library.choose(own(fhd), { fallbacks: [own("1001")] }))).choices).toEqual({
      fallbacks: [own("1001")],
    });
    await settings.update({ adultTitles: true });
    expect((await library.channel(own(fhd))).choices).toEqual({
      fallbacks: [own("1001"), own("4000")],
    });
    // Undoing every choice forgets them all.
    await library.choose(own(fhd), RESTORE_CHANNEL);
    expect(await library.chosen()).toEqual([]);
  });
});
