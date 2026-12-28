import { mount } from "./guide-grid-fixture.ts";
import type { Json } from "@mrstreamer/contracts/json";
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYLIST_CHANNELS, startFakePlaylist } from "../../desktop/test/fake-playlist.ts";
import { startFakeProvider } from "../../desktop/test/fake-provider.ts";
import { sources } from "../src/bootstrap/sources.ts";
import { savedChannels } from "../src/connect/saved-channels.ts";
import { shownRows, sourcesOwner } from "../src/connect/sources.ts";
import { ProgrammeActions } from "../src/guide/actions-play.ts";
import { libraryIntents } from "../src/library/intents.ts";
import type { Authority, Credentials } from "../src/platform/credentials.ts";
import { phone } from "./phone-files.ts";

// What a programme's details offer of the archive, over the app's own sources and saved channel
// lists: the fake panel and playlist host of the desktop's tests, and every request either gets.

const kept = vi.hoisted(() => ({ credentials: null as Credentials | null }));

vi.mock("../src/platform/credentials.ts", () => ({ nativeCredentials: () => kept.credentials }));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const real = globalThis.fetch;
let panel: Awaited<ReturnType<typeof startFakeProvider>>;
let playlist: Awaited<ReturnType<typeof startFakePlaylist>>;

beforeAll(async () => {
  [panel, playlist] = await Promise.all([
    startFakeProvider({ username: "viewer", password: "secret", channels: 40 }),
    startFakePlaylist({ catchup: true }),
  ]);
});

afterAll(() => Promise.all([panel.close(), playlist.close()]));

let sealed: Map<string, Authority>;
let marks: Map<string, string>;
let registry: Map<string, string>;

/** Every address asked for, by the app's own lists and by a programme's details alike. */
let asked: string[];

/** Asked for each request: lets it through once it resolves, or fails it. */
let loading: () => Promise<void>;
let lookingUp: () => Promise<void>;

const online = async () => {};
const offline = () => Promise.reject(new TypeError("Network request failed"));
const never = () => new Promise<void>(() => {});

const network =
  (until: () => Promise<void>): typeof fetch =>
  async (input, init) => {
    asked.push(String(input));
    await until();

    return real(input, init);
  };

beforeEach(() => {
  sealed = new Map();
  marks = new Map();
  registry = new Map();
  asked = [];
  loading = online;
  lookingUp = online;
  phone.files.clear();
  // What the details ask for themselves goes through the app's `safeFetch`, to the global one.
  vi.stubGlobal(
    "fetch",
    network(() => lookingUp()),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  panel.serveChannels((all) => all);
});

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

kept.credentials = credentials;

/** Starts the app with what the phone keeps, as the sources every screen reads. */
function launch() {
  const lists = savedChannels();
  /** How many saves are over. */
  let saves = 0;

  const owner = sourcesOwner({
    credentials,
    readJson: (name, decode) => {
      const text = registry.get(name);

      if (text === undefined) return { kind: "missing" };
      const parsed: Json = JSON.parse(text);

      return decode(parsed);
    },
    writeJson: (name, value) => void registry.set(name, JSON.stringify(value)),
    saved: { ...lists, save: (...given) => lists.save(...given).then(() => void saves++) },
    fetch: network(() => loading()),
    userAgent: "MrStreamer-Android/test",
  });

  Object.assign(sources, owner);

  const source = () => {
    const now = owner.state.get();

    return now.kind === "ready" ? now.sources[0] : undefined;
  };

  return {
    ...owner,
    source,
    saves: () => saves,
    rows: () => source() && shownRows(source()!.channels),
    settled: (kind: string) =>
      act(async () => expect.poll(() => source()?.channels.kind).toBe(kind)),
  };
}

type Login = Parameters<ReturnType<typeof launch>["connect"]>[0];

/** A phone that listed `login`'s channels before, and saved them. */
async function used(login: Login) {
  const app = launch();
  await app.restore();
  expect(await app.connect(login)).toMatchObject({ kind: "connected" });
  await app.settled("ready");
  // The file is there before its text is.
  await expect.poll(() => app.saves()).toBe(1);
  expect(phone.files.size).toBe(1);

  return app;
}

/** The next launch of that phone, once it shows the channels it saved. */
async function again(login: Login) {
  await used(login);
  const app = launch();
  await app.restore();
  await expect.poll(() => app.rows()?.length).toBeGreaterThan(0);

  return app;
}

const programme = (start: number, stop: number) => ({
  title: "News",
  start: Date.now() + start,
  stop: Date.now() + stop,
  description: null,
});

const past = () => programme(-2 * HOUR, -HOUR);
const live = () => programme(-HOUR, HOUR);
const future = () => programme(HOUR, 2 * HOUR);

/** Opens the details of `shown` on `channelId`, and notes what was asked for since. */
async function details(
  app: ReturnType<typeof launch>,
  channelId: string,
  shown: ReturnType<typeof programme>,
) {
  const play = vi.fn();
  const stop = libraryIntents.register({ play });
  const before = asked.length;
  const identity = { sourceId: app.source()!.id, channelId };

  const element = () =>
    h(ProgrammeActions, { identity, programme: shown, channelName: "Channel", inset: 16 });

  const screen = await mount(element());

  return {
    play,
    click: screen.click,
    text: () => screen.container.textContent,
    /** Resolves once the details say `expected`. */
    says: (expected: string) =>
      vi.waitFor(async () => {
        await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
        expect(screen.container.textContent).toContain(expected);
      }),
    asked: () => asked.slice(before),
    update: () => screen.render(element()),
    async [Symbol.asyncDispose]() {
      await screen.close();
      stop();
    },
  };
}

describe.each([
  {
    what: "a subscription",
    login: () => ({ server: panel.url, username: "viewer", password: "secret" }),
    archived: () => idOf((channel) => channel.archiveDays === 3),
    plain: () => idOf((channel) => !channel.archiveDays),
    days: 3,
  },
  {
    what: "a playlist",
    login: () => ({ server: playlist.link, username: "", password: "" }),
    archived: () => PLAYLIST_CHANNELS.catchup.id,
    plain: () => PLAYLIST_CHANNELS.plain.id,
    days: 2,
  },
])("a programme of $what", ({ login, archived, plain, days }) => {
  it("asks for nothing while it is still to come, with the channels on their way", async () => {
    await used(login());
    loading = never;
    const app = launch();
    await app.restore();
    await expect.poll(() => app.rows()?.length).toBeGreaterThan(0);
    await using shown = await details(app, archived(), future());

    expect(shown.text()).toBe("Watch live");
    expect(shown.asked()).toEqual([]);

    // It starts: only now can the archive hold it, which the saved channels don't say.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1.5 * HOUR);
    await shown.update();
    await shown.says("Play from start");
    expect(shown.asked().length).toBeGreaterThan(0);
  });

  it.each([
    ["listed for the first time", used],
    ["the same as saved", again],
  ])("asks for nothing once its channels are in, %s", async (_what, begin) => {
    const app = await begin(login());
    const rows = app.rows();
    await app.settled("ready");
    expect(app.rows()).toBe(rows);

    {
      const news = past();
      await using shown = await details(app, archived(), news);
      expect(shown.text()).toBe("Watch liveCatch-up");
      await shown.click("Catch-up");
      expect(shown.play).toHaveBeenCalledExactlyOnceWith({
        kind: "catch-up",
        sourceId: app.source()!.id,
        channelId: archived(),
        title: "News",
        window: { start: news.start, end: news.stop },
        days,
      });
      expect(shown.asked()).toEqual([]);
    }

    for (const [channelId, news, text] of [
      [archived(), live(), "Watch livePlay from start"],
      [archived(), future(), "Watch live"],
      [
        archived(),
        programme(-days * DAY - HOUR, -days * DAY),
        "Watch liveOutside the provider's archive",
      ],
      [plain(), past(), "Watch liveNo archive for this channel"],
      [plain(), live(), "Watch liveNo archive for this channel"],
      [plain(), future(), "Watch live"],
    ] as const) {
      await using shown = await details(app, channelId, news);
      expect(shown.text()).toBe(text);
      expect(shown.asked()).toEqual([]);
    }
  });

  it("looks the archive up while only the saved channels show, and says when it can't", async () => {
    await used(login());
    let release = () => {};
    const list = new Promise<void>((resolve) => (release = resolve));
    loading = () => list;
    lookingUp = never;
    const app = launch();
    await app.restore();
    await expect.poll(() => app.rows()?.length).toBeGreaterThan(0);

    {
      await using shown = await details(app, archived(), past());
      expect(shown.asked().length).toBeGreaterThan(0);
      expect(shown.text()).toBe("Watch live");
    }

    // The lookup under way is the one every programme waits for, so another launch asks anew.
    lookingUp = offline;
    const next = launch();
    await next.restore();
    await expect.poll(() => next.rows()?.length).toBeGreaterThan(0);
    await using shown = await details(next, archived(), past());
    await shown.says("Couldn't check playback");
    expect(shown.text()).toBe("Watch liveCouldn't check playbackTry again");

    // The provider's list answers it after all.
    release();
    await next.settled("ready");
    await shown.says("Catch-up");
    expect(shown.text()).toBe("Watch liveCatch-up");
  });

  it("looks the archive up after its channels didn't come, again with Try again", async () => {
    await used(login());
    loading = offline;
    lookingUp = offline;
    const app = launch();
    await app.restore();
    await app.settled("failed");
    await expect.poll(() => app.rows()?.length).toBeGreaterThan(0);

    {
      await using shown = await details(app, archived(), past());
      await shown.says("Couldn't check playback");
      expect(shown.text()).not.toContain("No archive");
      lookingUp = online;
      await shown.click("Try again");
      await shown.says("Catch-up");
    }

    await using shown = await details(app, plain(), past());
    await shown.says("No archive for this channel");
  });
});

function idOf(which: (channel: (typeof panel.catalogue.channels)[number]) => boolean) {
  return String(panel.catalogue.channels.find(which)!.streamId);
}

describe("a lookup for the saved channels", () => {
  const login = () => ({ server: panel.url, username: "viewer", password: "secret" });
  const archived = () => panel.catalogue.channels.find((channel) => channel.archiveDays === 3)!;

  it("answers as the loaded list does for a channel whose id a separator has too", async () => {
    const channel = archived();

    const separator = {
      ...channel,
      name: "##### NEWS #####",
      archiveDays: 0,
    };

    panel.serveChannels((all) => [separator, ...all]);
    await used(login());
    let release = () => {};
    const list = new Promise<void>((resolve) => (release = resolve));
    loading = () => list;
    const app = launch();
    await app.restore();
    await expect.poll(() => app.rows()?.length).toBeGreaterThan(0);
    await using shown = await details(app, String(channel.streamId), past());
    await shown.says("Catch-up");
    expect(app.catchupDays(app.source()!.id, String(channel.streamId))).toBeUndefined();

    release();
    await app.settled("ready");
    expect(app.catchupDays(app.source()!.id, String(channel.streamId))).toBe(3);
    expect(shown.text()).toBe("Watch liveCatch-up");
  });

  it.each([
    ["doesn't have it any more", 0],
    ["has it twice", 2],
  ])("can be tried again when the provider's list %s", async (_what, times) => {
    const channel = archived();
    await used(login());
    loading = offline;
    const app = launch();
    await app.restore();
    await app.settled("failed");
    await expect.poll(() => app.rows()?.length).toBeGreaterThan(0);
    panel.serveChannels((all) =>
      all.flatMap((each) => (each === channel ? Array<typeof each>(times).fill(each) : [each])),
    );
    await using shown = await details(app, String(channel.streamId), past());
    await shown.says("Couldn't check playback");
    expect(shown.text()).toBe("Watch liveCouldn't check playbackTry again");

    panel.serveChannels((all) => all);
    await shown.click("Try again");
    await shown.says("Catch-up");
    expect(shown.text()).toBe("Watch liveCatch-up");
  });

  it("tells a channel from its other version and from a longer id, as the loaded list does", async () => {
    const channel = { ...archived(), streamId: 7, name: "UK | News HD" };
    const sibling = { ...channel, streamId: 70, name: "UK | News FHD", archiveDays: 0 };
    panel.serveChannels((all) => [sibling, channel, ...all]);
    await used(login());
    let release = () => {};
    const list = new Promise<void>((resolve) => (release = resolve));
    loading = () => list;
    const app = launch();
    await app.restore();
    await expect.poll(() => app.rows()?.length).toBeGreaterThan(0);

    const says = async () => {
      for (const [channelId, text] of [
        ["7", "Watch liveCatch-up"],
        ["70", "Watch liveNo archive for this channel"],
      ] as const) {
        await using shown = await details(app, channelId, past());
        await shown.says(text);
      }
    };

    await says();
    release();
    await app.settled("ready");
    const before = asked.length;
    await says();
    expect(asked.slice(before)).toEqual([]);
  });
});

it("keeps to the provider's last list while it is read again, and to the login that listed it", async () => {
  const login = { server: panel.url, username: "viewer", password: "secret" };
  const app = await used(login);
  const { id } = app.source()!;
  const channelId = idOf((channel) => channel.archiveDays === 3);
  await using shown = await details(app, channelId, past());
  expect(app.catchupDays(id, channelId)).toBe(3);
  panel.serveChannels((all) =>
    all.map((each) => (String(each.streamId) === channelId ? { ...each, archiveDays: 0 } : each)),
  );
  let release = () => {};

  loading = () => new Promise((resolve) => (release = resolve));
  await act(async () => app.retry(id));
  expect(app.source()!.channels.kind).toBe("loading");
  expect(shown.text()).toBe("Watch liveCatch-up");
  loading = online;
  release();
  await app.settled("ready");
  await shown.says("No archive for this channel");
  expect(app.catchupDays(id, channelId)).toBeNull();

  // Signed in anew, with nothing listed for that login yet.
  let checked = false;

  loading = () => (checked ? never() : ((checked = true), online()));

  await act(async () => {
    await app.connect(login);
  });

  expect(app.catchupDays(id, channelId)).toBeUndefined();
  loading = online;
  await act(async () => app.retry(id));
  await app.settled("ready");
  expect(app.catchupDays(id, channelId)).toBeNull();
  await act(() => app.remove(id));
  expect(app.catchupDays(id, channelId)).toBeUndefined();
});
