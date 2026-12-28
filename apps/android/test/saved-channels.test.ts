import type { Json } from "@mrstreamer/contracts/json";
import type { LiveCatalogue } from "@mrstreamer/core/provider";
import { finish } from "@mrstreamer/core/steps";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakePlaylist, type FakePlaylist } from "../../desktop/test/fake-playlist.ts";
import {
  startFakeProvider,
  type FakeChannel,
  type FakeProvider,
} from "../../desktop/test/fake-provider.ts";
import { savedChannels, type SavedChannels } from "../src/connect/saved-channels.ts";
import {
  shownRows,
  sourcesOwner,
  type ConnectedSource,
  type Sources,
} from "../src/connect/sources.ts";
import { listedSteps, type Listed } from "../src/guide/part.ts";
import { discover } from "../src/live/discovery.ts";
import { playIntent, resolve } from "../src/live/model.ts";
import type { Authority, Credentials } from "../src/platform/credentials.ts";
import type { Tv } from "../src/cast/sender.ts";
import type { PlayIntent } from "../src/player/intent.ts";
import { listedFirst } from "../src/player/listed.ts";
import type { Admission, NativePlayer, Observation, Release } from "../src/player/native.ts";
import { playerOwner } from "../src/player/player.ts";
import { sourceStreams } from "../src/player/resolve.ts";
import { module, phone } from "./phone-files.ts";

// A channel list kept between launches, through the app's own sources and its real files module:
// the fake panel and playlist host of the desktop's tests, a phone whose files are in memory, and
// launches that can meet a provider that is slow, away, or lists something else by now.

vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));

vi.mock("expo-file-system", async () => (await import("./phone-files.ts")).module);

const USER = "viewer-7f3k";
const PASSWORD = "sp%cial pass+word";
let panel: FakeProvider;
let playlist: FakePlaylist;

beforeAll(async () => {
  [panel, playlist] = await Promise.all([
    startFakeProvider({
      username: USER,
      password: PASSWORD,
      channels: 460,
      adultChannels: true,
      // One ordinary channel marked for adults, in a category that isn't.
      channelOf: (channel) => (channel.num === 5 ? { ...channel, adult: true } : channel),
    }),
    startFakePlaylist(),
  ]);
});

afterAll(() => Promise.all([panel.close(), playlist.close()]));

/** What each launch of the phone keeps, and what its network does. */
let sealed: Map<string, Authority>;
let marks: Map<string, string>;
let registry: Map<string, string>;

/** Asked for each request: answers in the provider's place, or lets it through with null. */
let network: (address: string) => Promise<Response | null> | null;
let warnings: string[];

const { files } = phone;
const saved = () => [...files.keys()].map((path) => path.replace("/cache/channels/", ""));

beforeEach(() => {
  sealed = new Map();
  marks = new Map();
  registry = new Map();
  network = () => null;
  warnings = [];
  files.clear();
  phone.refuse = () => {};

  vi.spyOn(console, "warn").mockImplementation((...said) => void warnings.push(said.join(" ")));
});

/** The apps the test launched: whether each still runs, and its changes of the files under way. */
const launched: { over: boolean; readonly changing: Set<Promise<void>> }[] = [];

afterEach(async () => {
  // Its apps end with it: a save still to come, or under way, would land in the next test's files.
  for (const app of launched) app.over = true;
  await Promise.all(launched.splice(0).flatMap(({ changing }) => [...changing]));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const platformFetch: typeof fetch = async (input, init) =>
  (await network(String(input))) ?? fetch(input, init);

/** Each login saved gets another mark, as each sealing on the phone begins with other bytes. */
let sealings = 0;

const credentials: Credentials = {
  read: async (id) => sealed.get(id) ?? null,
  mark: async (id) => marks.get(id) ?? null,
  write: async (id, authority) => {
    const mark = `mark${++sealings}`;
    sealed.set(id, authority);
    marks.set(id, mark);

    return mark;
  },
  remove: async (id) => {
    sealed.delete(id);
    marks.delete(id);
  },
  retain: async () => {},
};

/** Starts the app with what the phone keeps, noting every state it shows. */
function launch() {
  const lists = savedChannels();
  /** What was asked of the saved lists, and what of it is done. */
  const asked: (keyof SavedChannels)[] = [];
  const done: (keyof SavedChannels)[] = [];

  const noting =
    <A extends unknown[], B>(what: keyof SavedChannels, run: (...given: A) => Promise<B>) =>
    async (...given: A) => {
      asked.push(what);
      const answer = await run(...given);
      done.push(what);

      return answer;
    };

  const life = { over: false, changing: new Set<Promise<void>>() };
  launched.push(life);

  /** Changes the files while the app runs. */
  const changing = async (change: () => Promise<void>) => {
    if (life.over) return;
    const under = change();
    life.changing.add(under);
    await under;
    life.changing.delete(under);
  };

  const owner = sourcesOwner({
    credentials,
    readJson: (name, decode) => {
      const text = registry.get(name);

      if (text === undefined) return { kind: "missing" };
      const parsed: Json = JSON.parse(text);

      return decode(parsed);
    },
    writeJson: (name, value) => void registry.set(name, JSON.stringify(value)),
    saved: {
      read: noting("read", lists.read),
      list: noting("list", lists.list),
      same: noting("same", lists.same),
      save: noting("save", (mark, authority, list, wanted) =>
        changing(() => lists.save(mark, authority, list, () => !life.over && wanted())),
      ),
      drop: noting("drop", (which) => changing(() => lists.drop(which))),
    },
    fetch: platformFetch,
    userAgent: "MrStreamer-Android/test",
  });

  const states: Sources[] = [owner.state.get()];
  owner.state.subscribe(() => states.push(owner.state.get()));

  /** The system killed it: what it was writing never ends, so nothing waits for it. */
  const killed = () => life.changing.clear();

  return { ...owner, states, asked, done, killed };
}

type App = ReturnType<typeof launch>;

const listed = ({ state }: Pick<App, "state">): readonly ConnectedSource[] => {
  const now = state.get();

  return now.kind === "ready" ? now.sources : [];
};

const rows = (app: App, at = 0) => {
  const source = listed(app)[at];

  return source && shownRows(source.channels);
};

const kinds = (app: App) => listed(app).map((source) => source.channels.kind);

/**
 * What `look` sees, looked at again every few milliseconds until it is as expected. Only the test's
 * own time ends the wait: loopback requests and lists worked out in idle slices, which it waits
 * for, are as slow as the machine is busy.
 */
const soon = <A>(look: () => A) => expect.poll(look, { interval: 5, timeout: 60_000 });

const settled = (app: App, ...expected: string[]) => soon(() => kinds(app)).toEqual(expected);

const account = () => ({ server: panel.url, username: USER, password: PASSWORD });
const link = () => ({ server: playlist.link, username: "", password: "" });

/** Resolves once `count` saves were asked for and are over, well or not. */
const saves = (app: App, count = 1) =>
  soon(() => app.done.filter((what) => what === "save").length).toBe(count);

/** Resolves once what the phone saved was read, whether there was any. */
const looked = (app: App, count = 1) =>
  soon(() => app.done.filter((what) => what === "read").length).toBe(count);

/** A phone that connected `logins` before, whose lists are saved; none of it runs any more. */
async function used(logins = [account()]) {
  const app = launch();
  await app.restore();

  for (const login of logins) expect(await app.connect(login)).toMatchObject({ kind: "connected" });

  await settled(app, ...logins.map(() => "ready"));
  await saves(app, logins.length);
  expect(files.size).toBe(logins.length);

  return app;
}

/** Holds the panel's answers, its login check included, until `release`. */
function hold(matches: (address: string) => boolean = () => true) {
  let release = () => {};

  const until = new Promise<null>((resolve) => {
    release = () => resolve(null);
  });

  network = (address) => (matches(address) ? until : null);

  return () => release();
}

const offline = () => {
  network = () => Promise.reject(new TypeError("Network request failed"));
};

/** The panel's list as `count` channels named `name`, long enough for several pieces. */
const renamed = (name: string, count = 2500) => {
  network = (address) =>
    address.includes("get_live_streams")
      ? Promise.resolve(
          Response.json(
            Array.from({ length: count }, (_, at) => ({
              stream_id: at + 1,
              name: `${name} ${at}`,
            })),
          ),
        )
      : null;
};

describe("a launch", () => {
  it("shows the saved channels while the provider is asked, then the provider's", async () => {
    const before = await used();
    const release = hold();
    const app = launch();
    await app.restore();
    await soon(() => rows(app)?.length).toBeGreaterThan(0);

    expect(kinds(app)).toEqual(["loading"]);
    expect(rows(app)).toEqual(rows(before));

    const [source] = listed(app);
    const [first] = rows(app)!;
    const entry = { sourceId: source!.id, channelId: first!.key.slice(source!.id.length + 1) };
    expect(discover(app.state.get()).rows).toEqual(rows(app));
    expect(discover(app.state.get()).loading).toEqual([source!.label]);
    expect(playIntent(entry, app.state.get())).toMatchObject({ kind: "live", ...entry });
    const shown = rows(app);
    const part = await app.part(listed(app)[0]!.channels);
    release();
    await settled(app, "ready");

    // The same list: nothing is worked out again or written, which would follow the guide's part.
    expect(rows(app)).toBe(shown);
    expect(await app.part(listed(app)[0]!.channels)).toBe(part);
    expect(app.asked).not.toContain("save");
  });

  it.each([
    ["renamed", (channel: FakeChannel) => ({ ...channel, name: `${channel.name} Extra` })],
    ["given another guide id", (channel: FakeChannel) => ({ ...channel, guideId: "other.uk" })],
    ["now for adults", (channel: FakeChannel) => ({ ...channel, adult: true })],
    ["moved", (channel: FakeChannel) => ({ ...channel, categoryId: "2" })],
    ["numbered anew", (channel: FakeChannel) => ({ ...channel, num: 9000 })],
  ])("shows and saves a list in which one channel is %s", async (_what, change) => {
    const before = await used();
    const [was] = files.values();

    // One the rows show.
    const shown = panel.catalogue.channels.find((each) =>
      rows(before)!.some((row) => row.key.endsWith(`:${each.streamId}`)),
    );

    panel.serveChannels((all) => all.map((each) => (each === shown ? change(each) : each)));
    const app = launch();
    await app.restore();
    await settled(app, "ready");
    await saves(app);
    const [now, ...older] = files.values();
    expect([now === was, older]).toEqual([false, []]);

    // As a phone with no saved list has it.
    files.clear();
    const fresh = launch();
    await fresh.restore();
    await settled(fresh, "ready");
    expect(rows(app)).toEqual(rows(fresh));
    expect(await app.part(listed(app)[0]!.channels)).toEqual(
      await fresh.part(listed(fresh)[0]!.channels),
    );
    await saves(fresh);
    expect([...files.values()]).toEqual([now]);
    panel.serveChannels((all) => all);
  });

  it("shows a list again that is still the saved one after another couldn't be saved", async () => {
    const before = await used();

    phone.refuse = () => {
      throw new Error("ENOSPC");
    };

    panel.serveChannels((all) => all.slice(0, 40));
    const app = launch();
    await app.restore();
    await settled(app, "ready");
    await soon(() => warnings.length).toBe(1);
    expect(rows(app)!.length).toBeLessThan(rows(before)!.length);
    panel.serveChannels((all) => all);
    app.retry(listed(app)[0]!.id);
    await saves(app, 2);
    expect(rows(app)).toEqual(rows(before));
  });

  it("gives the guide the same channels from the saved list as from the provider's", async () => {
    const before = await used();
    const fresh = await before.part(listed(before)[0]!.channels);
    hold();
    const app = launch();
    await app.restore();
    await soon(() => rows(app)?.length).toBeGreaterThan(0);
    const part = await app.part(listed(app)[0]!.channels);

    expect(fresh?.guideIds.size).toBeGreaterThan(0);
    expect(part).toEqual(fresh);
  });

  it("shows the saved channels with the failure of a provider that is away", async () => {
    const before = await used();
    offline();
    const app = launch();
    await app.restore();
    await soon(() => [kinds(app)[0], (rows(app)?.length ?? 0) > 0]).toEqual(["failed", true]);

    const [source] = listed(app);
    expect(rows(app)).toEqual(rows(before));
    expect(source!.channels).toMatchObject({ error: { kind: "unreachable" } });
    expect(discover(app.state.get()).failed).toEqual([source!.label]);
    expect((await app.part(source!.channels))?.byId.size).toBeGreaterThan(0);

    // Try again keeps them too, whatever comes of it.
    const shown = rows(app);
    app.retry(source!.id);
    expect(rows(app)).toBe(shown);
    await settled(app, "failed");
    expect(rows(app)).toBe(shown);
    network = () => null;
    app.retry(source!.id);
    await settled(app, "ready");
  });

  it("drops the saved list once the provider's came first", async () => {
    await used();
    panel.serveChannels((all) => all.slice(0, 12));
    const [text] = files.values();
    let read = () => {};

    // The phone's storage answers last.
    vi.spyOn(module.File.prototype, "text").mockImplementation(
      () =>
        new Promise((resolve) => {
          read = () => resolve(text!);
        }),
    );

    const app = launch();
    await app.restore();
    await settled(app, "ready");
    const shown = rows(app);
    expect(shown!.length).toBeLessThan(12);
    read();
    await looked(app);
    expect(rows(app)).toBe(shown);
    panel.serveChannels((all) => all);
  });

  it("follows the provider: a channel that is gone goes, and only then counts as missing", async () => {
    const before = await used();
    const id = listed(before)[0]!.id;
    const gone = rows(before)![0]!.key.slice(id.length + 1);
    const added = rows(before)![1]!.key.slice(id.length + 1);
    // Its list was saved before the provider added a channel, which is a favourite by now.
    const path = [...files.keys()][0]!;

    files.set(path, files.get(path)!.replace(`["${added}",`, `["other",`));
    panel.serveChannels((all) => all.filter((channel) => String(channel.streamId) !== gone));
    const release = hold((address) => address.includes("get_live_streams"));
    const app = launch();
    await app.restore();
    await soon(() => rows(app)?.length).toBeGreaterThan(0);
    const of = (channelId: string) => resolve({ sourceId: id, channelId }, app.state.get()).kind;

    expect([of(gone), of(added)]).toEqual(["listed", "loading"]);
    release();
    await settled(app, "ready");
    expect([of(gone), of(added)]).toEqual(["missing", "listed"]);
    panel.serveChannels((all) => all);
  });

  it("never shows a channel for adults from a saved list", async () => {
    await used();
    hold();
    const app = launch();
    await app.restore();
    await soon(() => rows(app)?.length).toBeGreaterThan(0);
    const titles = app.states.flatMap((state) => discover(state).rows.map((row) => row.title));
    const marked = panel.catalogue.channels.find((channel) => channel.adult)!;

    for (const title of ["After Hours", "Late Show", "Night Club"])
      expect(titles.filter((each) => each.includes(title))).toEqual([]);
    expect(rows(app)!.some((row) => row.key.endsWith(`:${marked.streamId}`))).toBe(false);
  });

  it("plays a playlist's channel from its saved list by reading the playlist", async () => {
    await used([link()]);
    let asked = 0;

    // The list itself is still on its way when the row is tapped.
    network = (address) => {
      if (address !== playlist.link) return null;

      return ++asked === 1 ? new Promise(() => {}) : null;
    };

    const app = launch();
    await app.restore();
    await soon(() => rows(app)?.length).toBeGreaterThan(0);
    const [source] = listed(app);

    const intent = playIntent({ sourceId: source!.id, channelId: "plain.test" }, app.state.get())!;

    const streams = listedFirst(
      sourceStreams({ credentials, fetch: platformFetch, userAgent: "test", now: Date.now }),
      { credentials, playlist: app.playlist, adult: app.adult, userAgent: "test", now: Date.now },
    );

    const { signal } = new AbortController();
    expect(streams.listed(intent, signal)).toBeNull();
    expect(await streams.resolve(intent, signal)).toMatchObject({
      url: `${playlist.origin}/plain/index.m3u8`,
      mode: "live",
    });
    expect(kinds(app)).toEqual(["loading"]);
  });

  it("plays no channel of a saved list that its playlist lists for adults by now", async () => {
    const address = "https://lists.example/tv.m3u";

    const listing = (group: string) =>
      new Response(
        `#EXTM3U\n#EXTINF:-1 tvg-id="one" group-title="${group}",Sample\nhttps://media.example/1.ts\n`,
      );

    network = () => Promise.resolve(listing("News"));
    const before = await used([{ server: address, username: "", password: "" }]);
    const { sourceId } = rows(before)![0]!;
    let reads = 0;
    let release = () => {};

    // The list itself is still on its way when the row is tapped.
    network = () =>
      ++reads === 1
        ? new Promise((resolve) => {
            release = () => resolve(listing("XXX"));
          })
        : Promise.resolve(listing("XXX"));

    const app = launch();
    await app.restore();
    await soon(() => rows(app)?.length).toBe(1);
    const intent = playIntent({ sourceId, channelId: "one" }, app.state.get())!;

    const streams = listedFirst(
      sourceStreams({ credentials, fetch: platformFetch, userAgent: "test", now: Date.now }),
      { credentials, playlist: app.playlist, adult: app.adult, userAgent: "test", now: Date.now },
    );

    await expect(streams.resolve(intent, new AbortController().signal)).rejects.toMatchObject({
      error: { kind: "channel-not-found" },
    });
    release();
    await settled(app, "ready");
    expect(rows(app)).toEqual([]);
  });

  describe("a channel its provider lists for adults by now", () => {
    /** The app's player over `app`'s sources, and every address the phone's player was given. */
    function player(app: App) {
      const given: Admission[] = [];
      const observers = new Set<(event: Observation) => void>();
      const releases = new Set<(event: Release) => void>();
      const answered = async () => true;

      const observe = (change: Partial<Observation>) => {
        for (const observer of observers)
          observer({
            attempt: given.at(-1)!.attempt,
            phase: "preparing",
            positionMs: 0,
            durationMs: null,
            bufferedMs: 0,
            live: true,
            seekable: false,
            speed: 1,
            failure: null,
            ...change,
          });
      };

      const native: NativePlayer = {
        admit: async (admission) => {
          given.push(admission);
          observe({});
        },
        pause: answered,
        resume: answered,
        seek: answered,
        setSpeed: answered,
        setQuality: answered,
        setAudio: answered,
        setText: answered,
        stop: async (attempt) => {
          const { sourceId = "" } = given.at(-1)!;
          observe({ attempt, phase: "stopped" });

          for (const listener of releases)
            listener({
              attempt,
              hold: { kind: "source", sourceId },
              outcome: "connections-closed",
            });

          return true;
        },
        addListener: (event: string, listener: (event: never) => void) => {
          if (event === "onState") observers.add(listener as (event: Observation) => void);

          if (event === "onReleased") releases.add(listener as (event: Release) => void);

          return { remove() {} };
        },
      };

      const streams = listedFirst(
        sourceStreams({ credentials, fetch: platformFetch, userAgent: "test", now: Date.now }),
        { credentials, playlist: app.playlist, adult: app.adult, userAgent: "test", now: Date.now },
      );

      const owner = playerOwner(native, streams.resolve, undefined, streams.listed);

      return { owner, given, observe };
    }

    const lounge: Tv = { id: "lounge", name: "Lounge TV", model: "Streaming stick" };
    const refused = { phase: "failed", failure: { error: { kind: "channel-not-found" } } };
    const address = "https://lists.example/tv.m3u";

    const listing = (group: string) =>
      new Response(
        `#EXTM3U\n#EXTINF:-1 tvg-id="one" group-title="${group}",Sample\nhttps://media.example/1.ts\n`,
      );

    const turned = {
      account: {
        login: account,
        before: () => (network = () => null),
        after: () =>
          panel.serveChannels((all) =>
            all.map((each) => (each.streamId === 1000 ? { ...each, adult: true } : each)),
          ),
        channelId: "1000",
      },
      playlist: {
        login: () => ({ server: address, username: "", password: "" }),
        before: () => (network = () => Promise.resolve(listing("News"))),
        after: () => (network = () => Promise.resolve(listing("XXX"))),
        channelId: "one",
      },
    };

    it.each(["account", "playlist"] as const)(
      "plays in no way from an %s: tapped, retried, on Home, recorded or on a TV",
      async (kind) => {
        const { login, before, after, channelId } = turned[kind];
        before();
        const app = await used([login()]);
        const { id: sourceId } = listed(app)[0]!;
        const intent = playIntent({ sourceId, channelId }, app.state.get())!;
        const { owner, given, observe } = player(app);
        owner.play(intent);
        await soon(() => given).toHaveLength(1);

        after();
        app.retry(sourceId);
        await soon(() => playIntent({ sourceId, channelId }, app.state.get())).toBeNull();

        // What plays goes on, but not on a TV.
        const refuse = vi.spyOn(owner.media, "refuseOutput");
        expect(await owner.cast.select(lounge)).toBe(false);
        expect(refuse).toHaveBeenCalledOnce();
        expect(owner.cast.state.get()).toEqual({ kind: "local" });

        // Its address fails: a playlist's channel is looked up again by itself, then by Retry.
        const failure = { kind: "network", code: "ERROR_CODE_IO", status: null } as const;
        observe({ phase: "failed", failure });
        await soon(() => owner.state.get()).toMatchObject({ phase: "failed" });

        if (kind === "playlist") await soon(() => owner.state.get()).toMatchObject(refused);
        owner.retry();
        await soon(() => owner.state.get()).toMatchObject(refused);
        owner.play(intent);
        await soon(() => owner.state.get()).toMatchObject(refused);
        const now = Date.now();
        const window = { start: now - 7_200_000, end: now - 3_600_000 };
        owner.play({ ...intent, kind: "catch-up", window, days: 3 } as PlayIntent);
        await soon(() => owner.state.get()).toMatchObject(refused);
        await owner.stop();
        owner.preview(intent);
        await soon(() => owner.previewState.get()).toMatchObject({ phase: "failed" });
        expect(given).toHaveLength(1);

        // Nor by the address its loaded list has, where none failed before.
        const next = player(app);
        next.owner.play(intent);
        await soon(() => next.owner.state.get()).toMatchObject(refused);
        expect(next.given).toEqual([]);
        panel.serveChannels((all) => all);
      },
    );

    it.each([
      ["on its way", "loading", hold],
      ["not coming", "failed", offline],
    ] as const)(
      "isn't played from its saved list with the provider's %s, by a link or a favourite",
      async (_what, kind, stop) => {
        const before = await used();
        const [plain] = rows(before)!;
        const marked = panel.catalogue.channels.find((channel) => channel.adult)!;
        stop();
        const app = launch();
        await app.restore();
        await soon(() => rows(app)?.length).toBeGreaterThan(0);
        await settled(app, kind);
        const { sourceId } = plain!;
        const channelId = plain!.key.slice(sourceId.length + 1);
        const intent = playIntent({ sourceId, channelId }, app.state.get())!;
        const { owner, given } = player(app);
        owner.play({ ...intent, channelId: String(marked.streamId) } as PlayIntent);
        await soon(() => owner.state.get()).toMatchObject(refused);
        expect(given).toEqual([]);

        // Any other channel of it plays.
        owner.play(intent);
        await soon(() => given).toHaveLength(1);
      },
    );

    it("isn't played when its list comes while its address is worked out", async () => {
      const app = await used();
      const { id: sourceId } = listed(app)[0]!;
      const intent = playIntent({ sourceId, channelId: "1000" }, app.state.get())!;
      let read = () => {};

      const reading = vi.spyOn(credentials, "read").mockImplementation(
        (id) =>
          new Promise((resolve) => {
            read = () => resolve(sealed.get(id) ?? null);
          }),
      );

      const { owner, given } = player(app);
      owner.play(intent);
      await soon(() => reading.mock.calls.length).toBe(1);
      turned.account.after();
      app.retry(sourceId);
      await soon(() => app.adult(sourceId, "1000")).toBe(true);
      read();
      await soon(() => owner.state.get()).toMatchObject(refused);
      expect(given).toEqual([]);
      panel.serveChannels((all) => all);
    });
  });

  it("keeps two subscriptions apart, one of them away", async () => {
    const before = await used([account(), link()]);
    network = (address) =>
      address.startsWith(panel.url)
        ? Promise.reject(new TypeError("Network request failed"))
        : null;
    const app = launch();
    await app.restore();
    await soon(() => [kinds(app), rows(app)?.length]).toEqual([
      ["failed", "ready"],
      rows(before)!.length,
    ]);
    expect(rows(app, 0)).toEqual(rows(before, 0));
    expect(rows(app, 1)).toEqual(rows(before, 1));
  });
});

describe("the saved file", () => {
  /** Every text saved so far, a killed save's included. */
  const texts: string[] = [];

  const noted = () => {
    texts.length = 0;
    phone.refuse = (change, _path, text) => void (change === "write" && texts.push(text!));
  };

  it("holds no login, address or logo of an account", async () => {
    noted();

    // As a panel that puts the login in its logos' addresses.
    network = (address) =>
      address.includes("get_live_streams")
        ? fetch(address).then(async (answer) => {
            const list: { stream_icon: string }[] = await answer.json();

            return Response.json(
              list.map((each) => ({
                ...each,
                stream_icon: `${panel.url}/logo/${USER}/${encodeURIComponent(PASSWORD)}/1.png`,
                direct_source: `${panel.url}/live/${USER}/${encodeURIComponent(PASSWORD)}/1.ts`,
              })),
            );
          })
        : null;
    await used();
    const text = texts.join("");
    const { host, hostname } = new URL(panel.url);

    expect(text.length).toBeGreaterThan(10_000);

    for (const secret of [USER, PASSWORD, encodeURIComponent(PASSWORD), host, hostname])
      expect(text).not.toContain(secret);
    expect(text).not.toMatch(/https?:|\/\/|logo|\.png|\.ts\b/i);
    expect(saved()).toEqual([`${[...marks.values()][0]}.1`]);
  });

  it("holds no token, address or header of a playlist", async () => {
    noted();
    const token = new URL(playlist.link).search.slice(1);
    await used([link()]);
    const text = texts.join("");

    expect(token.length).toBeGreaterThan(3);
    expect(text).toContain("TEST | One sound");

    for (const secret of [...token.split("="), playlist.origin, "127.0.0.1"].filter(
      (each) => each.length > 5,
    ))
      expect(text).not.toContain(secret);
    expect(text).not.toMatch(/https?:|\/\/|m3u8/i);
  });

  it.each([
    ["the password", { name: `Hello ${PASSWORD}` }],
    ["the encoded password", { epg_channel_id: `x-${encodeURIComponent(PASSWORD)}.tv` }],
    ["the username", { name: `Account: ${USER}` }],
    ["the username in capitals beside a dot", { epg_channel_id: `${USER.toUpperCase()}.tv` }],
  ])("isn't written when a channel's text holds %s", async (_what, change) => {
    await used();
    const kept = new Map(files);
    noted();
    network = (address) =>
      address.includes("get_live_streams")
        ? fetch(address).then(async (answer) => {
            const list: object[] = await answer.json();

            return Response.json(
              list.map((each, at) => (at === 400 ? { ...each, ...change } : each)),
            );
          })
        : null;
    const app = launch();
    await app.restore();
    await saves(app);
    expect(warnings).toHaveLength(1);

    // The viewer sees the list all the same, and the one saved before stays.
    expect(kinds(app)).toEqual(["ready"]);
    expect(new Map(files)).toEqual(kept);
    expect(texts.join("")).not.toContain(PASSWORD);
    expect(texts.join("")).not.toContain(encodeURIComponent(PASSWORD));
    expect(texts.join("").toLowerCase()).not.toContain(USER);
    expect(warnings[0]).toContain("wasn't saved");
    expect(warnings[0]).not.toContain(PASSWORD);
    expect(warnings[0]).not.toContain(USER);
  });

  it("goes with its subscription, and leaves the other's", async () => {
    const app = await used([account(), link()]);
    const [gone, stays] = listed(app).map(({ id }) => marks.get(id));
    expect(new Set(saved())).toEqual(new Set([`${gone}.1`, `${stays}.1`]));
    await app.remove(listed(app)[0]!.id);
    await soon(saved).toEqual([`${stays}.1`]);
  });

  it.each([
    ["first", 1],
    ["last", 2],
  ])(
    "isn't written once its subscription is removed during a save's %s piece",
    async (_which, piece) => {
      const app = await used();
      const [source] = listed(app);
      const write = module.File.prototype.write;
      let pieces = 0;

      // The piece is on the disk only after the subscription is gone.
      vi.spyOn(module.File.prototype, "write").mockImplementation(async function (
        this: InstanceType<typeof module.File>,
        ...args
      ) {
        if (++pieces === piece) await app.remove(source!.id);
        await write.apply(this, args);
      });
      const deleted: string[] = [];

      phone.refuse = (change, path) => {
        if (change === "delete") deleted.push(path.slice(-2));
      };

      app.retry(source!.id);
      await saves(app, 2);
      await soon(saved).toEqual([]);
      expect(warnings).toEqual([]);
      // Its own file first: it never took the place of the one before, which went with the login.
      expect(deleted).toEqual([".2", ".1"]);
      expect(pieces).toBe(piece);
    },
  );

  /** The phone's network once a new login is right but no list comes. */
  const loginsOnly = () => {
    let checked = false;

    network = (address) => {
      if (address.includes("get_live") || (checked && address === playlist.link))
        return Promise.reject(new TypeError("Network request failed"));
      checked ||= address === playlist.link;

      return null;
    };
  };

  /** A launch without network, once it has looked for a saved list: every row it ever showed. */
  async function launchedOffline() {
    offline();
    const app = launch();
    await app.restore();
    await looked(app);
    await settled(app, "failed");

    // Each row once, whether the failure came before them or after.
    return [...new Set(app.states.flatMap((state) => discover(state).rows))];
  }

  it.each([
    ["another account", link],
    ["the same account, with the password it had", account],
  ])("goes when its login is replaced by %s", async (_what, login) => {
    const app = await used();
    const [source] = listed(app);
    loginsOnly();
    expect(await app.connect(login(), undefined, source!.id)).toMatchObject({ kind: "connected" });
    await settled(app, "failed");
    await soon(saved).toEqual([]);

    expect(await launchedOffline()).toEqual([]);
  });

  it.each([
    ["another account", link],
    ["the same account", account],
  ])(
    "never shows under %s saved in its place, killed before it is deleted",
    async (_what, login) => {
      const app = await used();
      const [source] = listed(app);
      const before = marks.get(source!.id);
      const { write } = credentials;
      let sealedAnew = () => {};
      const killed = new Promise<void>((resolve) => (sealedAnew = resolve));

      // Nothing happens any more once the new login is sealed.
      vi.spyOn(credentials, "write").mockImplementation(async (id, authority) => {
        await write(id, authority);
        sealedAnew();

        return new Promise(() => {});
      });
      loginsOnly();
      void app.connect(login(), undefined, source!.id);
      await killed;
      expect(saved()).toEqual([`${before}.1`]);

      expect(await launchedOffline()).toEqual([]);
      await soon(saved).toEqual([]);
    },
  );

  it.each([
    ["another account", link],
    ["the same account", account],
  ])(
    "never shows under %s saved in its place, though it can't be deleted",
    async (_what, login) => {
      const app = await used();
      const [source] = listed(app);
      phone.refuse = (change) => {
        if (change === "delete") throw new Error("EACCES");
      };

      loginsOnly();
      expect(await app.connect(login(), undefined, source!.id)).toMatchObject({
        kind: "connected",
      });
      await settled(app, "failed");
      expect(await launchedOffline()).toEqual([]);
      expect(files.size).toBe(1);

      // The next launch that can deletes it.
      phone.refuse = () => {};

      expect(await launchedOffline()).toEqual([]);
      await soon(saved).toEqual([]);
    },
  );

  it("is only missing once after its login was put back, and shows again after that", async () => {
    const app = await used();
    const [source] = listed(app);
    const was = marks.get(source!.id);
    const registered = registry.get("sources.json")!;

    const set = vi.spyOn(registry, "set").mockImplementation(() => {
      throw new Error("ENOSPC");
    });

    // The new login can't be listed, so the one before is sealed again.
    expect(await app.connect(link(), undefined, source!.id)).toMatchObject({ kind: "failed" });
    set.mockRestore();
    expect(registry.get("sources.json")).toBe(registered);
    expect(sealed.get(source!.id)).toMatchObject({ username: USER, password: PASSWORD });
    expect(marks.get(source!.id)).not.toBe(was);

    network = () => null;
    const next = launch();
    await next.restore();
    await looked(next);
    await settled(next, "ready");
    await saves(next);
    expect(next.asked).not.toContain("same");
    expect(saved()).toEqual([`${marks.get(source!.id)}.1`]);
    expect(await launchedOffline()).toEqual(rows(next));
  });

  it.each(["read", "mark"] as const)(
    "doesn't show, and stays for the next launch, when the Keystore refuses the login's %s once",
    async (refused) => {
      const before = await used();
      const kept = new Map(files);

      const refusal = vi
        .spyOn(credentials, refused)
        .mockRejectedValue(new Error("KeyStoreException"));

      const app = launch();
      await app.restore();

      if (refused === "read") {
        expect(listed(app)[0]!.channels).toMatchObject({ error: { kind: "needs-secret" } });
        expect(rows(app)).toBeUndefined();
      } else {
        await settled(app, "ready");
        expect(rows(app)).toEqual(rows(before));
      }

      expect(app.asked.filter((what) => what !== "drop")).toEqual([]);
      refusal.mockRestore();

      expect(await launchedOffline()).toContainEqual(rows(before)![0]);
      expect(new Map(files)).toEqual(kept);
    },
  );

  const damages: readonly (readonly [string, (text: string) => string])[] = [
    ["empty", () => ""],
    ["not JSON", () => "\u0000\u0001 nothing"],
    ["cut short in a line", (text) => text.slice(0, text.length / 2)],
    ["cut short after a line", (text) => `${text.split("\n").slice(0, 3).join("\n")}\n`],
    ["without its first line", (text) => text.slice(text.indexOf("\n") + 1)],
    ["of an older version", (text) => text.replace('"version":1', '"version":0')],
    ["of a newer version", (text) => text.replace('"version":1', '"version":2')],
    ["of another shape", (text) => text.replace(/,(\d+),\[/, ',"$1",[')],
    ["with a channel without an id", (text) => text.replace(/\[\["\d+"/, '[[""')],
    ["with one id twice", (text) => text.replace(/\[\["(\d+)"(.*?)\],\["\d+"/, '[["$1"$2],["$1"')],
    ["without channels", () => '{"version":1,"channels":0,"categories":[]}\n'],
    ["with a line too many", (text) => `${text}${text.split("\n").at(-2)}\n`],
  ];

  it.each(damages)("that is %s means a normal load", async (_what, damage) => {
    const before = await used();
    const path = [...files.keys()][0]!;
    const whole = files.get(path)!;
    files.set(path, damage(whole));
    expect(files.get(path)).not.toBe(whole);
    const release = hold();
    const app = launch();
    await app.restore();
    await looked(app);
    expect([kinds(app), rows(app)]).toEqual([["loading"], undefined]);
    release();
    await settled(app, "ready");
    expect(rows(app)).toEqual(rows(before));
    // No launch shows an empty list in between, and the next has a whole one.
    expect(app.states.filter((state) => state.kind === "ready" && shownNothing(state))).toEqual([]);
    await saves(app);
    expect([...files.values()]).toEqual([whole]);
  });

  const shownNothing = (state: Sources) =>
    state.kind === "ready" &&
    state.sources.some((source) => shownRows(source.channels)?.length === 0);

  it("stays as it was when the disk is full, which the log says", async () => {
    await used();
    const kept = new Map(files);
    panel.serveChannels((all) => all.slice(1));
    let room = 40_000;
    phone.refuse = (change, _path, text = "") => {
      if (change === "write" && (room -= text.length) < 0) throw new Error("ENOSPC");
    };

    const app = launch();
    await app.restore();
    await settled(app, "ready");
    await saves(app);
    expect(warnings).toHaveLength(1);
    expect(room).toBeLessThan(0);
    expect(warnings[0]).toContain("storage refused it");
    expect(new Map(files)).toEqual(kept);
    panel.serveChannels((all) => all);
  });

  it("survives an app killed halfway a save, whose rest goes at the next launch", async () => {
    const before = await used();
    const kept = new Map(files);
    const write = module.File.prototype.write;
    let pieces = 0;
    let killed = () => {};
    const stopped = new Promise<void>((resolve) => (killed = resolve));

    // Nothing after the second piece happens any more.
    vi.spyOn(module.File.prototype, "write").mockImplementation(function (
      this: InstanceType<typeof module.File>,
      ...args
    ) {
      if (++pieces <= 2) return write.apply(this, args);
      killed();

      return new Promise(() => {});
    });
    renamed("New");
    const app = launch();
    await app.restore();
    await stopped;
    app.killed();
    expect(files.size).toBe(2);
    vi.mocked(module.File.prototype.write).mockRestore();

    expect(await launchedOffline()).toContainEqual(rows(before)![0]);
    expect(new Map(files)).toEqual(kept);
  });

  it("clears up what a killed save left at the next good one, when no launch could", async () => {
    await used();
    const [mark] = marks.values();
    files.set(`/cache/channels/${mark}.2`, "cut short");
    phone.refuse = (change) => {
      if (change === "delete") throw new Error("EACCES");
    };

    const app = launch();
    await app.restore();
    await looked(app);
    await settled(app, "ready");
    // Whether or not the saved one shows, the newest file isn't what the provider lists.
    await saves(app);
    expect(saved()).toEqual([1, 2, 3].map((number) => `${mark}.${number}`));

    phone.refuse = () => {};

    renamed("New");
    const next = launch();
    await next.restore();
    await saves(next);
    expect(saved()).toEqual([`${mark}.4`]);
  });

  it("is the newest whole one when killed before the older went, however the clock was set", async () => {
    await used();
    const [mark] = marks.values();
    const [first] = files.values();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });

    try {
      for (const [at, name] of ["Second", "Third"].entries()) {
        // Each day is before the last one.
        vi.setSystemTime(Date.now() - 24 * 60 * 60 * 1000);
        renamed(name);
        const app = launch();
        await app.restore();
        await saves(app);
        expect(saved()).toEqual([`${mark}.${at + 2}`]);
      }

      // As one killed between its last write and the first deletion left them.
      files.set(`/cache/channels/${mark}.1`, first!);
      const shown = await launchedOffline();
      expect(new Set(shown.map((row) => row.title.split(" ")[0]))).toEqual(new Set(["Third"]));
    } finally {
      vi.useRealTimers();
    }
  });

  it("isn't written of a list in which two channels have one id, which the log says", async () => {
    network = (address) =>
      address.includes("get_live_streams")
        ? Promise.resolve(
            Response.json([1, 2, 1].map((id) => ({ stream_id: id, name: `Channel ${id}` }))),
          )
        : null;
    const app = launch();
    await app.restore();
    await app.connect(account());
    await saves(app);
    expect(warnings).toEqual([expect.stringContaining("one id")]);
    expect(files.size).toBe(0);
  });

  it("is neither shown nor lost when it can't be read, and an older one shows instead", async () => {
    const before = await used();
    const [mark] = marks.values();
    const [text] = files.values();
    files.set(`/cache/channels/${mark}.2`, text!.replaceAll("UK", "NL"));
    const kept = new Map(files);
    const read = module.File.prototype.text;

    vi.spyOn(module.File.prototype, "text").mockImplementation(function (
      this: InstanceType<typeof module.File>,
    ) {
      return this.name.endsWith(".2") ? Promise.reject(new Error("EIO")) : read.call(this);
    });

    expect(await launchedOffline()).toContainEqual(rows(before)![0]);
    expect(warnings).toEqual([expect.stringContaining("couldn't be read now")]);
    expect(new Map(files)).toEqual(kept);
  });

  it("gives way to the provider's when an older one showed, though the last one is the same", async () => {
    const before = await used();
    const { id } = listed(before)[0]!;
    const [mark] = marks.values();
    const [older] = files.values();
    const gone = rows(before)![0]!.key;
    // Its provider lists one of them for adults since, which the last file knows.
    panel.serveChannels((all) =>
      all.map((each) => (`${id}:${each.streamId}` === gone ? { ...each, adult: true } : each)),
    );
    before.retry(id);
    await saves(before, 2);
    const shown = rows(before)!;
    expect(shown.map((row) => row.key)).not.toContain(gone);
    files.set(`/cache/channels/${mark}.1`, older!);

    /** Starts the app as the last file can't be read for a moment. */
    const fallenBack = async () => {
      vi.spyOn(module.File.prototype, "text").mockRejectedValueOnce(new Error("EIO"));
      const app = launch();
      await app.restore();
      await soon(() => rows(app)).toEqual(expect.arrayContaining([...shown]));
      expect(rows(app)!.map((row) => row.key)).toContain(gone);

      return app;
    };

    // The guide has the channels of the rows, not those of the last file, which can be read by now.
    offline();
    const away = await fallenBack();
    const part = await away.part(listed(away)[0]!.channels);
    expect(part!.byId.has(gone.slice(id.length + 1))).toBe(true);

    const release = hold();
    const app = await fallenBack();
    release();
    await settled(app, "ready");
    expect(rows(app)).toEqual(shown);
    expect(app.adult(id, gone.slice(id.length + 1))).toBe(true);
    await saves(app);
    expect(saved()).toEqual([`${mark}.3`]);
    expect(await launchedOffline()).toEqual(shown);
    panel.serveChannels((all) => all);
  });

  it("stays when its folder can't be read, which the log says", async () => {
    await used();
    const kept = new Map(files);
    const list = vi.spyOn(module.Directory.prototype, "list");

    // Not deleted at a launch, shown, compared or replaced.
    list.mockImplementation(() => {
      throw new Error("EIO");
    });

    renamed("New");
    const app = launch();
    await app.restore();
    await settled(app, "ready");
    await saves(app);
    expect(rows(app)).toHaveLength(2500);
    expect(warnings).toEqual([
      expect.stringContaining("couldn't be read now"),
      expect.stringContaining("couldn't be deleted now"),
      expect.stringContaining("wasn't saved, as the phone's storage refused it"),
    ]);
    list.mockRestore();
    expect(new Map(files)).toEqual(kept);
  });

  it("stays when its folder seems empty and the disk is full", async () => {
    await used();
    const kept = new Map(files);
    const list = vi.spyOn(module.Directory.prototype, "list").mockReturnValue([]);
    let writes = 0;

    // It fills up as the new list is written.
    phone.refuse = (change) => {
      if (change === "write" && ++writes > 1) throw new Error("ENOSPC");
    };

    renamed("New");
    const app = launch();
    await app.restore();
    await settled(app, "ready");
    await saves(app);
    list.mockRestore();
    expect(warnings).toEqual([expect.stringContaining("wasn't saved")]);
    expect(new Map(files)).toEqual(kept);
  });

  it("minds no file beside it that isn't a list's", async () => {
    await used();
    const [mark] = marks.values();
    const junk = [`${mark}.foo`, `${mark}.2.bak`, mark!, "xtream-10b6fb4d6752290e", "unfinished"];
    const beside = () => junk.forEach((name) => files.set(`/cache/channels/${name}`, "junk"));
    beside();
    expect((await launchedOffline()).length).toBeGreaterThan(0);
    expect(saved()).toEqual([`${mark}.1`]);

    // One that comes later doesn't lead a save astray.
    const app = launch();
    network = () => null;
    await app.restore();
    await settled(app, "ready");
    beside();
    renamed("New");
    app.retry(listed(app)[0]!.id);
    await saves(app);
    expect(saved()).toContain(`${mark}.2`);
    expect(saved()).not.toContain(`${mark}.1`);
  });

  it("isn't replaced by an empty answer", async () => {
    await used();
    const kept = new Map(files);
    let writes = 0;
    phone.refuse = () => void writes++;
    panel.serveChannels(() => []);
    const app = launch();
    await app.restore();
    await settled(app, "ready");
    expect(rows(app)).toEqual([]);
    // The next list is saved after this one would have been.
    panel.serveChannels((all) => all.slice(1));
    app.retry(listed(app)[0]!.id);
    await saves(app, 2);
    expect(new Map(files)).not.toEqual(kept);
    // Its file, its first line, its channels and the older one's deletion.
    expect(writes).toBe(4);
    panel.serveChannels((all) => all);
  });
});

describe("saving and reading", () => {
  const authority: Authority = {
    kind: "xtream",
    server: "http://tv.example",
    username: USER,
    password: PASSWORD,
  };

  const catalogue = (count: number): LiveCatalogue => ({
    categories: [{ id: "1", name: "UK | News" }],
    channels: Array.from({ length: count }, (_, at) => ({
      id: String(at),
      name: `UK | Channel ${at} \u2028 \n "é" 日本`,
      number: at % 3 ? at : null,
      logoUrl: "http://tv.example/logo.png",
      categoryIds: at % 5 ? ["1"] : [],
      guideId: at % 2 ? `channel${at}.uk` : null,
      adult: at % 7 === 0,
      catchupDays: 3,
    })),
  });

  const long = (count: number) => finish(listedSteps(catalogue(count)));

  /** A thread that always has something else to do: each task gets one slice. Counts the tasks. */
  function busyThread() {
    let tasks = 0;
    vi.stubGlobal("requestIdleCallback", (run: Parameters<typeof requestIdleCallback>[0]) => {
      tasks++;
      setTimeout(() => run({ didTimeout: false, timeRemaining: () => 0 }), 0);
    });

    return () => tasks;
  }

  it("gives back every channel, all but its logo and catch-up", async () => {
    const lists = savedChannels();
    const list = long(2345);
    await lists.save("mark", authority, list, () => true);
    const streams = list.streams.map((each) => ({ ...each, logoUrl: null, catchupDays: null }));

    expect(list.adult.size).toBeGreaterThan(0);
    expect(await lists.list("mark", 1, () => true)).toEqual({ ...list, streams });
  });

  it("keeps no list with the login in a category's name", async () => {
    const lists = savedChannels();
    const list = long(20);
    const categories = list.categories.map((each) => ({ ...each, name: `Of ${USER}` }));
    await lists.save("mark", authority, { ...list, categories }, () => true);
    expect(files.size).toBe(0);
    expect(warnings).toEqual([expect.stringContaining("part of the login")]);
  });

  it("leaves out a channel this build counts as one for adults, though it was saved as none", async () => {
    const lists = savedChannels();
    const list = { ...long(20), adult: new Set<string>() };
    const categories = [{ id: "1", name: "XXX", group: null, title: "XXX" }];
    await lists.save("mark", authority, { ...list, categories }, () => true);
    const inIt = list.streams.filter((each) => each.categoryIds.length).map((each) => each.id);

    expect([...(await lists.list("mark", 1, () => true))!.adult]).toEqual(inIt);
  });

  it("tells a list from the saved one by any piece of it, without the file whole in memory", async () => {
    const lists = savedChannels();
    const list = long(2345);
    await lists.save("mark", authority, list, () => true);
    const whole = vi.spyOn(module.File.prototype, "text");
    const open = vi.spyOn(module.File.prototype, "open");

    const same = (streams: Listed["streams"]) =>
      lists.same("mark", 1, { ...list, streams }, () => true);

    expect(await same(list.streams)).toBe(true);
    expect(await same(list.streams.slice(0, -1))).toBe(false);
    expect(await same([...list.streams, { ...list.streams[0]!, id: "more" }])).toBe(false);
    expect(await lists.same("other", 1, list, () => true)).toBe(false);
    const categories = list.categories.map((each) => ({ ...each, name: "UK | Nyws" }));
    expect(await lists.same("mark", 1, { ...list, categories }, () => true)).toBe(false);

    for (const at of [0, 999, 1000, 2344])
      expect(await same(list.streams.with(at, { ...list.streams[at]!, title: "é" }))).toBe(false);

    const [[path, text]] = [...files] as [[string, string]];
    files.set(path, `${text}[]\n`);
    expect(await same(list.streams)).toBe(false);
    expect(whole).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalled();
  });

  it("handles at most a hundred channels at a time while something else waits", async () => {
    const tasks = busyThread();
    const lists = savedChannels();
    await lists.save("mark", authority, long(5000), () => true);
    expect(tasks()).toBeGreaterThanOrEqual(50);
    const before = tasks();
    expect((await lists.list("mark", 1, () => true))?.streams).toHaveLength(5000);
    expect(tasks() - before).toBeGreaterThanOrEqual(50);
  });

  it("stops once it is no longer wanted", async () => {
    busyThread();
    const lists = savedChannels();
    let asked = 0;
    await lists.save("mark", authority, long(5000), () => ++asked < 4);
    expect(saved()).toEqual([]);
    await lists.save("mark", authority, long(5000), () => true);
    asked = 0;
    const begin = () => () => {};

    // One it didn't read to its end is no damaged one: it stays.
    expect(await lists.read("mark", begin, () => ++asked < 3)).toBeNull();
    expect(await lists.read("mark", begin, () => true)).toBe(1);
    asked = 0;
    expect(await lists.list("mark", 1, () => ++asked < 3)).toBeNull();
    asked = 0;
    expect(await lists.same("mark", 1, long(5000), () => ++asked < 3)).toBe(false);
    expect(saved()).toEqual(["mark.1"]);
  });
});
