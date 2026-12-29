import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Json, JsonObject } from "@mrstreamer/contracts/json";
import type { RawTitleRef, TitleRef } from "@mrstreamer/contracts/ondemand";
import type { OwnedId } from "@mrstreamer/contracts/subscription";
import type { TitleProgress, Viewing } from "@mrstreamer/contracts/viewing";
import { ViewingRecord, type RawTitleFilter } from "@mrstreamer/core/viewing/service";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { mainLayer } from "../src/main/runtime.ts";
import { Library } from "../src/main/services/library.ts";
import { Settings } from "../src/main/services/preferences.ts";
import { Subscriptions } from "../src/main/services/subscription.ts";
import { QUALITY_STREAM_IDS, type FakeProviderOptions } from "./fake-provider.ts";
import {
  collect,
  fakeProvider,
  promised,
  runtimeFor,
  tempDir,
  testConfig,
  testSecrets,
  userAgent,
  type Promised,
} from "./support.ts";
import "./quick-database.ts";

/** A title by the provider's ids alone, as one account's record keeps it. */
function rawTitle({ subscriptionId: _owner, ...raw }: TitleRef): RawTitleRef {
  return raw;
}

/** The record as one account sees it, by the provider's ids alone: what its rules are about. */
function plain(viewing: Viewing) {
  const ids = (channels: readonly OwnedId[]) => channels.map(({ id }) => id);

  return {
    favourites: ids(viewing.favourites),
    recent: ids(viewing.recent),
    continueWatching: viewing.continueWatching.map(plainProgress),
    sequence: viewing.sequence,
  };
}

function plainProgress(progress: TitleProgress) {
  return { ...progress, title: rawTitle(progress.title) };
}

/**
 * The viewing record as the app runs it, on two fake providers to switch accounts between, which
 * list the same channels under the same ids. `start` ends the app running before, if any, and
 * starts it again on the same data folder. `connect` saves one account in place of whichever was
 * saved, as a viewer does who removes a subscription and adds another: one is saved at a time.
 *
 * Its calls take and answer the provider's ids alone, named with the subscription saved at that
 * moment on their way in and stripped of it on their way out; `record` is the service itself.
 */
async function viewingApp(options: FakeProviderOptions = {}) {
  const dataDir = await tempDir();
  const providers = [await fakeProvider(options), await fakeProvider(options)] as const;

  let running: {
    readonly dispose: () => Promise<void>;
    readonly subscriptions: Promised<Subscriptions["Service"]>;
  } | null = null;

  /** The running app's subscriptions, or a login made before it starts. */
  const subscriptions = async () =>
    running?.subscriptions ??
    promised(
      runtimeFor(
        Subscriptions.layer({ dataDir, secrets: testSecrets, providerOptions: { userAgent } }),
      ),
      Subscriptions,
    );

  const start = async () => {
    await running?.dispose();
    const runtime = runtimeFor(mainLayer(testConfig(dataDir)));
    running = {
      dispose: () => runtime.dispose(),
      subscriptions: await promised(runtime, Subscriptions),
    };
    const viewing = await promised(runtime, ViewingRecord);
    const library = await promised(runtime, Library);
    const settings = await promised(runtime, Settings);
    /** The id of the subscription saved now. Without one, an id that names none that is. */
    const saved = async () => (await running?.subscriptions.list())?.[0]?.id ?? "no-subscription";
    /** `id` as the subscription saved now lists it. */
    const own = async (id: string): Promise<OwnedId> => ({ subscriptionId: await saved(), id });

    const owned = async ({ movieIds = [], seriesIds = [] }: RawTitleFilter) => ({
      movies: await Promise.all(movieIds.map(own)),
      series: await Promise.all(seriesIds.map(own)),
    });

    return {
      record: viewing,
      own,
      /** The library, whose refresh is the saved subscription's. */
      library: { ...library, refresh: async () => library.refresh(await saved()) },
      state: async () => plain(await viewing.state()),
      setFavourite: async (
        channelId: string,
        favourite: boolean,
        commandId: string = randomUUID(),
      ) => plain(await viewing.setFavourite(commandId, await own(channelId), favourite)),
      /**
       * Saves `order` as an editor would that read the favourites as `original`: from the
       * subscription saved now, unless `from` names the one it read them from.
       */
      reorder: async (
        original: readonly string[],
        order: readonly string[],
        { commandId = randomUUID(), from }: { commandId?: string; from?: string } = {},
      ) => {
        const subscriptionId = from ?? (await saved());

        const named = (ids: readonly string[]) =>
          ids.map((id): OwnedId => ({ subscriptionId, id }));

        return plain(
          await viewing.reorderFavourites(commandId, {
            original: named(original),
            order: named(order),
          }),
        );
      },
      /** The favourites Home, Live TV and Watch list, in their order: those the lists show. */
      listed: async () =>
        (await library.channels({ channels: (await viewing.state()).favourites })).map(
          ({ id }) => id,
        ),
      /** What Settings does when the viewer turns titles for adults on. */
      showAdults: () => settings.update({ adultTitles: true }),
      /** The subscription saved now, as an order names it. */
      subscription: saved,
      /** The account its record is stored under. */
      account: async () => (await running?.subscriptions.saved())?.[0]?.key ?? "",
      recordWatch: async (channelId: string, commandId: string = randomUUID()) =>
        plain(await viewing.recordWatch(commandId, await own(channelId))),
      /** A checkpoint of a play that began at `since`, by default now. */
      played: async (title: RawTitleRef, position: number, duration: number, since = Date.now()) =>
        plain(
          await viewing.recordProgress(
            randomUUID(),
            { ...title, subscriptionId: (await own(title.id)).subscriptionId },
            position,
            duration,
            since,
          ),
        ),
      remove: async (filter: RawTitleFilter) =>
        plain(await viewing.removeFromContinue(randomUUID(), await owned(filter))),
      finish: async (seriesIds: readonly string[]) =>
        plain(
          await viewing.finishSeries(randomUUID(), (await owned({ seriesIds })).series, Date.now()),
        ),
      progress: async (filter: RawTitleFilter) =>
        (await viewing.progress(await owned(filter))).map(plainProgress),
      /** The sequences the UI is told about from now on. */
      changes: () => collect(runtime, viewing.changes),
      /** What Remove subscription does with its box ticked. Returns the account's key. */
      erase: async () => {
        const key = (await running?.subscriptions.saved())?.[0]?.key ?? "";
        await viewing.erase(key);

        return key;
      },
    };
  };

  return {
    dataDir,
    providers,
    start,
    connect: async (account: 0 | 1) => {
      const service = await subscriptions();
      const server = providers[account].url;

      for (const other of await service.list()) {
        if (other.server !== server) await service.remove(other.id);
      }

      return service.add({ server, username: "demo", password: "demo" });
    },
    disconnect: async () => {
      const service = await subscriptions();

      for (const each of await service.list()) await service.remove(each.id);
    },
    writePreferences: async (file: JsonObject) => {
      await mkdir(dataDir, { recursive: true });
      await writeFile(join(dataDir, "preferences.json"), JSON.stringify(file));
    },
    readPreferences: async (): Promise<Json> =>
      JSON.parse(await readFile(join(dataDir, "preferences.json"), "utf8")),
    /** Runs `use` on the database through a connection of its own, as another build's would be. */
    database: <A>(use: (db: DatabaseSync) => A): A => {
      const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

      try {
        return use(db);
      } finally {
        db.close();
      }
    },
  };
}

const settings = { volume: 0.4, muted: true, lastChannelId: "818", lastCategoryId: "7" };

describe("viewing record", () => {
  it("keeps favourites in the order added and twelve recent channels, across restarts", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();

    for (const id of ["a", "b", "c", "d"]) await viewing.setFavourite(id, true);
    await viewing.setFavourite("b", false);
    await viewing.setFavourite("a", true);

    for (const id of ["a", "b", "c", "a"]) await viewing.recordWatch(id);

    for (let index = 0; index < 20; index++) await viewing.recordWatch(`x${index}`);
    const latest = await viewing.recordWatch("b");

    expect(latest.favourites).toEqual(["a", "c", "d"]);
    expect(latest.recent).toHaveLength(12);
    expect(latest.recent.slice(0, 3)).toEqual(["b", "x19", "x18"]);
    expect(await (await app.start()).state()).toEqual(latest);
  });

  it("changes nothing more when a command arrives again", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();

    await viewing.setFavourite("a", true, "star");
    await viewing.setFavourite("a", false, "unstar");
    await viewing.recordWatch("a", "watch-a");
    const before = await viewing.recordWatch("b", "watch-b");

    expect(await viewing.setFavourite("a", true, "star")).toEqual(before);
    expect(await viewing.recordWatch("a", "watch-a")).toEqual(before);
    expect(before).toMatchObject({ favourites: [], recent: ["b", "a"] });
  });

  it("shows each account its own lists, and none without one", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    await viewing.setFavourite("a", true);

    await app.connect(1);
    expect(await viewing.state()).toMatchObject({ favourites: [], recent: [] });
    await viewing.setFavourite("b", true);

    await app.connect(0);
    expect((await viewing.state()).favourites).toEqual(["a"]);

    await app.disconnect();
    expect(await viewing.state()).toEqual({
      favourites: [],
      recent: [],
      continueWatching: [],
      sequence: 0,
    });
    await expect(viewing.setFavourite("c", true)).rejects.toMatchObject({
      error: { kind: "no-subscription" },
    });
  });

  it("tells the UI how far the record has come after each change", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    const seen = await viewing.changes();

    const first = await viewing.setFavourite("a", true);
    const second = await viewing.recordWatch("a");

    expect(seen).toEqual([first.sequence, second.sequence]);
    expect(second.sequence).toBeGreaterThan(first.sequence);
  });

  it("brings in the lists preferences.json kept once, and leaves only the settings there", async () => {
    const app = await viewingApp();
    const lists = { favouriteChannelIds: ["f1", "f2"], recentChannelIds: ["r1", "r2", "r3"] };
    await app.writePreferences({ ...settings, ...lists });
    await app.connect(0);

    const viewing = await app.start();

    expect(await viewing.state()).toMatchObject({
      favourites: ["f1", "f2"],
      recent: ["r1", "r2", "r3"],
    });
    expect(await app.readPreferences()).toEqual(settings);

    // Lists back in the file, as after a crash before it was cleaned or a run of an older
    // version, are removed without being brought in again.
    await viewing.setFavourite("f1", false);
    await app.writePreferences({ ...settings, ...lists });
    const restarted = await app.start();

    expect((await restarted.state()).favourites).toEqual(["f2"]);
    expect(await app.readPreferences()).toEqual(settings);
  });

  it("keeps the lists in preferences.json until there is an account to bring them into", async () => {
    const app = await viewingApp();
    const lists = { favouriteChannelIds: ["f1"], recentChannelIds: ["r1"] };
    await app.writePreferences({ ...settings, ...lists });
    await app.start();

    expect(await app.readPreferences()).toEqual({ ...settings, ...lists });

    await app.connect(0);
    const restarted = await app.start();

    expect(await restarted.state()).toMatchObject({ favourites: ["f1"], recent: ["r1"] });
  });

  it("rebuilds the lists and titles from the events when the stored state is gone", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();

    for (const id of ["a", "b", "c"]) await viewing.setFavourite(id, true);
    await viewing.setFavourite("b", false);

    for (const id of ["a", "b", "a"]) await viewing.recordWatch(id);
    await viewing.played(movie("m1"), 600, 6000);
    await viewing.played(episode("e1", "s1", 1, 1), 2700, 2700);
    await viewing.played(movie("m2"), 900, 6000);
    await viewing.remove({ movieIds: ["m2"] });
    await viewing.played(episode("f9", "s2", 1, 9), 2700, 2700);
    await viewing.finish(["s2"]);
    const before = await viewing.state();
    const series = await viewing.progress({ seriesIds: ["s1"] });
    await app.connect(1);
    await viewing.setFavourite("z", true);
    await app.connect(0);

    // What a change to the rules does: the state is dropped and the version no longer matches.
    const db = new DatabaseSync(join(app.dataDir, "mrstreamer.db"));
    db.exec("delete from state; delete from titles; delete from meta where key = 'state-version';");
    db.close();

    const restarted = await app.start();
    expect(await restarted.state()).toEqual(before);
    expect(await restarted.progress({ seriesIds: ["s1"] })).toEqual(series);
  });

  it("opens a record written before movies and series, and keeps its lists", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    await viewing.setFavourite("a", true);
    const before = await viewing.state();
    await app.disconnect();
    await app.connect(0);

    // The database as the first builds with a viewing record wrote it: no payload, no titles.
    const db = new DatabaseSync(join(app.dataDir, "mrstreamer.db"));
    db.exec("drop table titles; alter table events drop column payload;");
    db.close();

    const restarted = await app.start();
    expect(await restarted.state()).toEqual(before);
    const played = await restarted.played(movie("m1"), 600, 6000);
    expect(played.continueWatching.map((entry) => entry.title)).toEqual([movie("m1")]);
  });
});

/**
 * Moves the clock a minute on, so a play begun now began after what came before. From the first
 * call the clock stands still between calls, until the test ends.
 */
function later(): void {
  if (!vi.isFakeTimers()) {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
  }

  vi.setSystemTime(Date.now() + 60_000);
}

describe("channels with several streams", () => {
  // The fake provider's channel in Full HD, HD and SD.
  const fhd = String(QUALITY_STREAM_IDS);
  const hd = String(QUALITY_STREAM_IDS + 1);
  const sd = String(QUALITY_STREAM_IDS + 2);

  it("shows lists kept by stream by channel, once each, and unstars every stream of it", async () => {
    const app = await viewingApp();
    // Lists as builds before channels joined their streams kept them: by stream.
    await app.writePreferences({
      ...settings,
      favouriteChannelIds: [hd, "gone"],
      recentChannelIds: [sd, fhd, "gone"],
    });
    await app.connect(0);
    const viewing = await app.start();
    await viewing.library.refresh();

    expect(await viewing.state()).toMatchObject({
      favourites: [fhd, "gone"],
      recent: [fhd, "gone"],
    });
    expect((await viewing.setFavourite(fhd, false)).favourites).toEqual(["gone"]);
  });

  it("keeps a starred channel when the provider drops or reorders its streams", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    await viewing.library.refresh();

    expect((await viewing.setFavourite(sd, true)).favourites).toEqual([fhd]);
    expect((await viewing.recordWatch(sd)).recent).toEqual([fhd]);
    // Builds before channels joined their streams, Stable 0.0.3 among them, read the stored
    // list as it is: they show the channel's three streams, and lose nothing.
    const db = new DatabaseSync(join(app.dataDir, "mrstreamer.db"));
    const stored = db.prepare("select favourites from state").get();
    db.close();
    expect(JSON.parse(String(stored?.["favourites"]))).toEqual([fhd, hd, sd]);

    const [provider] = app.providers;
    provider.serveChannels((all) => all.filter(({ streamId }) => String(streamId) !== fhd));
    await viewing.library.refresh();
    const { favourites } = await viewing.record.state();
    expect(await viewing.library.channels({ channels: favourites })).toMatchObject([
      { id: hd, title: "Kwaliteit 1", variants: [{ id: hd }, { id: sd }] },
    ]);

    provider.serveChannels((all) => all.toReversed());
    await viewing.library.refresh();
    expect((await viewing.state()).favourites).toEqual([fhd]);
  });
});

describe("the order of the favourites", () => {
  // Five of the fake provider's channels with one stream each, and its channel in three qualities.
  const [one, two, three, four, five] = ["1000", "1001", "1002", "1003", "1004"] as const;
  const fhd = String(QUALITY_STREAM_IDS);
  const hd = String(QUALITY_STREAM_IDS + 1);
  const sd = String(QUALITY_STREAM_IDS + 2);
  /** A channel the fake provider flags for adults, which the lists leave out by default. */
  const adult = "4000";

  /** The app on account 0 with its catalogue loaded and `ids` starred in that order. */
  async function withFavourites(ids: readonly string[], options: FakeProviderOptions = {}) {
    const app = await viewingApp(options);
    await app.connect(0);
    const viewing = await app.start();
    await viewing.library.refresh();

    for (const id of ids) await viewing.setFavourite(id, true);

    return { app, viewing, original: (await viewing.state()).favourites };
  }

  /** The stored favourites of an account: the provider's stream ids, as every build reads them. */
  const stored = (app: Awaited<ReturnType<typeof viewingApp>>, account: string): string[] =>
    app.database((db) => {
      const row = db.prepare("select favourites from state where account = ?").get(account);

      return JSON.parse(String(row?.["favourites"]));
    });

  it("lists the favourites in the order saved, across restarts, and puts a new one last", async () => {
    const { app, viewing, original } = await withFavourites([one, two, sd, three]);
    await viewing.recordWatch(two);
    await viewing.played(movie("m1"), 600, 6000);
    const before = await viewing.state();
    expect(original).toEqual([one, two, fhd, three]);

    const saved = await viewing.reorder(original, [three, fhd, one, two]);

    expect(saved.favourites).toEqual([three, fhd, one, two]);
    // History and progress are as they were, and so is what the provider says of each channel.
    expect(saved.recent).toEqual(before.recent);
    expect(saved.continueWatching).toEqual(before.continueWatching);

    const channels = await viewing.library.channels({
      channels: await Promise.all(saved.favourites.map(viewing.own)),
    });

    expect(channels.map(({ id, number }) => [id, number])).toEqual(
      [three, fhd, one, two].map((id) => [id, expect.any(Number)]),
    );
    expect(channels[1]?.variants.map(({ id }) => id)).toEqual([fhd, hd, sd]);

    const restarted = await app.start();
    expect(await restarted.listed()).toEqual([three, fhd, one, two]);
    // A channel starred now goes last, and so does one unstarred and starred again.
    await restarted.setFavourite(four, true);
    await restarted.setFavourite(three, false);
    await restarted.setFavourite(three, true);
    expect(await restarted.listed()).toEqual([fhd, one, two, four, three]);
  });

  it("moves a channel with every stream stored of it, and keeps its place when the provider drops or reorders them", async () => {
    const { app, viewing, original } = await withFavourites([sd, one, two]);

    await viewing.reorder(original, [one, fhd, two]);

    expect(stored(app, await viewing.account())).toEqual([one, fhd, hd, sd, two]);
    const [provider] = app.providers;
    provider.serveChannels((all) => all.filter(({ streamId }) => String(streamId) !== fhd));
    await viewing.library.refresh();
    expect(await viewing.listed()).toEqual([one, hd, two]);

    provider.serveChannels((all) => all.toReversed());
    await viewing.library.refresh();
    expect(await viewing.listed()).toEqual([one, fhd, two]);
    expect(await (await app.start()).listed()).toEqual([one, fhd, two]);
  });

  it("leaves a stream the provider dropped in its own place, where its channel shows again once it is back", async () => {
    const { app, viewing } = await withFavourites([sd, one, two]);
    const account = await viewing.account();
    const [provider] = app.providers;
    provider.serveChannels((all) => all.filter(({ streamId }) => String(streamId) !== fhd));
    await viewing.library.refresh();
    // While it is gone, the stream is a favourite of its own that no list shows.
    const without = (await viewing.state()).favourites;
    expect(without).toEqual([fhd, hd, one, two]);
    expect(await viewing.listed()).toEqual([hd, one, two]);

    // The channel goes last with the streams it has left, and the one gone stays first.
    await viewing.reorder(without, [one, two, hd]);
    expect(stored(app, account)).toEqual([fhd, one, two, hd, sd]);
    expect(await viewing.listed()).toEqual([one, two, hd]);

    // Listed again, the stream is the channel's once more. A channel shows at the first of its
    // streams stored, so it is back where that stream stood: the order made without it is lost
    // for this channel alone.
    provider.serveChannels((all) => all);
    await viewing.library.refresh();
    expect(await viewing.listed()).toEqual([fhd, one, two]);
  });

  it("leaves the favourites the lists don't show where they are, and adds or removes none", async () => {
    const { viewing, original } = await withFavourites([one, adult, two, "gone", three], {
      adultChannels: true,
    });

    expect(original).toEqual([one, adult, two, "gone", three]);
    expect(await viewing.listed()).toEqual([one, two, three]);

    const saved = await viewing.reorder(original, [three, one, two]);

    expect(saved.favourites).toEqual([three, adult, one, "gone", two]);
    // Shown again, the channel for adults is where it was among the others.
    await viewing.showAdults();
    expect(await viewing.listed()).toEqual([three, adult, one, two]);

    // An order can only arrange favourites: none twice, and no channel that isn't one.
    for (const order of [
      [one, one, two],
      [one, two, four],
    ]) {
      await expect(viewing.reorder(saved.favourites, order)).rejects.toMatchObject({
        error: { kind: "invalid-input" },
      });
    }

    expect((await viewing.state()).favourites).toEqual(saved.favourites);
  });

  it("refuses an order made from favourites that changed since, and takes one whatever was watched meanwhile", async () => {
    const { app, viewing, original } = await withFavourites([one, two, sd]);
    const refused = { error: { kind: "favourites-changed" } };

    // Watching a channel and a movie moves the record on, and leaves the favourites alone.
    await viewing.recordWatch(one);
    await viewing.played(movie("m1"), 600, 6000);
    expect((await viewing.reorder(original, [two, one, fhd])).favourites).toEqual([two, one, fhd]);

    // A favourite starred since.
    const reordered = (await viewing.state()).favourites;
    await viewing.setFavourite(three, true);
    await expect(viewing.reorder(reordered, [fhd, one, two])).rejects.toMatchObject(refused);

    // The provider dropped a stream since, so the channel shows by another of them.
    const starred = (await viewing.state()).favourites;
    const [provider] = app.providers;
    provider.serveChannels((all) => all.filter(({ streamId }) => String(streamId) !== fhd));
    await viewing.library.refresh();
    await expect(viewing.reorder(starred, [three, fhd, one, two])).rejects.toMatchObject(refused);

    expect(await viewing.listed()).toEqual([two, one, hd, three]);
  });

  it("keeps each subscription's order to itself, though they list the same channels", async () => {
    const { app, viewing, original } = await withFavourites([one, two, three]);
    const first = { id: await viewing.subscription(), account: await viewing.account() };
    await app.connect(1);
    await viewing.library.refresh();

    for (const id of [one, two, three]) await viewing.setFavourite(id, true);
    const second = { id: await viewing.subscription(), account: await viewing.account() };
    const refused = { error: { kind: "favourites-changed" } };

    // An order made on the first account arrives once the second is connected: it lands on
    // neither, though the second's favourites look the same.
    await expect(
      viewing.reorder(original, [three, two, one], { from: first.id }),
    ).rejects.toMatchObject(refused);

    // Nor does one that names a channel of the first among the second's own.
    const mixed = original.map((id, at): OwnedId => ({
      subscriptionId: at === 0 ? first.id : second.id,
      id,
    }));

    await expect(
      viewing.record.reorderFavourites(randomUUID(), {
        original: mixed,
        order: mixed.toReversed(),
      }),
    ).rejects.toMatchObject(refused);
    expect(stored(app, first.account)).toEqual([one, two, three]);
    expect(stored(app, second.account)).toEqual([one, two, three]);

    await viewing.reorder(original, [two, three, one]);
    expect(stored(app, second.account)).toEqual([two, three, one]);
    await app.connect(0);
    expect((await viewing.state()).favourites).toEqual([one, two, three]);
  });

  it("refuses an order whose subscription went while its channels were read", async () => {
    const { app, viewing, original } = await withFavourites([one, two, three]);
    const first = { id: await viewing.subscription(), account: await viewing.account() };
    // After a start the catalogue is read from disk for the first command that needs it, and
    // the subscription is removed in that time.
    const restarted = await app.start();

    const refused = expect(
      restarted.reorder(original, [three, two, one], { from: first.id }),
    ).rejects.toMatchObject({ error: { kind: "favourites-changed" } });

    await app.disconnect();

    await refused;
    expect(stored(app, first.account)).toEqual([one, two, three]);
  });

  it("saves an order once however often it is sent, and writes nothing for one that changes nothing", async () => {
    const { viewing, original } = await withFavourites([one, two, three, four]);

    const saved = await viewing.reorder(original, [four, one, two, three], { commandId: "first" });
    // Sent again, as when its answer never arrived: the list it was made from is no longer the
    // one stored, and it is still done.
    expect(
      await viewing.reorder(original, [four, one, two, three], { commandId: "first" }),
    ).toEqual(saved);

    const later = await viewing.reorder(saved.favourites, [three, four, one, two]);
    expect(later.sequence).toBeGreaterThan(saved.sequence);
    // The first one late, after a newer order: the newer stands.
    expect(
      await viewing.reorder(original, [four, one, two, three], { commandId: "first" }),
    ).toEqual(later);
    expect(await viewing.reorder(later.favourites, [three, four, one, two])).toEqual(later);
  });

  it("keeps the order and the favourites when the database fails while saving, and saves on the retry", async () => {
    const { app, viewing, original } = await withFavourites([one, two, sd, three]);
    const before = await viewing.state();
    // The disk gives out part of the way through what a new order writes.
    app.database((db) =>
      db.exec(`create trigger full before insert on events when new.type = 'favourite-added'
               begin select raise(abort, 'disk full'); end`),
    );

    await expect(
      viewing.reorder(original, [three, fhd, two, one], { commandId: "save" }),
    ).rejects.toMatchObject({ error: { kind: "unexpected" } });
    expect(await viewing.state()).toEqual(before);
    expect(stored(app, await viewing.account())).toEqual([one, two, fhd, hd, sd, three]);

    app.database((db) => db.exec("drop trigger full"));
    const saved = await viewing.reorder(original, [three, fhd, two, one], { commandId: "save" });
    expect(saved.favourites).toEqual([three, fhd, two, one]);
  });

  it("writes an order as favourites removed and added, which older builds and a rebuild read the same", async () => {
    const { app, viewing, original } = await withFavourites([one, two, sd, three, four]);
    const first = await viewing.reorder(original, [four, three, fhd, two, one]);
    await viewing.setFavourite(five, true);

    const second = await viewing.reorder(
      [...first.favourites, five],
      [five, fhd, four, one, three, two],
    );

    const account = await viewing.account();

    // A build from before favourites could be ordered knows these events alone, and works the
    // list out from them as it always did.
    const events = app.database((db) =>
      db
        .prepare("select type, channel_id from events where account = ? order by sequence")
        .all(account),
    );

    const replayed = new Set<string>();

    for (const event of events) {
      const id = String(event["channel_id"]);

      if (event["type"] === "favourite-added") replayed.add(id);
      else if (event["type"] === "favourite-removed") replayed.delete(id);
      else throw new Error(`An older build skips ${String(event["type"])}.`);
    }

    expect([...replayed]).toEqual([five, fhd, hd, sd, four, one, three, two]);
    expect(stored(app, account)).toEqual([...replayed]);

    // What a change to the rules does: the lists are worked out from every event again.
    app.database((db) =>
      db.exec("delete from state; delete from meta where key = 'state-version';"),
    );
    expect(await (await app.start()).state()).toEqual(second);
  });
});

function movie(id: string): RawTitleRef {
  return { kind: "movie", id };
}

function episode(id: string, seriesId: string, season: number, number: number): RawTitleRef {
  return { kind: "episode", id, seriesId, season, episode: number };
}

describe("whose channels and titles the record names", () => {
  it("names each channel and title with the subscription that lists it", async () => {
    const app = await viewingApp();
    const { id: subscriptionId } = await app.connect(0);
    const viewing = await app.start();

    await viewing.setFavourite("a", true);
    await viewing.recordWatch("b");
    await viewing.played(movie("m1"), 600, 6000);
    const state = await viewing.record.state();

    expect(state.favourites).toEqual([{ subscriptionId, id: "a" }]);
    expect(state.recent).toEqual([{ subscriptionId, id: "b" }]);
    expect(state.continueWatching.map((entry) => entry.title)).toEqual([
      { subscriptionId, ...movie("m1") },
    ]);
    expect(await viewing.record.progress({ movies: [{ subscriptionId, id: "m1" }] })).toMatchObject(
      [{ title: { subscriptionId, ...movie("m1") }, position: 600 }],
    );
    // The record itself keeps the provider's ids, under the account, as every release reads it.
    const db = new DatabaseSync(join(app.dataDir, "mrstreamer.db"));
    const stored = db.prepare("select account, title from titles").all();
    db.close();
    expect(stored).toEqual([
      { account: `${app.providers[0].url}|demo`, title: JSON.stringify(movie("m1")) },
    ]);
  });

  it("refuses a change that names a subscription another has replaced", async () => {
    const app = await viewingApp();
    const before = await app.connect(0);
    const viewing = await app.start();
    await viewing.played(movie("m1"), 600, 6000);
    const gone = { subscriptionId: before.id, id: "a" };
    const late = { subscriptionId: before.id, ...movie("m1") };

    await app.connect(1);

    // What was under way for the first arrives after the second took its place.
    for (const change of [
      viewing.record.setFavourite(randomUUID(), gone, true),
      viewing.record.recordWatch(randomUUID(), gone),
      viewing.record.recordProgress(randomUUID(), late, 900, 6000, Date.now()),
      viewing.record.removeFromContinue(randomUUID(), { movies: [gone] }),
      viewing.record.finishSeries(randomUUID(), [gone], Date.now()),
    ]) {
      await expect(change).rejects.toMatchObject({ error: { kind: "no-subscription" } });
    }

    expect(await viewing.state()).toMatchObject({
      favourites: [],
      recent: [],
      continueWatching: [],
    });
    expect(
      await viewing.record.progress({ movies: [{ subscriptionId: before.id, id: "m1" }] }),
    ).toEqual([]);

    // The first account's record is as it was left, under the id it gets when it comes back.
    const back = await app.connect(0);
    expect(back.id).not.toBe(before.id);
    expect(await viewing.progress({ movieIds: ["m1"] })).toMatchObject([{ position: 600 }]);
  });
});

describe("how far movies and episodes got", () => {
  it("offers bounded recent started plays including finished movies as owned Home seeds after restart", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    await viewing.played(movie("barely"), 60, 6000);
    await viewing.played(movie("credits"), 5800, 6000);

    for (let index = 0; index < 35; index++) await viewing.played(movie(`m${index}`), 600, 6000);
    const first = await viewing.record.state();
    expect(first.recentTitles).toHaveLength(32);
    expect(
      first.recentTitles?.every(
        ({ title }) => title.subscriptionId === first.recentTitles?.[0]?.title.subscriptionId,
      ),
    ).toBe(true);
    expect((await (await app.start()).record.state()).recentTitles).toEqual(first.recentTitles);
    const restarted = await app.start();
    await restarted.played(movie("credits"), 5800, 6000);
    const recent = (await restarted.record.state()).recentTitles!;
    expect(recent[0]).toMatchObject({ title: { kind: "movie", id: "credits" }, finished: true });
    expect(recent.some(({ title }) => title.id === "barely")).toBe(false);
    await restarted.remove({ movieIds: ["credits"] });
    expect(
      (await restarted.record.state()).recentTitles?.some(({ title }) => title.id === "credits"),
    ).toBe(false);
    await app.connect(1);
    expect((await (await app.start()).record.state()).recentTitles).toEqual([]);
  });

  it("lists movies started and not finished, and the latest episode of each series", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();

    await viewing.played(movie("barely"), 60, 6000);
    await viewing.played(movie("halfway"), 3000, 6000);
    await viewing.played(movie("credits"), 5800, 6000);
    await viewing.played(episode("e1", "s1", 1, 1), 2650, 2700);
    await viewing.played(episode("e2", "s1", 1, 2), 30, 2700);
    await viewing.played(episode("p1", "pilot", 1, 1), 20, 2700);
    const state = await viewing.played(movie("halfway"), 3100, 6000);

    // The movie played last comes first; a series stays with its next episode even when that one
    // has barely started, and a pilot watched for seconds doesn't count yet.
    expect(
      state.continueWatching.map(({ title, position, finished }) => [title, position, finished]),
    ).toEqual([
      [movie("halfway"), 3100, false],
      [episode("e2", "s1", 1, 2), 30, false],
    ]);
    expect(await viewing.progress({ movieIds: ["credits", "unknown"] })).toMatchObject([
      { title: movie("credits"), finished: true },
    ]);
    expect(
      (await viewing.progress({ seriesIds: ["s1"] })).map((entry) => entry.title.id).sort(),
    ).toEqual(["e1", "e2"]);
    expect((await (await app.start()).state()).continueWatching).toEqual(state.continueWatching);
  });

  it("offers more titles than the row shows, so the ones the UI leaves out don't push others off", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    await viewing.played(movie("ordinary"), 600, 6000);
    // Twenty-five later ones, as films for adults the row leaves out would be.
    let state = await viewing.state();

    for (let index = 0; index < 25; index++)
      state = await viewing.played(movie(`m${index}`), 600, 6000);

    expect(state.continueWatching).toHaveLength(26);
    expect(state.continueWatching.at(-1)?.title).toEqual(movie("ordinary"));
  });

  it("keeps a finished episode in Continue watching, so its series offers the next one", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();

    const state = await viewing.played(episode("e3", "s1", 2, 3), 2690, 2700);

    expect(state.continueWatching).toMatchObject([
      { title: episode("e3", "s1", 2, 3), finished: true },
    ]);
  });

  it("takes every version of a movie or series out of Continue watching, across restarts, until played again", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    // Two versions of a film and two of a series, each played; another film stays.
    await viewing.played(movie("m1-nl"), 600, 6000);
    await viewing.played(movie("m1-4k"), 900, 6000);
    await viewing.played(episode("e1", "s1-nl", 1, 1), 600, 2700);
    await viewing.played(episode("e2", "s1-nl", 1, 2), 600, 2700);
    await viewing.played(episode("f1", "s1-en", 1, 1), 600, 2700);
    await viewing.played(movie("m2"), 600, 6000);

    await viewing.remove({ movieIds: ["m1-nl", "m1-4k", "m1-unplayed"] });
    const removed = await viewing.remove({ seriesIds: ["s1-nl", "s1-en"] });
    expect(removed.continueWatching.map((entry) => entry.title)).toEqual([movie("m2")]);

    const restarted = await app.start();
    expect((await restarted.state()).continueWatching.map((entry) => entry.title)).toEqual([
      movie("m2"),
    ]);
    // How far they got stays, for the details' Resume.
    expect(await restarted.progress({ movieIds: ["m1-4k"] })).toMatchObject([{ position: 900 }]);

    later();
    const again = await restarted.played(episode("e2", "s1-nl", 1, 2), 700, 2700);
    expect(again.continueWatching.map((entry) => entry.title)).toEqual([
      episode("e2", "s1-nl", 1, 2),
      movie("m2"),
    ]);
  });

  it("keeps a title out while the play going on when it was removed saves its progress", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    const began = Date.now();
    await viewing.played(movie("m1"), 600, 6000, began);
    await viewing.played(episode("e1", "s1", 1, 1), 600, 2700, began);
    await viewing.remove({ movieIds: ["m1"], seriesIds: ["s1"] });

    // Checkpoints a minute on, and the next episode of the same play.
    await viewing.played(movie("m1"), 660, 6000, began);
    const going = await viewing.played(episode("e2", "s1", 1, 2), 30, 2700, began);
    expect(going.continueWatching).toEqual([]);
    expect(await viewing.progress({ movieIds: ["m1"] })).toMatchObject([{ position: 660 }]);

    later();
    const resumed = await viewing.played(movie("m1"), 700, 6000);
    expect(resumed.continueWatching.map((entry) => entry.title)).toEqual([movie("m1")]);
  });

  it("takes a finished series out of Continue watching, every version played, until a play begun afterwards", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    const began = Date.now();
    // The Dutch version partly watched once, then the English one to its last episode.
    await viewing.played(episode("nl1", "s1-nl", 1, 1), 600, 2700, began - 60_000);
    await viewing.played(episode("en2", "s1-en", 1, 2), 2690, 2700, began);
    await viewing.played(movie("m1"), 600, 6000);

    const finished = await viewing.finish(["s1-nl", "s1-en", "s1-unplayed"]);
    expect(finished.continueWatching.map((entry) => entry.title)).toEqual([movie("m1")]);
    // Leaving the end saves that play once more.
    await viewing.played(episode("en2", "s1-en", 1, 2), 2700, 2700, began);

    const restarted = await app.start();
    expect((await restarted.state()).continueWatching.map((entry) => entry.title)).toEqual([
      movie("m1"),
    ]);
    later();
    const again = await restarted.played(episode("nl1", "s1-nl", 1, 1), 700, 2700);
    expect(again.continueWatching.map((entry) => entry.title)).toEqual([
      episode("nl1", "s1-nl", 1, 1),
      movie("m1"),
    ]);
  });

  it("opens a record from before removal times, keeping what it took out", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    await viewing.played(movie("m1"), 600, 6000);
    await viewing.played(movie("m2"), 600, 6000);
    await viewing.remove({ movieIds: ["m1"] });
    await app.disconnect();
    await app.connect(0);

    // The titles table as Stable 0.0.3 writes it.
    const db = new DatabaseSync(join(app.dataDir, "mrstreamer.db"));
    db.exec("alter table titles drop column removed_at;");
    db.close();

    const restarted = await app.start();
    expect((await restarted.state()).continueWatching.map((entry) => entry.title)).toEqual([
      movie("m2"),
    ]);
    later();
    const again = await restarted.played(movie("m1"), 700, 6000);
    expect(again.continueWatching.map((entry) => entry.title)).toEqual([movie("m1"), movie("m2")]);
  });

  it("keeps each account's progress and removals to itself", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    await viewing.played(movie("m1"), 600, 6000);
    await viewing.played(movie("m2"), 600, 6000);
    await viewing.remove({ movieIds: ["m2"] });

    await app.connect(1);
    expect((await viewing.state()).continueWatching).toEqual([]);
    expect(await viewing.progress({ movieIds: ["m1"] })).toEqual([]);
    await viewing.played(movie("m2"), 600, 6000);
    await viewing.remove({ movieIds: ["m1"] });

    await app.connect(0);
    expect(await viewing.progress({ movieIds: ["m1"] })).toMatchObject([{ position: 600 }]);
    expect((await viewing.state()).continueWatching.map((entry) => entry.title)).toEqual([
      movie("m1"),
    ]);
  });

  it("answers about a whole catalogue of movies in the order asked, from the account's own plays and marks", async () => {
    later();
    const app = await viewingApp();
    await app.connect(1);
    const viewing = await app.start();
    await viewing.played(movie("m1"), 60, 6000);
    await viewing.record.markTitles(
      randomUUID(),
      { kind: "film", versions: [await viewing.own("m5")] },
      true,
    );
    await app.connect(0);
    await viewing.played(movie("m1"), 100, 6000);
    await viewing.played(episode("m2", "s1", 1, 1), 200, 2700);
    await viewing.played(movie("m3"), 300, 6000);
    await viewing.played(movie("m4"), 400, 6000);

    for (const [id, watched] of [
      ["m1", false],
      ["m4", true],
      ["m6", true],
    ] as const)
      await viewing.record.markTitles(
        randomUUID(),
        { kind: "film", versions: [await viewing.own(id)] },
        watched,
      );

    const answers = async (movieIds: readonly string[]) => {
      const movies = await Promise.all(movieIds.map(viewing.own));
      const played = await viewing.progress({ movieIds });
      const marks = await viewing.record.filmMarks(movies);

      return {
        played: played.map(({ title, position }) => [title.id, position]),
        marked: marks.map((mark) => [mark.movie.id, mark.watched]),
      };
    };

    // More movies than the account has, most of them never played.
    const unplayed = Array.from({ length: 40 }, (_, at) => `unplayed-${at}`);
    expect(await answers(["m6", "m5", "m4", ...unplayed, "m2", "m1", "m3"])).toEqual({
      played: [
        ["m4", 400],
        ["m1", 100],
        ["m3", 300],
      ],
      marked: [
        ["m6", true],
        ["m4", true],
        ["m1", false],
      ],
    });
    // Fewer than it has.
    expect(await answers(["m4", "m1"])).toEqual({
      played: [
        ["m4", 400],
        ["m1", 100],
      ],
      marked: [
        ["m4", true],
        ["m1", false],
      ],
    });
  });

  it("leaves out a title it can't read, and still lists the others", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    await viewing.played(movie("m1"), 600, 6000);
    await viewing.played(movie("m2"), 600, 6000);
    app.database((db) => db.exec(`update titles set title = '{"kind":' where key = 'movie:m1'`));

    expect((await viewing.state()).continueWatching.map((entry) => entry.title)).toEqual([
      movie("m2"),
    ]);
    expect(await viewing.progress({ movieIds: ["m1", "m2", "m3"] })).toMatchObject([
      { title: movie("m2"), position: 600 },
    ]);
  });

  it("finds each movie by its whole id, also beside a row the database can't hand over", async () => {
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    const cut = "m1\u0000b";
    await viewing.played(movie("m1"), 100, 6000);
    await viewing.played(movie(cut), 200, 6000);
    await viewing.played(movie("m2"), 300, 6000);
    const listed = ["m1", cut, ...Array.from({ length: 40 }, (_, at) => `unplayed-${at}`)];

    const found = async () =>
      (await viewing.progress({ movieIds: listed })).map(({ title, position }) => [
        title.id,
        position,
      ]);

    const both = [
      ["m1", 100],
      [cut, 200],
    ];

    expect(await found()).toEqual(both);
    app.database((db) =>
      db.exec("update titles set at = 9223372036854775807 where key = 'movie:m2'"),
    );
    expect(await found()).toEqual(both);
  });

  it("reads every movie the saved account played or marked at once, naming one whose row can't be read beside the others", async () => {
    later();
    const app = await viewingApp();
    await app.connect(1);
    const viewing = await app.start();
    await viewing.played(movie("other"), 100, 6000);
    await app.connect(0);
    await viewing.played(movie("m1"), 60, 6000);
    await viewing.played(movie("m2"), 5999, 6000);
    await viewing.played(movie("m3"), 300, 6000);
    await viewing.played(movie("m\u0000b"), 400, 6000);
    await viewing.played(episode("m2", "s1", 1, 1), 200, 2700);

    for (const [id, watched] of [
      ["m2", false],
      ["m3", true],
      ["m4", true],
    ] as const)
      await viewing.record.markTitles(
        randomUUID(),
        { kind: "film", versions: [await viewing.own(id)] },
        watched,
      );

    // Played again after its mark, which says nothing of it any more.
    later();
    await viewing.played(movie("m3"), 500, 6000);

    const read = async () => {
      const { progress, marks, unreadable } = await viewing.record.movies();
      const subscriptionId = await viewing.subscription();
      const named = [...progress.map((each) => each.title), ...marks.map((mark) => mark.movie)];
      expect(new Set(named.map((each) => each.subscriptionId))).toEqual(new Set([subscriptionId]));

      return {
        played: Object.fromEntries(progress.map(({ title, position }) => [title.id, position])),
        marked: Object.fromEntries(marks.map((mark) => [mark.movie.id, mark.watched])),
        unreadable: unreadable.map((each) => {
          expect(each.subscriptionId).toBe(subscriptionId);

          return each.id;
        }),
      };
    };

    const whole = {
      played: { m1: 60, m2: 5999, m3: 500, "m\u0000b": 400 },
      marked: { m2: false, m4: true },
      unreadable: [],
    };

    expect(await read()).toEqual(whole);
    app.database((db) =>
      db.exec("update titles set at = 9223372036854775807 where key = 'movie:m1'"),
    );
    const { m1: _damaged, ...others } = whole.played;
    expect(await read()).toEqual({ ...whole, played: others, unreadable: ["m1"] });

    // A row goes by the movie it is kept under: what it says of another is neither's.
    app.database((db) =>
      db.exec(`
        update titles set title = '{"kind":' where key = 'movie:m2';
        update titles set title = '{"kind":"movie","id":"m5"}' where key = 'movie:m3';
        update marked_movies set mark = replace(mark, '"m4"', '"m6"') where movie = 'm4';
        update marked_movies set mark = '9223372036854775807' where movie = 'm3';
      `),
    );
    const { unreadable, ...rest } = await read();
    expect(rest).toEqual({ played: { "m\u0000b": 400 }, marked: { m2: false } });
    expect(new Set(unreadable)).toEqual(new Set(["m1", "m2", "m3", "m4"]));
  });

  it("fails its calls, and keeps the lists in preferences.json, when the database can't open", async () => {
    const app = await viewingApp();
    await app.writePreferences({ ...settings, favouriteChannelIds: ["f1"] });
    await mkdir(join(app.dataDir, "mrstreamer.db"));
    await app.connect(0);

    const viewing = await app.start();

    await expect(viewing.state()).rejects.toMatchObject({ error: { kind: "unexpected" } });
    await expect(viewing.record.movies()).rejects.toMatchObject({ error: { kind: "unexpected" } });
    expect(await app.readPreferences()).toMatchObject({ favouriteChannelIds: ["f1"] });
  });
});

describe("erasing an account's record", () => {
  it("deletes its favourites, history and progress for good, and only its own", async () => {
    const app = await viewingApp();
    await app.connect(1);
    const viewing = await app.start();
    await viewing.setFavourite("z", true);
    await viewing.played(movie("m9"), 600, 6000);
    const other = await viewing.state();
    await app.connect(0);
    await viewing.setFavourite("a", true);
    await viewing.recordWatch("a");
    await viewing.played(movie("m1"), 600, 6000);
    await viewing.played(episode("e1", "s1", 1, 1), 600, 2700);
    await viewing.remove({ movieIds: ["m1"] });

    const key = await viewing.erase();

    const empty = { favourites: [], recent: [], continueWatching: [] };
    expect(await viewing.state()).toMatchObject(empty);
    expect(await viewing.progress({ movieIds: ["m1"], seriesIds: ["s1"] })).toEqual([]);

    // Nothing of it stays in the file, for this build or an older one to find.
    const file = Buffer.concat(
      await Promise.all(
        ["mrstreamer.db", "mrstreamer.db-wal"].map((name) =>
          readFile(join(app.dataDir, name)).catch(() => Buffer.alloc(0)),
        ),
      ),
    );

    expect(file.includes(key)).toBe(false);

    // What a change to the rules does: the next start rebuilds everything from the events.
    const db = new DatabaseSync(join(app.dataDir, "mrstreamer.db"));
    db.exec("delete from state; delete from titles; delete from meta where key = 'state-version';");
    db.close();
    const restarted = await app.start();
    expect(await restarted.state()).toMatchObject(empty);
    await app.connect(1);
    expect(await restarted.state()).toEqual(other);
  });
});

describe("the viewing record of several subscriptions", () => {
  /**
   * The app with two subscriptions saved, whose providers list other channels under the same
   * ids. `start` begins it again on the same data folder, also with a keychain that opens nothing.
   */
  async function two() {
    const dataDir = await tempDir();
    const [first, second] = [await fakeProvider(), await fakeProvider({ channels: 200 })];

    const start = async (secrets = testSecrets) => {
      const runtime = runtimeFor(mainLayer({ ...testConfig(dataDir), secrets }));

      return {
        runtime,
        viewing: await promised(runtime, ViewingRecord),
        library: await promised(runtime, Library),
        subscriptions: await promised(runtime, Subscriptions),
      };
    };

    const app = await start();
    const login = (server: string) => ({ server, username: "demo", password: "demo" });
    const a = (await app.subscriptions.add(login(first.url))).id;
    const b = (await app.subscriptions.add(login(second.url))).id;
    await app.library.channels({});

    /** Each account's own stored favourites, by the provider's ids, as any build reads them. */
    const stored = () => {
      const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

      try {
        const rows = db.prepare("select account, favourites from state").all();

        return Object.fromEntries(
          rows.map((row) => [
            String(row["account"]) === `${first.url}|demo` ? "a" : "b",
            JSON.parse(String(row["favourites"])) as string[],
          ]),
        );
      } finally {
        db.close();
      }
    };

    return { ...app, dataDir, start, first, second, a, b, stored, login };
  }

  const of = (subscriptionId: string, id: string): OwnedId => ({ subscriptionId, id });

  const star = async (
    viewing: Promised<ViewingRecord["Service"]>,
    channels: readonly OwnedId[],
  ) => {
    let last: Viewing | null = null;

    for (const channel of channels) last = await viewing.setFavourite(randomUUID(), channel, true);

    return last;
  };

  it("lists every subscription's favourites in the order starred, and recent channels by when watched", async () => {
    const { viewing, start, a, b, stored } = await two();
    const starred = [of(a, "2014"), of(b, "2014"), of(a, "2015"), of(b, "2016")];

    await star(viewing, starred);

    for (const channel of [of(a, "2018"), of(b, "2018"), of(a, "2014")]) {
      await viewing.recordWatch(randomUUID(), channel);
    }

    const state = await viewing.state();
    expect(state.favourites).toEqual(starred);
    expect(state.recent).toEqual([of(a, "2014"), of(b, "2018"), of(a, "2018")]);
    // Each account keeps its own, by the provider's ids alone, as every build reads it.
    expect(stored()).toEqual({ a: ["2014", "2015"], b: ["2014", "2016"] });
    // The same after a restart, which reads where each stands from what is stored.
    expect(await (await start()).viewing.state()).toEqual(state);

    // One unstarred goes, and starred again comes back last, after the other's too.
    await viewing.setFavourite(randomUUID(), of(a, "2014"), false);
    const again = await viewing.setFavourite(randomUUID(), of(a, "2014"), true);
    expect(again.favourites).toEqual([...starred.slice(1), of(a, "2014")]);
  });

  it("keeps the twelve channels watched last, whichever subscription they are of", async () => {
    const { viewing, a, b } = await two();
    const watched = Array.from({ length: 16 }, (_, at) => of(at % 2 ? b : a, String(2014 + at)));

    for (const channel of watched) await viewing.recordWatch(randomUUID(), channel);

    expect((await viewing.state()).recent).toEqual(watched.toReversed().slice(0, 12));
  });

  it("puts the favourites of several subscriptions in one order, each moving in its own record", async () => {
    const { viewing, start, a, b, stored } = await two();
    const [a1, b1, a2, b2] = [of(a, "2014"), of(b, "2014"), of(a, "2015"), of(b, "2016")];
    const original = [a1, b1, a2, b2];
    await star(viewing, original);
    const order = [b2, a1, b1, a2];
    const commandId = randomUUID();

    const saved = await viewing.reorderFavourites(commandId, { original, order });

    expect(saved.favourites).toEqual(order);
    expect(stored()).toEqual({ a: ["2014", "2015"], b: ["2016", "2014"] });
    expect((await (await start()).viewing.state()).favourites).toEqual(order);
    // Sent again, it changes nothing more.
    const { sequence } = saved;
    expect((await viewing.reorderFavourites(commandId, { original, order })).sequence).toBe(
      sequence,
    );

    // One sent to the end moves alone: the rest stay where they stand.
    const moved = await viewing.reorderFavourites(randomUUID(), {
      original: order,
      order: [a1, b1, a2, b2],
    });

    expect(moved.favourites).toEqual([a1, b1, a2, b2]);
    expect(stored()).toEqual({ a: ["2014", "2015"], b: ["2014", "2016"] });
    // A new favourite of either goes last.
    const added = await viewing.setFavourite(randomUUID(), of(a, "2018"), true);
    expect(added.favourites).toEqual([a1, b1, a2, b2, of(a, "2018")]);
  });

  it("refuses an order made from other favourites, or for a subscription that went", async () => {
    const { viewing, subscriptions, a, b, stored, second, login } = await two();
    const [a1, b1, a2] = [of(a, "2014"), of(b, "2014"), of(a, "2015")];
    const original = [a1, b1, a2];
    await star(viewing, original);
    const refused = { error: { kind: "favourites-changed" } };

    // Starred since in the other subscription: the list the order was made from is gone.
    await viewing.setFavourite(randomUUID(), of(b, "2016"), true);
    await expect(
      viewing.reorderFavourites(randomUUID(), { original, order: [a2, b1, a1] }),
    ).rejects.toMatchObject(refused);
    await viewing.setFavourite(randomUUID(), of(b, "2016"), false);

    await subscriptions.remove(b);
    // The other's favourites went from the lists with it, and an order that names them lands nowhere.
    expect((await viewing.state()).favourites).toEqual([a1, a2]);
    await expect(
      viewing.reorderFavourites(randomUUID(), { original, order: [a2, b1, a1] }),
    ).rejects.toMatchObject(refused);
    expect(stored()).toEqual({ a: ["2014", "2015"], b: ["2014"] });

    // Its record was kept: added again, its favourite is back where it was starred.
    const back = (await subscriptions.add(login(second.url))).id;
    expect(back).not.toBe(b);
    expect((await viewing.state()).favourites).toEqual([a1, of(back, "2014"), a2]);
  });

  it("reads an order another build gave one account's favourites, among the others'", async () => {
    const { viewing, runtime, start, dataDir, first, a, b } = await two();
    const [a1, b1, a2] = [of(a, "2014"), of(b, "2014"), of(a, "2015")];
    await star(viewing, [a1, b1, a2]);
    await runtime.dispose();

    // A build that knows one subscription moves its first favourite to the end: the favourite
    // removed and added again in that account's record, and the list they add up to.
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));
    const account = `${first.url}|demo`;

    const event = db.prepare(
      "insert into events (account, type, version, channel_id, at, command_id) values (?, ?, 1, '2014', ?, 'another-build')",
    );

    event.run(account, "favourite-removed", Date.now());
    const { lastInsertRowid } = event.run(account, "favourite-added", Date.now());
    db.prepare("update state set favourites = ?, sequence = ? where account = ?").run(
      JSON.stringify(["2015", "2014"]),
      Number(lastInsertRowid),
      account,
    );
    db.close();

    expect((await (await start()).viewing.state()).favourites).toEqual([b1, a2, a1]);
  });

  it("keeps each subscription's titles and progress its own, under ids both use", async () => {
    const { viewing, a, b } = await two();

    const movie = (subscriptionId: string): TitleRef => ({
      kind: "movie",
      subscriptionId,
      id: "91001",
    });

    // The clock stands still until moved on, so each step comes later than the one before: two
    // of them fit in one millisecond, which names neither as the later.
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
    const moveOn = () => vi.setSystemTime(Date.now() + 60_000);

    await viewing.recordProgress(randomUUID(), movie(a), 600, 6000, Date.now());
    moveOn();
    await viewing.recordProgress(randomUUID(), movie(b), 1200, 5400, Date.now());

    const state = await viewing.state();
    // The one played last first, each with where its own file stopped.
    expect(
      state.continueWatching.map(({ title, position }) => [title.subscriptionId, position]),
    ).toEqual([
      [b, 1200],
      [a, 600],
    ]);
    expect(await viewing.progress({ movies: [of(a, "91001")] })).toMatchObject([
      { title: movie(a), position: 600, duration: 6000 },
    ]);
    expect(
      (await viewing.progress({ movies: [of(b, "91001"), of(a, "91001")] })).map(
        ({ title, position }) => [title.subscriptionId, position],
      ),
    ).toEqual([
      [a, 600],
      [b, 1200],
    ]);

    // Taken out of Continue watching by its versions, each in the record of its own subscription.
    moveOn();

    const removed = await viewing.removeFromContinue(randomUUID(), {
      movies: [of(a, "91001"), of(b, "91001")],
    });

    expect(removed.continueWatching).toEqual([]);
    // A version of a subscription that isn't saved takes nothing out, of anyone's.
    moveOn();
    await viewing.recordProgress(randomUUID(), movie(a), 900, 6000, Date.now());
    await expect(
      viewing.removeFromContinue(randomUUID(), {
        movies: [of(a, "91001"), of("another-subscription", "91001")],
      }),
    ).rejects.toMatchObject({ error: { kind: "no-subscription" } });
    expect((await viewing.state()).continueWatching).toHaveLength(1);
  });

  it("marks a film's versions of every subscription in one save, keeps each one's history its own, and marks none for one not saved", async () => {
    const { viewing, a, b } = await two();
    later();
    await viewing.recordProgress(
      randomUUID(),
      { kind: "movie", ...of(a, "91001") },
      600,
      6000,
      Date.now(),
    );
    later();
    const versions = [of(a, "91001"), of(b, "91001")];

    await expect(
      viewing.markTitles(
        randomUUID(),
        { kind: "film", versions: [...versions, of("gone", "91001")] },
        true,
      ),
    ).rejects.toMatchObject({ error: { kind: "no-subscription" } });
    expect(await viewing.filmMarks(versions)).toEqual([]);

    expect((await viewing.markTitles(randomUUID(), { kind: "film", versions }, true)).changed).toBe(
      2,
    );

    // One entry per subscription's version: b's mark doesn't take a's progress for its own.
    expect(
      (await viewing.history()).map((entry) =>
        entry.kind === "movie"
          ? [entry.movie.subscriptionId, entry.progress?.position ?? null, entry.mark?.watched]
          : null,
      ),
    ).toEqual(
      expect.arrayContaining([
        [a, 600, true],
        [b, null, true],
      ]),
    );
    expect(await viewing.history()).toHaveLength(2);
  });

  it("keeps the lists of a subscription whose secret the keychain lost", async () => {
    const { viewing, runtime, start, a, b } = await two();
    const starred = [of(a, "2014"), of(b, "2014")];
    await star(viewing, starred);
    await runtime.dispose();

    const locked = await start({
      seal: testSecrets.seal,
      open: () => {
        throw new Error("The keychain opens nothing.");
      },
    });

    expect((await locked.subscriptions.list()).map((each) => each.needsSecret)).toEqual([
      true,
      true,
    ]);
    expect((await locked.viewing.state()).favourites).toEqual(starred);
    // A star is the viewer's own, whatever the provider can be asked.
    const without = await locked.viewing.setFavourite(randomUUID(), of(b, "2014"), false);
    expect(without.favourites).toEqual([of(a, "2014")]);
  });
});

describe("marking a film, a season or a series at once", () => {
  /** The Dutch version of "TEST | Formats": two seasons, of three episodes and of two. */
  const NL = "80000";

  /** The files the provider lists for its episodes, by season and number. */
  const FILES: Readonly<Record<string, string>> = {
    "1:1": "81000",
    "1:2": "81001",
    "1:3": "81002",
    "2:1": "81010",
    "2:2": "81011",
  };

  /** The app with one subscription saved, and the clock standing still until `later`. */
  async function marking() {
    later();
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();
    const series = await viewing.own(NL);

    const episodeOf = (season: number, number: number): TitleRef => ({
      kind: "episode",
      subscriptionId: series.subscriptionId,
      id: FILES[`${season}:${number}`] ?? "",
      seriesId: NL,
      season,
      episode: number,
    });

    return { app, viewing, series, episodeOf };
  }

  /** Where each marked series goes on, by season and number. */
  const goesOn = async (record: Promised<ViewingRecord["Service"]>) =>
    (await record.state()).marked.map(({ next }) => next && `${next.season}:${next.episode}`);

  const marks = async (record: Promised<ViewingRecord["Service"]>, series: OwnedId) =>
    (await record.episodes(series)).marks.map((mark) => `${mark.season}:${mark.episode}`);

  it("marks a season in one save, goes on after it, and Undo puts every episode back, also after a restart and a rebuild", async () => {
    const { app, viewing, series, episodeOf } = await marking();
    const { record } = viewing;
    // Watched to its end already: only the other two episodes change.
    await record.recordProgress(randomUUID(), episodeOf(1, 1), 2690, 2700, Date.now());
    later();
    const before = await record.episodes(series);

    const done = await record.markTitles("season", { kind: "season", series, season: 1 }, true);

    expect(done).toEqual({
      changed: 2,
      made: [{ kind: "series", title: series, revision: expect.any(Number) }],
    });
    expect(await marks(record, series)).toEqual(["1:2", "1:3"]);
    expect(await goesOn(record)).toEqual(["2:1"]);

    // The same after a restart, and once the marks are worked out from the events again.
    app.database((db) =>
      db.exec(
        "delete from marked_episodes; delete from marked_series; delete from meta where key = 'state-version';",
      ),
    );
    const restarted = (await app.start()).record;
    expect(await goesOn(restarted)).toEqual(["2:1"]);
    expect((await restarted.episodes(series)).undoable).toBe(done.made[0]?.revision);

    later();
    await restarted.undoMarks("undo", done.made);
    expect(await restarted.episodes(series)).toEqual(before);
    expect(await goesOn(restarted)).toEqual([]);
    // Sent again, it changes nothing more and fails nothing.
    await restarted.undoMarks("undo", done.made);
    expect(await restarted.episodes(series)).toEqual(before);
  });

  it("marks a whole series, leaves out what stands so already, and refuses a season it doesn't list, storing nothing", async () => {
    const { viewing, series } = await marking();
    const { record } = viewing;
    await record.markTitles(randomUUID(), { kind: "season", series, season: 1 }, true);
    later();
    const { sequence } = await record.state();

    await expect(
      record.markTitles(randomUUID(), { kind: "season", series, season: 9 }, true),
    ).rejects.toMatchObject({ error: { kind: "title-not-found" } });
    await expect(
      record.markTitles(
        randomUUID(),
        { kind: "series", series: { subscriptionId: "another-subscription", id: NL } },
        true,
      ),
    ).rejects.toMatchObject({ error: { kind: "no-subscription" } });
    expect((await record.state()).sequence).toBe(sequence);

    const all = await record.markTitles("all", { kind: "series", series }, true);
    expect(all.changed).toBe(2);
    expect(await goesOn(record)).toEqual([null]);
    // A retry recovers the original acknowledgement, including Undo revisions.
    expect(await record.markTitles("all", { kind: "series", series }, true)).toEqual(all);
    expect(await record.markTitles(randomUUID(), { kind: "series", series }, true)).toEqual({
      changed: 0,
      made: [],
    });

    later();
    const unwatched = await record.markTitles(randomUUID(), { kind: "series", series }, false);
    expect(unwatched.changed).toBe(5);
    expect(await goesOn(record)).toEqual(["1:1"]);
    // The one Undo takes the series back to every episode watched.
    later();
    await record.undoMarks(randomUUID(), unwatched.made);
    expect(await goesOn(record)).toEqual([null]);
  });

  it("reports History Undo eligibility across every episode after a series mark", async () => {
    const { viewing, series, episodeOf } = await marking();
    const { record } = viewing;
    const done = await record.markTitles(randomUUID(), { kind: "season", series, season: 1 }, true);
    expect((await record.history()).find((entry) => entry.kind === "series")).toMatchObject({
      undoable: done.made[0]?.revision,
    });
    later();
    // A play outside the marked season still invalidates the entire series Undo.
    await record.recordProgress(randomUUID(), episodeOf(2, 1), 300, 2700, Date.now());
    expect((await record.history()).find((entry) => entry.kind === "series")).toMatchObject({
      undoable: null,
    });
  });

  it("recovers committed mark receipts and Undo after a lost acknowledgement and restart", async () => {
    const { app, viewing, series } = await marking();
    const scope = { kind: "season", series, season: 1 } as const;
    const before = await viewing.record.episodes(series);
    const done = await viewing.record.markTitles("lost-ack", scope, true);
    expect(done.changed).toBe(3);
    expect(await viewing.record.markTitles("lost-ack", scope, true)).toEqual(done);
    const restarted = await app.start();
    expect(await restarted.record.markTitles("lost-ack", scope, true)).toEqual(done);
    await restarted.record.undoMarks(randomUUID(), done.made);
    expect(await restarted.record.episodes(series)).toEqual(before);
  });

  it("marks every version of a film: it leaves Continue watching, the earlier play's late checkpoints change nothing, a play begun later takes over", async () => {
    const { app, viewing } = await marking();
    const { record, own } = viewing;
    const began = Date.now();
    await viewing.played(movie("m1-nl"), 600, 6000, began);
    later();
    await viewing.played(movie("m2"), 600, 6000);
    later();
    const versions = [await own("m1-nl"), await own("m1-4k")];

    const done = await record.markTitles(randomUUID(), { kind: "film", versions }, true);

    expect(done.changed).toBe(2);
    expect(done.made.map(({ kind, title }) => [kind, title.id])).toEqual([
      ["movie", "m1-nl"],
      ["movie", "m1-4k"],
    ]);
    expect((await viewing.state()).continueWatching.map(({ title }) => title)).toEqual([
      movie("m2"),
    ]);
    expect(
      (await record.filmMarks(versions)).map(({ movie, watched }) => [movie.id, watched]),
    ).toEqual([
      ["m1-nl", true],
      ["m1-4k", true],
    ]);

    // The play going on when it was marked saves late: how far it got stays as it was.
    await viewing.played(movie("m1-nl"), 660, 6000, began);
    expect(await viewing.progress({ movieIds: ["m1-nl"] })).toMatchObject([{ position: 600 }]);
    expect((await viewing.state()).continueWatching.map(({ title }) => title)).toEqual([
      movie("m2"),
    ]);

    // Undo puts it back in Continue watching where it was, after a restart too.
    const restarted = await app.start();
    later();
    await restarted.record.undoMarks(randomUUID(), done.made);
    expect((await restarted.state()).continueWatching.map(({ title }) => title)).toEqual([
      movie("m2"),
      movie("m1-nl"),
    ]);
    expect(await restarted.record.filmMarks(versions)).toEqual([]);

    // Marked unwatched: the version never played or marked stands so already and is left out.
    const unwatched = await restarted.record.markTitles(
      randomUUID(),
      { kind: "film", versions },
      false,
    );

    expect(unwatched.changed).toBe(1);
    expect((await restarted.state()).continueWatching.map(({ title }) => title)).toEqual([
      movie("m2"),
    ]);
    // A play begun later takes over from the mark.
    later();
    await restarted.played(movie("m1-nl"), 300, 6000);
    expect(await restarted.record.filmMarks(versions)).toEqual([]);
    expect((await restarted.state()).continueWatching.map(({ title }) => title)).toEqual([
      movie("m1-nl"),
      movie("m2"),
    ]);
  });

  it("refuses Undo, changing nothing, once a marked film or series was played, marked again or taken out of Continue watching", async () => {
    const { viewing, series, episodeOf } = await marking();
    const { record, own } = viewing;
    const versions = [await own("m1")];
    await viewing.played(movie("m1"), 600, 6000);
    later();
    const film = await record.markTitles(randomUUID(), { kind: "film", versions }, true);

    const season = await record.markTitles(
      randomUUID(),
      { kind: "season", series, season: 2 },
      true,
    );

    later();
    await record.recordProgress(randomUUID(), episodeOf(2, 1), 60, 2700, Date.now());
    const { sequence } = await record.state();

    // One stale part refuses all of it: the film's mark, which could be taken back, stays.
    await expect(
      record.undoMarks(randomUUID(), [...film.made, ...season.made]),
    ).rejects.toMatchObject({ error: { kind: "mark-changed" } });
    expect((await record.state()).sequence).toBe(sequence);
    expect(await record.filmMarks(versions)).toMatchObject([{ watched: true }]);

    await record.removeFromContinue(randomUUID(), { movies: versions });
    await expect(record.undoMarks(randomUUID(), film.made)).rejects.toMatchObject({
      error: { kind: "mark-changed" },
    });

    const again = await record.markTitles(randomUUID(), { kind: "film", versions }, false);
    await expect(record.undoMarks(randomUUID(), film.made)).rejects.toMatchObject({
      error: { kind: "mark-changed" },
    });
    await record.undoMarks(randomUUID(), again.made);
    expect(await record.filmMarks(versions)).toMatchObject([{ watched: true }]);

    // Played after its mark, a film's mark can't be taken back either.
    const other = [await own("m3")];
    const marked = await record.markTitles(randomUUID(), { kind: "film", versions: other }, true);
    later();
    await viewing.played(movie("m3"), 300, 6000);
    await expect(record.undoMarks(randomUUID(), marked.made)).rejects.toMatchObject({
      error: { kind: "mark-changed" },
    });
  });

  it("lists each film and series version played or marked, most recent first, whatever left Continue watching", async () => {
    const { viewing, series, episodeOf } = await marking();
    const { record, own } = viewing;
    await viewing.played(movie("m1"), 600, 6000);
    later();
    await record.recordProgress(randomUUID(), episodeOf(1, 1), 900, 2700, Date.now());
    later();
    await record.recordProgress(randomUUID(), episodeOf(1, 2), 300, 2700, Date.now());
    later();
    await viewing.remove({ movieIds: ["m1"] });
    await record.markTitles(randomUUID(), { kind: "film", versions: [await own("m2")] }, true);

    const history = await record.history();

    expect(
      history.map((entry) =>
        entry.kind === "movie"
          ? [entry.movie.id, entry.progress?.position ?? null, entry.mark?.watched ?? null]
          : [entry.series.id, entry.progress?.title.id ?? null, entry.mark],
      ),
    ).toEqual([
      ["m2", null, true],
      [NL, "81001", null],
      ["m1", 600, null],
    ]);
    expect(history[1]).toMatchObject({ kind: "series", series });

    // A mark a later play replaced no longer shows; the play does.
    later();
    await viewing.played(movie("m2"), 120, 6000);
    expect((await record.history())[0]).toMatchObject({
      kind: "movie",
      mark: null,
      progress: { position: 120 },
    });
  });

  it("lists each series once by the episode its own account played last, and what played at once in one order", async () => {
    later();
    const app = await viewingApp();
    await app.connect(0);
    const viewing = await app.start();

    const history = async () =>
      (await viewing.record.history()).map((entry) => [
        entry.kind === "movie" ? entry.movie.id : entry.series.id,
        entry.progress?.title.id,
      ]);

    await viewing.played(episode("a1", "s1", 1, 1), 100, 2700);
    later();
    await viewing.played(episode("a3", "s1", 1, 3), 100, 2700);
    await viewing.played(episode("b1", "s2", 1, 1), 100, 2700);
    later();
    await viewing.played(episode("a2", "s1", 1, 2), 100, 2700);
    await viewing.played(movie("m2"), 100, 6000);
    await viewing.played(episode("c1", "s0", 1, 1), 100, 2700);
    await viewing.played(movie("m1"), 100, 6000);

    const own = [
      ["m2", "m2"],
      ["m1", "m1"],
      ["s0", "c1"],
      ["s1", "a2"],
      ["s2", "b1"],
    ];

    expect(await history()).toEqual(own);

    // Another account plays another episode of the same series later.
    later();
    await app.connect(1);
    await viewing.played(episode("a1", "s1", 1, 1), 100, 2700);
    expect(await history()).toEqual([["s1", "a1"]]);
    await app.connect(0);
    expect(await history()).toEqual(own);
  });
});
