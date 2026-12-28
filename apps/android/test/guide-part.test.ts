import type { Json } from "@mrstreamer/contracts/json";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { startFakePlaylist, type FakePlaylist } from "../../desktop/test/fake-playlist.ts";
import { startFakeProvider, type FakeProvider } from "../../desktop/test/fake-provider.ts";
import { shownRows, type ConnectedSource, type sourcesOwner } from "../src/connect/sources.ts";
import type * as Part from "../src/guide/part.ts";
import type { Authority, Credentials } from "../src/platform/credentials.ts";
import { guideFixture } from "./guide-fixture.ts";
import { nothingSaved } from "./nothing-saved.ts";

// A cold start as the guide meets it: the app's saved sources list their channels from the desktop
// tests' fake panel and playlist host, and the guide opens before, during or after that, or never.
// The native guide store is a fixture; what crosses the network is counted.

type IdleTask = Parameters<typeof requestIdleCallback>[0];

const phone = vi.hoisted(() => ({
  sources: undefined as unknown,
  credentials: undefined as unknown,
  native: undefined as unknown,
  /** Told as the guide's channels of a source begin to be worked out; throws to fail that. */
  begin: (_id: string) => {},
  /** Told each time a saved list is read whole. */
  read: () => {},
}));

vi.mock("react-native", () => ({ AppState: { addEventListener: () => {} } }));

vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));

vi.mock("../src/platform/credentials.ts", () => ({ nativeCredentials: () => phone.credentials }));

vi.mock("../src/guide/guide-native.ts", () => ({ nativeGuide: () => phone.native }));

vi.mock("../src/bootstrap/sources.ts", () => ({
  get sources() {
    return phone.sources;
  },
}));

vi.mock("../src/guide/part.ts", async (original) => {
  const real = await original<typeof Part>();

  return {
    ...real,
    *partSteps(...[id, list]: Parameters<typeof real.partSteps>) {
      phone.begin(id);

      return yield* real.partSteps(id, list);
    },
  };
});

vi.mock("../src/guide/guide-sources.ts", () => ({
  guides: { load: () => ({ ids: [], kept: [] }), restore: async () => {}, erase: async () => {} },
}));

const PASSWORD = "guide-part-pass";
let panel: FakeProvider;
let playlist: FakePlaylist;

beforeAll(async () => {
  panel = await startFakeProvider({
    username: "viewer",
    password: PASSWORD,
    channels: 40,
    // One ordinary channel marked for adults.
    channelOf: (channel) => (channel.num === 1 ? { ...channel, adult: true } : channel),
  });
  playlist = await startFakePlaylist();
});

afterAll(async () => {
  await Promise.all([panel.close(), playlist.close()]);
});

let sealed: Map<string, Authority>;
let files: Map<string, string>;

/** The channel list the phone saved, which each launch finds. */
let kept: Part.Listed | null;

/** What was asked of the panel's channel list and of the playlist link, in order. */
let asked: string[];

/** Answers a channel list request in the panel's place, or lets it through with null. */
let answer: () => Promise<Response | null>;

/** Whether idle tasks wait now, asked as each is to run, and those that did. */
let busy: () => boolean;
let waiting: IdleTask[];

const runIdle = (run: IdleTask) =>
  void setTimeout(() => {
    if (busy()) waiting.push(run);
    else run({ didTimeout: false, timeRemaining: () => 50 });
  }, 0);

beforeEach(() => {
  vi.resetModules();
  sealed = new Map();
  files = new Map();
  kept = null;
  asked = [];
  answer = async () => null;
  busy = () => false;
  waiting = [];
  phone.begin = () => {};

  phone.read = () => {};

  const network = globalThis.fetch;
  vi.stubGlobal("requestIdleCallback", runIdle);
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const address = String(input);

    if (address === playlist.link) asked.push("playlist");

    if (address.includes("get_live_streams")) {
      asked.push("channels");
      const instead = await answer();

      if (instead) return instead;
    }

    return network(input, init);
  });
});

afterEach(() => vi.unstubAllGlobals());

/** Starts the app again with what the phone keeps. */
async function launch() {
  vi.resetModules();

  const credentials: Credentials = {
    read: async (id) => sealed.get(id) ?? null,
    mark: async () => "mark",
    write: async (id, authority) => (sealed.set(id, authority), "mark"),
    remove: async (id) => void sealed.delete(id),
    retain: async () => {},
  };

  const { native, control } = guideFixture();
  const { sourcesOwner: owner } = await import("../src/connect/sources.ts");

  const sources: ReturnType<typeof sourcesOwner> = owner({
    saved: {
      ...nothingSaved,
      read: async (_mark, begin) => {
        if (kept) begin(kept.categories)(kept);

        return kept !== null;
      },
      list: async () => (phone.read(), kept),
    },
    credentials,
    readJson: (name, decode) => {
      const saved = files.get(name);

      if (saved === undefined) return { kind: "missing" };
      const parsed: Json = JSON.parse(saved);

      return decode(parsed);
    },
    writeJson: (name, value) => void files.set(name, JSON.stringify(value)),
    fetch: (input, init) => fetch(input, init),
    userAgent: "MrStreamer-Android/test",
  });

  Object.assign(phone, { sources, credentials, native });
  const { guide } = await import("../src/guide/guide.ts");
  const runtime = await import("../src/guide/runtime.ts");

  return {
    sources,
    guide,
    startGuide: runtime.startGuide,
    catalogueFailures: runtime.catalogueFailures,
    /** Try again, as the guide's screens offer it. */
    retry: () => runtime.retryGuideChannels(),
    restored: vi.spyOn(native, "restore"),
    downloads: vi.spyOn(control, "prepare"),
  };
}

type App = Awaited<ReturnType<typeof launch>>;

const listed = ({ sources }: App): readonly ConnectedSource[] => {
  const state = sources.state.get();

  return state.kind === "ready" ? state.sources : [];
};

const rowsOf = (source: ConnectedSource | undefined) =>
  source?.channels.kind === "ready" ? source.channels.rows : [];

const kinds = (app: App) => listed(app).map((source) => source.channels.kind);
const shown = (app: App) => expect.poll(() => new Set(kinds(app))).toEqual(new Set(["ready"]));
const account = () => ({ server: panel.url, username: "viewer", password: PASSWORD });
const link = () => ({ server: playlist.link, username: "", password: "" });

/** The app opened again after `logins` were connected, with its requests counted from there. */
async function coldStart(logins = [account()]) {
  const before = await launch();
  await before.sources.restore();

  for (const login of logins)
    expect(await before.sources.connect(login)).toMatchObject({ kind: "connected" });
  await shown(before);
  asked = [];

  return launch();
}

/** The guide knows every channel the source at `at` shows, and no other of it. */
function expectGuideOf(app: App, at = 0) {
  const source = listed(app)[at];
  const rows = rowsOf(source);
  const channels = app.guide.channels().get(source?.id ?? "") ?? [];
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.filter((row) => !app.guide.channel(row.key))).toEqual([]);
  const keys = new Set(rows.map((row) => row.key));
  expect(channels.filter((channel) => !keys.has(channel.key))).toEqual([]);
}

const guideKnows = (app: App, count = 1) =>
  expect.poll(() => app.guide.channels().size).toBe(count);

/** A list request that waits until `release`. */
function hold() {
  let release = () => {};

  const until = new Promise<void>((resolve) => {
    release = resolve;
  });

  answer = async () => {
    await until;

    return null;
  };

  return () => release();
}

it("lists the guide's channels from the list the app loaded", async () => {
  const app = await coldStart();
  await app.sources.restore();
  await shown(app);
  await app.startGuide();
  await guideKnows(app);

  expectGuideOf(app);
  expect(asked).toEqual(["channels"]);
});

it("waits for the list on its way when it opens first, and starts its download at once", async () => {
  const app = await coldStart();
  const release = hold();
  await app.sources.restore();
  await app.startGuide();
  await expect.poll(() => app.downloads.mock.calls.length).toBeGreaterThan(0);
  expect(kinds(app)).toEqual(["loading"]);
  release();
  await guideKnows(app);

  expectGuideOf(app);
  expect(asked).toEqual(["channels"]);
});

it.each(["is on its way", "fails"])(
  "opens on the saved channels while the provider's list %s, and asks for none itself",
  async (list) => {
    const app = await coldStart();

    kept = saved(1);

    if (list === "fails")
      answer = async () => {
        throw new TypeError("Network request failed");
      };

    const release = list === "fails" ? () => {} : hold();
    await app.sources.restore();
    const now = () => listed(app)[0]!.channels;
    await expect
      .poll(() => [now().kind, shownRows(now())?.length])
      .toEqual([list === "fails" ? "failed" : "loading", 1]);
    await app.startGuide();
    await guideKnows(app);

    const [source] = listed(app);
    expect(app.guide.channel(`${source!.id}:0`)?.title).toBe("Saved one");
    expect(asked).toEqual(["channels"]);
    expect(app.catalogueFailures.get().size).toBe(0);
    answer = async () => null;
    release();

    if (list === "fails") app.sources.retry(source!.id);
    await shown(app);
    await expect.poll(() => app.guide.channel(`${source!.id}:0`)).toBeNull();
    expectGuideOf(app);
  },
);

it("reads no saved guide and downloads none for a viewer who never opens it", async () => {
  const app = await coldStart();
  await app.sources.restore();
  await shown(app);
  const [source] = listed(app);
  const part = await app.sources.part(source!.channels);

  expect(part?.byId.size).toBeGreaterThan(0);
  expect(app.restored).not.toHaveBeenCalled();
  expect(app.downloads).not.toHaveBeenCalled();
  expect(asked).toEqual(["channels"]);
});

it("keeps each subscription's channels its own, a playlist's too", async () => {
  const app = await coldStart([account(), link()]);
  await app.sources.restore();
  await shown(app);
  await app.startGuide();
  await guideKnows(app, 2);

  expectGuideOf(app, 0);
  expectGuideOf(app, 1);
  // Of the playlist: its check at launch, its list, and the guide's address in its first line.
  await expect
    .poll(() => asked.toSorted())
    .toEqual(["channels", "playlist", "playlist", "playlist"]);
});

it("leaves out a channel with a stream for adults", async () => {
  const app = await coldStart();
  await app.sources.restore();
  await shown(app);
  await app.startGuide();
  await guideKnows(app);
  const marked = panel.catalogue.channels.find((channel) => channel.adult)?.streamId;

  expect(marked).toBeDefined();
  expect(app.guide.channel(`${listed(app)[0]!.id}:${marked}`)).toBeNull();
});

it("asks for a list that failed once more itself", async () => {
  const app = await coldStart();
  let failing = true;

  answer = async () => {
    if (!failing) return null;
    failing = false;
    throw new TypeError("Network request failed");
  };

  await app.sources.restore();
  await expect.poll(() => kinds(app)).toEqual(["failed"]);
  await app.startGuide();
  await guideKnows(app);

  expect(asked).toEqual(["channels", "channels"]);
  expect(app.catalogueFailures.get().size).toBe(0);

  // The login is the same: what the guide found stays while the app asks again.
  const release = hold();
  app.sources.retry(listed(app)[0]!.id);
  await expect.poll(() => asked.length).toBe(3);
  expect(app.guide.channels().size).toBe(1);
  release();
  await shown(app);
});

it("asks once more itself for a list that came empty", async () => {
  const app = await coldStart();
  let empty = true;

  answer = async () => {
    if (!empty) return null;
    empty = false;

    return Response.json([]);
  };

  await app.sources.restore();
  await shown(app);
  expect(rowsOf(listed(app)[0])).toEqual([]);
  await app.startGuide();
  await expect.poll(() => [...app.guide.channels().values()].flat().length).toBeGreaterThan(0);

  expect(asked).toEqual(["channels", "channels"]);
});

it("lists none of a subscription that has none, after asking once more", async () => {
  const app = await coldStart();
  answer = async () => Response.json([]);
  await app.sources.restore();
  await shown(app);
  await app.startGuide();
  await guideKnows(app);

  expect([...app.guide.channels().values()]).toEqual([[]]);
  expect(asked).toEqual(["channels", "channels"]);
});

it("lists the channels on Try again after working them out failed", async () => {
  const app = await coldStart();

  phone.begin = () => {
    phone.begin = () => {};

    throw new RangeError("out of memory");
  };

  // The guide opens before they are worked out.
  busy = () => kinds(app)[0] === "ready";
  await app.sources.restore();
  await shown(app);
  await app.startGuide();
  await expect.poll(() => waiting.length).toBe(1);
  busy = () => false;
  waiting.forEach(runIdle);
  await expect.poll(() => app.catalogueFailures.get().size).toBe(1);
  app.retry();
  await guideKnows(app);

  expectGuideOf(app);
  expect(app.catalogueFailures.get().size).toBe(0);
});

it("lists none of a login's channels under another while that one's list is on its way", async () => {
  const app = await coldStart();
  await app.sources.restore();
  await shown(app);
  await app.startGuide();
  await guideKnows(app);
  const { id } = listed(app)[0]!;
  const release = hold();
  // The same panel under another address.
  const other = { ...account(), server: panel.url.replace("127.0.0.1", "localhost") };
  expect(await app.sources.connect(other, undefined, id)).toEqual({ kind: "connected", id });
  await expect.poll(() => app.guide.channels().size).toBe(0);
  expect(kinds(app)).toEqual(["loading"]);
  release();
  await shown(app);
  await guideKnows(app);

  expectGuideOf(app);
});

/** Two subscriptions at launch, the panel's list held back: what happens to each, in order. */
async function panelLast() {
  const app = await coldStart([account(), link()]);
  const release = hold();
  const events: string[] = [];
  const kindOf = (id: string) => listed(app).find((source) => source.id === id)?.kind ?? id;
  phone.begin = (id) => events.push(`guide ${kindOf(id)}`);

  app.sources.state.subscribe(() => {
    for (const source of listed(app))
      if (source.channels.kind === "ready" && !events.includes(`rows ${source.kind}`))
        events.push(`rows ${source.kind}`);
  });

  await app.sources.restore();
  await expect.poll(() => events).toContain("rows m3u");

  return { app, release, events };
}

/** A phone that saved `streams` channels of the panel, all of them for adults when `adult`. */
const saved = (streams: number, adult = false): Part.Listed => {
  const ids = Array.from({ length: streams }, (_, at) => String(at));

  return {
    categories: [],
    adult: new Set(adult ? ids : []),
    streams: ids.map((id) => ({
      id,
      name: "Saved one",
      title: "Saved one",
      number: 1,
      logoUrl: null,
      categoryIds: [],
      guideId: "saved.uk",
      catchupDays: null,
      tags: [],
      region: null,
      language: null,
      topics: [],
    })),
  };
};

it("works out no guide channels of a saved list while the guide stays closed", async () => {
  const app = await coldStart();
  kept = saved(1);
  const read = vi.fn();
  phone.read = read;
  const release = hold();
  const worked = vi.fn();
  phone.begin = worked;
  await app.sources.restore();
  await expect.poll(() => shownRows(listed(app)[0]!.channels)?.length).toBe(1);
  release();
  await shown(app);
  await expect.poll(() => worked.mock.calls.length).toBeGreaterThan(0);

  // Those of the provider's list alone, which has others.
  expect(read).not.toHaveBeenCalled();
  expect((await app.sources.part(listed(app)[0]!.channels))?.byId.size).toBeGreaterThan(1);
  expect(worked).toHaveBeenCalledTimes(1);
});

it("asks for no list of its own while one is on its way, when the saved one has nothing to show", async () => {
  const app = await coldStart();
  kept = saved(1, true);
  const release = hold();
  await app.sources.restore();
  await expect.poll(() => shownRows(listed(app)[0]!.channels)).toEqual([]);
  await app.startGuide();
  await expect.poll(() => app.downloads.mock.calls.length).toBeGreaterThan(0);
  const part = await app.sources.part(listed(app)[0]!.channels);
  expect(part?.byId.size).toBe(0);
  release();
  await shown(app);
  await guideKnows(app);
  expectGuideOf(app);
  expect(asked).toEqual(["channels"]);
});

it("works out the guide's channels once every subscription's list shows", async () => {
  const { release, events } = await panelLast();
  release();
  await expect.poll(() => events.length).toBe(4);

  expect(events.slice(0, 2)).toEqual(["rows m3u", "rows xtream"]);
});

it("works them out at once for an open guide, whatever another subscription's list does", async () => {
  const { app, release } = await panelLast();
  await app.startGuide();
  await guideKnows(app);

  expect(new Set(kinds(app))).toEqual(new Set(["loading", "ready"]));
  release();
  await guideKnows(app, 2);
});

it("keeps the channels it shows while the list is read again, then takes the new ones", async () => {
  const app = await coldStart();
  await app.sources.restore();
  await shown(app);
  await app.startGuide();
  await guideKnows(app);
  const id = listed(app)[0]!.id;
  const before = app.guide.channels().get(id)!;
  let release = () => {};

  const until = new Promise<void>((resolve) => {
    release = resolve;
  });

  answer = async () => {
    await until;

    return Response.json([{ stream_id: 9001, name: "Only one", num: 1, category_id: "1" }]);
  };

  app.sources.retry(id);
  expect(kinds(app)).toEqual(["loading"]);
  expect(app.guide.channels().get(id)).toEqual(before);
  release();
  await expect
    .poll(() =>
      app.guide
        .channels()
        .get(id)
        ?.map((each) => each.title),
    )
    .toEqual(["Only one"]);
  expect(asked).toEqual(["channels", "channels"]);
});

it.each(["removed", "read again", "given another login"])(
  "follows the rows a source shows when it is %s while their part is worked out",
  async (change) => {
    const app = await coldStart();
    // Nothing idle runs from the moment the rows show.
    busy = () => kinds(app)[0] === "ready";
    await app.sources.restore();
    await shown(app);
    const [source] = listed(app);
    const part = app.sources.part(source!.channels);
    await app.startGuide();
    await expect.poll(() => waiting.length).toBe(1);
    expect(app.guide.channels().size).toBe(0);
    busy = () => false;

    if (change === "removed") await app.sources.remove(source!.id);
    else if (change === "read again") app.sources.retry(source!.id);
    else await app.sources.connect(link(), undefined, source!.id);

    waiting.forEach(runIdle);

    // Rows that are read again stay on screen until the new ones are in, and so does their part.
    if (change === "read again") expect((await part)?.byId.size).toBeGreaterThan(0);
    else expect(await part).toBeNull();

    if (change === "removed") {
      expect(app.guide.channels().size).toBe(0);

      return;
    }

    await shown(app);
    await guideKnows(app);
    expectGuideOf(app);
  },
);
