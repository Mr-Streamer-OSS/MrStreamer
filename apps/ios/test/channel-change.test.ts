import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Provider } from "@mrstreamer/core/provider";
import type { ObservedFailure } from "expo-video";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { TvLink } from "../src/cast.ts";
// Installs the native guide stand-in a sign-in attaches to.
import "./native-guide.ts";
import { background } from "./native-downloads.ts";
import { nativePlayer } from "./native-player.ts";

// A channel goes out at once after the stream before it, and once more after the provider's second
// when it was refused. The real account, player and playlist adapter run over the stand-in of the
// native lease and a provider that allows one connection, frees it `lag` ms after the player let
// go and bans after `bansAt` refusals. Each case also runs with every stream waiting that second,
// as all did before, and compares what the provider was asked. A start counts once here; AVPlayer
// asks two to four times for a refused one.

vi.mock("expo-file-system", () => import("./native-files.ts"));

vi.mock("expo-video", () => ({ createVideoPlayer: () => port }));

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.1.0" } } }));

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 0,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

vi.mock("../src/telemetry/index.ts", () => ({ noteAction: () => undefined }));

vi.mock("../src/cast.ts", async (original) => ({
  ...(await original<typeof import("../src/cast.ts")>()),
  serveOnRelay: async (url: string) => {
    ask(url);

    return {
      address: url,
      contentType: "application/x-mpegURL",
      segments: "ts",
      revoke: async () => letGo(),
    };
  },
  connectTv: async (): Promise<TvLink> => ({
    tv: { id: "tv1", name: "Living Room TV", model: null },
    volume: { get: () => null, subscribe: () => () => undefined },
    setVolume: () => undefined,
    load: async (_, says) => {
      // Once the app has what it loaded, as a TV's first status comes.
      setTimeout(() => says({ state: "playing", time: 0, duration: null }), ANSWER);

      return {
        play: () => undefined,
        pause: () => undefined,
        seek: () => undefined,
        stop: async () => undefined,
      };
    },
    close: async () => undefined,
    lost: new Promise(() => {}),
  }),
}));

const { native } = await import("./native-files.ts");
const { demoProvider } = await import("../src/demo.ts");

/** How long the provider's answer and the first picture take. */
const ANSWER = 50;

const provider = {
  /** How long after the player let go the connection still counts. */
  lag: 0,
  bansAt: Infinity,
  /** Addresses it always refuses, as a dead channel. */
  dead: [] as string[],
  /**
   * How it refuses while the old connection counts: saying so, giving no answer at all, or a
   * playlist whose stream never comes, which the player may give up itself after `gives` ms. Only
   * a request it said no to doesn't count until it closes.
   */
  busy: "refuses" as "refuses" | "ignores" | "stalls",
  gives: Infinity,
  /** How long it takes to answer at all, as one that starts a channel only when asked. */
  answers: 0,
  /** How it words a refusal, as the player tells it apart. */
  refusal: "unknown" as ObservedFailure["kind"],
  busyUntil: 0,
  refused: 0,
  /** Each start it was asked, with when, and whether it was refused. */
  asked: [] as { readonly what: string; readonly refused: boolean }[],
};

let holds = false;
let counts = false;
let port = nativePlayer();
let account: typeof import("../src/account.ts");
let owner: typeof import("../src/playback.ts");
let sources: typeof import("../src/sources.ts");
let transfers: (typeof import("../src/download-task.ts"))["transfers"];
let revision = 0;

/** Asks the provider for a stream; answers whether it gives it. */
function ask(url: string): boolean {
  const what = url.split("/").at(-1)!.replace(".m3u8", "");
  const busy = holds || Date.now() < provider.busyUntil;
  const refused = busy || provider.refused >= provider.bansAt || provider.dead.includes(what);
  provider.asked.push({ what, refused });

  if (refused) provider.refused++;
  else holds = true;
  counts = refused && provider.busy !== "refuses";

  return !refused;
}

/** The player's readers closed: the connection still counts for `lag`. */
function letGo() {
  if (!holds && !counts) return;
  holds = false;
  counts = false;
  provider.busyUntil = Date.now() + provider.lag;
}

/** AVPlayer over the provider: once it answered, it fails, or plays unless it was paused. */
function player() {
  let plays = false;
  let loaded = false;
  let close = () => {};

  const made = nativePlayer(async ({ uri }) => {
    const { attemptId } = made.identity();
    const given = ask(uri);
    let gone = false;

    const closed = new Promise<void>((resolve) => {
      close = () => {
        gone = true;
        resolve();
      };
    });

    // Its open stays pending until the provider answers, or it is closed.
    if (counts && provider.busy === "ignores") return closed;

    if (given && provider.answers > 0)
      await Promise.race([closed, new Promise((done) => setTimeout(done, provider.answers))]);

    if (gone) return;

    setTimeout(
      () => {
        if (made.identity().attemptId !== attemptId) return;
        loaded = given;

        if (given) made.state(plays);
        else if (provider.busy === "refuses" || provider.gives < Infinity)
          made.failure({ kind: provider.refusal, evidence: null });
      },
      given || provider.busy === "refuses" ? ANSWER : Math.min(provider.gives, 60_000),
    );
  });

  setInterval(() => {
    if (!loaded || !plays) return;
    made.currentTime += 1;
    made.state(true);
  }, 1_000);

  const set = (to: boolean) => () => {
    plays = to;

    if (loaded) made.state(to);
  };

  made.play.mockImplementation(set(true));
  made.pause.mockImplementation(set(false));

  const detach = made.detachObservedAsync.getMockImplementation()!;
  made.detachObservedAsync.mockImplementation(async (attemptId) => {
    loaded = false;
    letGo();
    close();

    return detach(attemptId);
  });

  return made;
}

const catalogue = {
  categories: [{ id: "news", name: "NL | News" }],
  channels: ["one", "two", "three", "four", "five", "six", "seven"].map((name) => ({
    id: name,
    name: `NL | ${name.toUpperCase()}`,
    number: null,
    logoUrl: null,
    categoryIds: ["news"],
    guideId: null,
    catchupDays: 7,
  })),
};

type Way = "now" | "before";

/** The app's modules afresh, signed in; `before` has every stream wait the provider's second. */
async function app(way: Way) {
  await owner?.stop();
  vi.resetModules();
  port = player();
  owner = await import("../src/playback.ts");
  sources = await import("../src/sources.ts");
  ({ transfers } = await import("../src/download-task.ts"));
  account = await import("../src/account.ts");
  background.streamCloses.clear();
  background.closes.clear();
  background.leases.clear();
  background.unknownClose = 0;
  background.launchedAt = Date.now() - 60_000;
  owner.onAdmission({
    acquire: (id, lease, soon) => transfers.acquirePlayback(id, lease, soon && changing === "now"),
    release: (lease) => void transfers.releasePlayback(lease),
  });
  anew(way);
}

let changing: Way = "now";

/** Another login on a provider that has seen nothing yet. */
function anew(way: Way) {
  changing = way;
  Object.assign(provider, { busyUntil: 0, refused: 0, asked: [], answers: 0 });
  holds = false;
  counts = false;
  signIn();
}

function signIn() {
  sources.setSource("sub", {
    revision: ++revision,
    login: [],
    secrets: { anywhere: [], words: [] },
    provider: {
      ...demoProvider(),
      liveStream: async (id) => ({ url: `http://panel.example/${id}.m3u8`, format: "hls" }),
      archiveStream: async (id, { start }) => ({
        url: `http://panel.example/${id}.m3u8`,
        format: "hls",
        start,
      }),
    },
  });
}

async function channelOf(id: string) {
  const { buildLibrary } = await import("../src/library.ts");
  const { channels } = buildLibrary([{ subscriptionId: "sub", label: "Home", catalogue }]);

  return channels.find((channel) => channel.variants.some((variant) => variant.id === id))!;
}

async function watch(id: string, on = true) {
  account.playChannel(await channelOf(id), "News", { watch: on });
}

const film = () =>
  owner.play(
    {
      id: "film",
      subscriptionId: "sub",
      title: "Film",
      place: "",
      live: false,
      next: false,
      versions: false,
    },
    {
      kind: "file",
      originalLanguage: null,
      open: async () => ({ url: "http://panel.example/film.m3u8", container: "mp4" }),
    },
    { watch: true, login: [] },
  );

const passes = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const phase = () => owner.playbackState.get().phase.kind;

/** Plays `id` for five seconds, then forgets what the provider was asked. */
async function playing(id = "one", on = true) {
  await watch(id, on);
  await passes(5_000);
  expect(phase()).toBe("playing");
  provider.asked = [];
}

/** What `act` cost once `ms` passed: each start, how it ended and how long that took. */
async function costs(act: () => void | Promise<void>, ms = 10_000) {
  const from = Date.now();
  let settled = null as number | null;

  const stop = owner.playbackState.subscribe(() => {
    if (phase() === "loading") settled = null;
    else settled ??= Date.now() - from;
  });

  await act();
  await passes(ms);
  stop();

  return {
    asked: provider.asked.map(({ what, refused }) => (refused ? `${what} refused` : what)),
    ended: phase(),
    ms: settled,
  };
}

/** Runs one case the way channels change now and the way they did before. */
async function both(run: () => Promise<Awaited<ReturnType<typeof costs>>>) {
  await app("before");
  const before = await run();
  await app("now");

  return { before, now: await run() };
}

beforeEach(() => {
  vi.useFakeTimers();
  // Its own runs on Node's clock, whatever the fake one says.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const limit = new AbortController();
    setTimeout(() => limit.abort(new DOMException("Out of time", "TimeoutError")), ms);

    return limit.signal;
  });
  native.sync = null;
  native.undeletable = null;
  rmSync(join(native.root, "documents"), { recursive: true, force: true });
  mkdirSync(join(native.root, "documents"));
  Object.assign(provider, {
    lag: 0,
    bansAt: Infinity,
    dead: [],
    busy: "refuses",
    gives: Infinity,
    answers: 0,
    refusal: "unknown",
  });
  revision = 0;
});

afterEach(async () => {
  owner.onAdmission(null);
  await owner.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Runs `act` while "one" plays, the way channels change now and the way they did before. */
const change = (act: () => void | Promise<void>, ms?: number, on = true) =>
  both(async () => {
    await playing("one", on);

    return costs(act, ms);
  });

/** How `count` changes `gap` ms apart end, both ways, each on a login of its own. */
async function flicks(count: number, gap: number) {
  const ended = { before: "", now: "" };

  for (const way of ["before", "now"] as const) {
    anew(way);
    await playing();

    for (let i = 0; i < count; i++) {
      await watch(["two", "three", "four"][i % 3]!);
      await passes(i < count - 1 ? gap : 5_000);
    }

    ended[way] = phase();
  }

  return ended;
}

const refusals = ({ asked }: { readonly asked: readonly string[] }) =>
  asked.filter((each) => each.endsWith("refused")).length;

const SOON = ANSWER;
const LATER = 1000 + ANSWER;

/** Refused at once, then a second and an answer later. */
const AGAIN = ANSWER + LATER;
const two = { asked: ["two"], ended: "playing" };

describe("a channel after another on a provider with one connection", () => {
  it("goes out at once where the connection is free by then", async () => {
    expect(await change(() => watch("two"))).toEqual({
      before: { ...two, ms: LATER },
      now: { ...two, ms: SOON },
    });
  });

  it.each([300, 900])(
    "tries once more a second after its refusal, where it frees %i ms late",
    async (lag) => {
      provider.lag = lag;
      expect(await change(() => watch("two"))).toEqual({
        before: { ...two, ms: LATER },
        now: { ...two, asked: ["two refused", "two"], ms: AGAIN },
      });
    },
  );

  it.each([2_000, 5_000])(
    "fails after its one more try where it frees %i ms late, when it failed before",
    async (lag) => {
      provider.lag = lag;
      expect(await change(() => watch("two"))).toEqual({
        before: { asked: ["two refused"], ended: "failed", ms: LATER },
        now: { asked: ["two refused", "two refused"], ended: "failed", ms: AGAIN },
      });
    },
  );

  it("is refused once per login where that second is needed, however often it changes", async () => {
    Object.assign(provider, { lag: 300, bansAt: 2 });

    const { before, now } = await change(async () => {
      for (const id of ["two", "three", "four", "two", "one", "five"]) {
        await watch(id);
        await passes(3_000);
      }
    });

    expect(before.asked).toEqual(["two", "three", "four", "two", "one", "five"]);
    expect(now.asked).toEqual(["two refused", ...before.asked]);
    expect(now.ended).toBe("playing");

    // Another login's account, which has refused nothing yet, finds out for itself.
    signIn();
    provider.refused = 0;
    await playing();
    expect((await costs(() => watch("two"))).asked).toEqual(["two refused", "two"]);
  });

  it.each([0, 300, 900, 2_000, 5_000])(
    "is refused at most once more in ten changes, freeing %i ms late",
    async (lag) => {
      provider.lag = lag;

      const { before, now } = await change(async () => {
        for (let i = 0; i < 10; i++) {
          await watch(["two", "three", "four"][i % 3]!);
          await passes(4_000);
        }
      });

      expect(refusals(now)).toBeLessThanOrEqual(refusals(before) + (lag ? 1 : 0));
      expect(now.asked.length).toBeLessThanOrEqual(before.asked.length + (lag ? 1 : 0));
      expect(now.ended).toBe(before.ended);
    },
  );

  it.each([
    [0, 0],
    [300, 1],
    [900, 1],
    [2_000, 1],
  ])(
    "asks at most once more for six changes in two seconds, freeing %i ms late, %i more refused",
    async (lag, more) => {
      Object.assign(provider, { lag, bansAt: 3 });

      const { before, now } = await change(async () => {
        for (const id of ["two", "three", "four", "five", "six", "seven"]) {
          await watch(id);
          await passes(333);
        }
      });

      expect(before.asked).toHaveLength(2);
      expect(now.asked).toHaveLength(3);
      expect(refusals(now)).toBe(refusals(before) + more);
      expect(now.asked.at(-1)).toBe("seven");
      expect(now.ended).toBe("playing");
    },
  );

  it("waits after a stream that was open for less than a second", async () => {
    const { before, now } = await change(async () => {
      await watch("two");
      await passes(900);
      await watch("three");
    });

    expect(before.asked).toEqual(["three"]);
    expect(now.asked).toEqual(["two", "three"]);
    // "two" played at once, then "three" gave it the provider's second.
    expect(now.ms).toBe(900 + LATER);
  });

  it.each(["auth", "unknown", "network"] as const)(
    "asks once more, never in a loop, for one that is always refused as %s",
    async (refusal) => {
      Object.assign(provider, { dead: ["two"], refusal });
      expect(await change(() => watch("two"), 120_000)).toMatchObject({
        before: { asked: ["two refused"], ended: "failed" },
        now: { asked: ["two refused", "two refused"], ended: "failed" },
      });
    },
  );

  it("goes out at once again soon after a channel that no wait could play", async () => {
    provider.dead = ["two"];
    await app("now");
    await playing();
    await costs(() => watch("two"));
    await playing("three");
    // One change waits, and shows that a second is enough.
    expect(await costs(() => watch("four"))).toMatchObject({ asked: ["four"], ms: LATER });
    provider.asked = [];
    expect(await costs(() => watch("five"))).toMatchObject({ asked: ["five"], ms: SOON });
  });

  it("goes on to its next stream after the one more try", async () => {
    provider.dead = ["two-hd"];
    catalogue.channels.push({ ...catalogue.channels[1]!, id: "two-hd", name: "NL | TWO HD" });
    onTestFinished(() => void catalogue.channels.pop());

    const { before, now } = await change(() => watch("two"));
    expect(before.asked).toEqual(["two-hd refused", "two"]);
    expect(now.asked).toEqual(["two-hd refused", "two-hd refused", "two"]);
    expect(now.ended).toBe("playing");
  });

  it.each([
    // The 5 s an early start gets for any answer, or once it had one the ordinary 20 s.
    ["ignores", 5_000],
    ["stalls", 20_000],
  ] as const)(
    "tries once more where the provider %s an early start, then waits",
    async (busy, limit) => {
      Object.assign(provider, { lag: 300, busy });

      for (const watching of [true, false]) {
        expect(await change(() => watch("two", watching), 30_000, watching)).toEqual({
          before: { ...two, ms: LATER },
          now: { ...two, asked: ["two refused", "two"], ms: limit + LATER },
        });
      }

      // A stream that waited and played doesn't settle it, as it does after a refusal.
      for (const id of ["three", "one", "four"]) {
        provider.asked = [];
        expect(await costs(() => watch(id))).toMatchObject({ asked: [id], ended: "playing" });
      }
    },
  );

  it.each([300, 900, 2_000])(
    "gives the second after a try that counted as a connection for %i ms",
    async (gives) => {
      Object.assign(provider, { lag: 900, busy: "stalls", gives });
      expect(await change(() => watch("two"))).toEqual({
        before: { ...two, ms: LATER },
        now: { ...two, asked: ["two refused", "two"], ms: gives + LATER },
      });
    },
  );

  it.each([
    [2_000, ["two"], 2_000 + SOON],
    [4_900, ["two"], 4_900 + SOON],
    // Asked twice, and once it answers, playing: nothing is cut off for good.
    [8_000, ["two", "two"], 5_000 + 8_000 + LATER],
    [18_000, ["two", "two"], 5_000 + 18_000 + LATER],
  ])("plays from a provider that takes %i ms to answer", async (answers, asked, ms) => {
    expect(
      await change(async () => {
        provider.answers = answers;
        await watch("two");
      }, 30_000),
    ).toEqual({
      before: { ...two, ms: answers + LATER },
      now: { ...two, asked, ms },
    });
  });

  it("counts a refusal its viewer didn't wait for as one the second would have prevented", async () => {
    Object.assign(provider, { lag: 400, bansAt: 2 });

    const { before, now } = await change(async () => {
      for (const id of ["two", "three", "four", "five", "six", "seven"]) {
        await watch(id);
        await passes(id === "two" ? 300 : 3_000);
      }
    });

    expect(before).toMatchObject({ asked: ["three", "four", "five", "six", "seven"] });
    expect(now).toMatchObject({ asked: ["two refused", ...before.asked], ended: "playing" });
  });

  it("never goes out early after a stream that hadn't come up", async () => {
    Object.assign(provider, { lag: 300, busy: "ignores" });

    const { before, now } = await change(async () => {
      for (const id of ["two", "three", "four", "five"]) {
        await watch(id);
        await passes(1_900);
      }
    }, 30_000);

    expect(before.asked).toEqual(["two", "three", "four", "five"]);
    // Left before it was found silent, "two" teaches nothing: the wait after it lets "three" play.
    expect(now.asked).toEqual(["two refused", "three", "four", "five"]);
    expect(now.ended).toBe("playing");
  });

  it("isn't taken as fast enough because a later try played", async () => {
    catalogue.channels.push({ ...catalogue.channels[3]!, id: "four-hd", name: "NL | FOUR HD" });
    onTestFinished(() => void catalogue.channels.pop());
    provider.lag = 1_500;

    const { before, now } = await change(async () => {
      for (const id of ["two", "three", "four", "five"]) {
        await watch(id);
        await passes(5_000);
      }
    });

    // "four" plays on its second stream, two seconds after "three" closed.
    expect(before.asked).toEqual([
      "two refused",
      "three",
      "four-hd refused",
      "four",
      "five refused",
    ]);
    expect(now.asked).toEqual(["two refused", ...before.asked]);
  });

  // Up to the second main always waited, changing fast ends as it did, whatever the rhythm.
  it("ends playing after any 3 to 8 fast changes, freeing up to a second late", async () => {
    await app("now");

    for (const lag of [0, 100, 400, 700, 1_000]) {
      for (const count of [3, 5, 8]) {
        for (let gap = 50; gap <= 900; gap += 85) {
          provider.lag = lag;
          const ended = await flicks(count, gap);
          expect({ lag, count, gap, ...ended }).toMatchObject({
            before: "playing",
            now: "playing",
          });
        }
      }
    }
  });

  it("goes out at once for the same channel again", async () => {
    expect(await change(() => watch("one"))).toMatchObject({
      before: { asked: ["one"], ms: LATER },
      now: { asked: ["one"], ms: SOON },
    });
  });

  it("goes out at once in Home's preview, whose refusal has the same one more try", async () => {
    provider.lag = 300;
    expect(await change(() => watch("two", false), undefined, false)).toMatchObject({
      before: { asked: ["two"], ended: "playing" },
      now: { asked: ["two refused", "two"], ended: "playing" },
    });
  });
});

describe("a playlist's channel", () => {
  const LINK = "https://lists.example/tv.m3u?token=list-token-1";
  let key = "key-1";

  type Status = keyof typeof STATUS;

  const STATUS = { broken: 503, limited: 429, refuses: 403, blocked: 451 } as const;

  /**
   * What its host answers a read with from now on: the playlist, a status, nothing, a web page, or a playlist
   * without the channel or with it for adults. "busy", it refuses while the connection counts.
   */
  let host: Status | "fine" | "offline" | "hangs" | "without" | "adults" | "page" | "busy" = "fine";

  /** Signs in with a playlist whose addresses carry `key` as it is when read; it holds "two". */
  async function signInToPlaylist() {
    const { playlistProvider } = await import("../src/playlist.ts");
    key = "key-1";
    host = "fine";
    provider.dead = [];

    const playlist = playlistProvider(
      { link: LINK },
      {
        userAgent: "test",
        fetch: async () => {
          provider.asked.push({ what: "read", refused: false });

          const busy = holds || Date.now() < provider.busyUntil;

          if (host === "offline") throw new TypeError("fetch failed");

          if (host === "hangs") return new Promise<Response>(() => {});

          if (host === "page") return new Response("<html>Sign in</html>");

          const status =
            host === "busy" && busy ? 403 : host in STATUS ? STATUS[host as Status] : 200;

          if (status !== 200) return new Response(null, { status });

          const group = host === "adults" ? "XXX Adults" : "News";
          const name = host === "without" ? "Other" : "Two";

          return new Response(
            `#EXTM3U\n#EXTINF:-1 group-title="${group}",${name}\nhttp://panel.example/${key}.m3u8\n`,
          );
        },
      },
    );

    const list = await playlist.liveCatalogue();
    sources.setSource("sub", {
      revision: ++revision,
      login: [LINK],
      secrets: { anywhere: [], words: [] },
      provider: playlist,
    });
    const { buildLibrary } = await import("../src/library.ts");

    const [channel] = buildLibrary([
      { subscriptionId: "sub", label: "Home", catalogue: list },
    ]).channels;

    return { playlist, channel: channel! };
  }

  /** Plays it, then again with `act` in between, and says what the second start cost. */
  const changeOnPlaylist = (act: (playlist: Provider) => void | Promise<void>, watching = true) =>
    both(async () => {
      const { playlist, channel } = await signInToPlaylist();
      account.playChannel(channel, "News", { watch: watching });
      await passes(5_000);
      expect(phase()).toBe("playing");
      await act(playlist);
      provider.asked = [];

      return costs(() => account.playChannel(channel, "News", { watch: watching }), 15_000);
    });

  it("goes out at once from its loaded address, with nothing read", async () => {
    expect(await changeOnPlaylist(() => {})).toEqual({
      before: { asked: ["key-1"], ended: "playing", ms: LATER },
      now: { asked: ["key-1"], ended: "playing", ms: SOON },
    });
  });

  it("waits before it reads the playlist for an address", async () => {
    const { before, now } = await changeOnPlaylist(async (playlist) => {
      // The link refused once: none of its loaded addresses counts until it is read again.
      host = "refuses";
      await expect(playlist.authenticate()).rejects.toThrow();
      host = "fine";
    });

    expect(now).toEqual(before);
    expect(now).toEqual({ asked: ["read", "key-1"], ended: "playing", ms: LATER });
  });

  it("reads the playlist again as its one more try, a second after its refusal", async () => {
    const { before, now } = await changeOnPlaylist(() => void (provider.lag = 300));
    expect(before.asked).toEqual(["key-1"]);
    expect(now).toEqual({ asked: ["key-1 refused", "read", "key-1"], ended: "playing", ms: AGAIN });
  });

  it.each([
    ["can't be read", "broken", 0],
    ["is asked too often", "limited", 0],
    ["can't be reached", "offline", 0],
    ["isn't answered", "hangs", 10_000],
  ] as const)("still plays its loaded address when that playlist %s", async (_, answer, more) => {
    const { before, now } = await changeOnPlaylist(() => {
      provider.lag = 300;
      host = answer;
    });

    expect(before).toEqual({ asked: ["key-1"], ended: "playing", ms: LATER });
    expect(now).toEqual({
      asked: ["key-1 refused", "read", "key-1"],
      ended: "playing",
      ms: AGAIN + more,
    });
  });

  it.each([
    ["refuses the link", "refuses", "Your provider refused this playlist link."],
    ["may not be read", "blocked", "451"],
    ["no longer lists it", "without", "This channel is no longer in the provider's list."],
    ["lists it for adults", "adults", "This channel is no longer in the provider's list."],
    ["is a web page", "page", "not with a playlist"],
  ] as const)("doesn't play it once the playlist %s", async (_, answer, why) => {
    const { now } = await changeOnPlaylist(() => {
      provider.lag = 300;
      host = answer;
    });

    expect(now).toMatchObject({ asked: ["key-1 refused", "read"], ended: "failed" });
    expect(owner.playbackState.get().phase).toMatchObject({ error: expect.stringContaining(why) });
  });

  it("isn't read before the provider had its whole second", async () => {
    const { now } = await changeOnPlaylist(() => {
      // Busy, it refuses its playlist too, and a refused link would end the start.
      Object.assign(provider, { lag: 1_000 });
      host = "busy";
    });

    expect(now).toEqual({ asked: ["key-1 refused", "read", "key-1"], ended: "playing", ms: AGAIN });
  });

  it.each([
    ["broken", ["key-1 refused", "read", "key-1 refused"]],
    ["refuses", ["key-1 refused", "read"]],
  ] as const)("ends with the same words when its playlist's host %s", async (answer, asked) => {
    const errors: unknown[] = [];

    const { before, now } = await changeOnPlaylist(() => {
      provider.dead = ["key-1"];
      host = answer;
      onTestFinished(
        owner.playbackState.subscribe(() => errors.push(owner.playbackState.get().phase)),
      );
    });

    expect(before).toMatchObject({ asked: ["key-1 refused", "read"], ended: "failed" });
    expect(now).toMatchObject({ asked, ended: "failed" });
    const said = errors.filter((each) => JSON.stringify(each).includes('"error"'));
    expect(new Set(said.map((each) => JSON.stringify(each))).size).toBe(1);
  });

  it.each([true, false])(
    "never tries a third time, nor reads twice, when every try is refused (Watch: %s)",
    async (watching) => {
      const { before, now } = await changeOnPlaylist(() => {
        key = "key-2";
        provider.dead = ["key-1", "key-2"];
      }, watching);

      const reread = ["key-1 refused", "read", "key-2 refused"];
      expect(before.asked).toEqual(watching ? reread : ["key-1 refused"]);
      expect(now.asked).toEqual(watching ? reread : ["key-1 refused", "key-1 refused"]);
      expect(now.ended).toBe("failed");
    },
  );
});

describe("a film", () => {
  it.each([0, 300, 900])("after a channel still waits, freeing %i ms late", async (lag) => {
    provider.lag = lag;
    const { before, now } = await change(() => void film());
    expect(now).toEqual(before);
    expect(now).toEqual({ asked: ["film"], ended: "playing", ms: LATER });
  });

  it.each([
    [0, ["two"]],
    [300, ["two refused", "two"]],
  ])("gives way to a channel at once, freeing %i ms late", async (lag, asked) => {
    provider.lag = lag;

    const { before, now } = await both(async () => {
      void film();
      await passes(5_000);
      provider.asked = [];

      return costs(() => watch("two"));
    });

    expect(before).toEqual({ ...two, ms: LATER });
    expect(now).toEqual({ ...two, asked, ms: lag ? AGAIN : SOON });
  });
});

describe("the provider's second stays", () => {
  it("just after launch", async () => {
    const { before, now } = await both(async () => {
      background.launchedAt = Date.now();

      return costs(() => watch("one"));
    });

    expect(now).toEqual(before);
    expect(now.ms).toBe(LATER);
  });

  it.each([
    ["a download's request", () => background.closes.set("sub", Date.now())],
    ["one nothing accounts for", () => void (background.unknownClose = Date.now())],
  ])("after %s ended", async (_, ended) => {
    const { before, now } = await change(async () => {
      ended();
      await watch("two");
    });

    expect(now).toEqual(before);
    expect(now).toEqual({ ...two, ms: LATER });
  });

  it("for a programme from catch-up", async () => {
    const start = Date.now() - 3_600_000;

    const { before, now } = await change(async () => {
      account.playChannel(await channelOf("two"), "News", {
        watch: true,
        programme: { start, stop: start + 1_800_000, title: "Earlier" },
      });
    });

    expect(now).toEqual(before);
    expect(now).toMatchObject({ asked: ["two"], ms: LATER });
  });

  it("for a TV, and after it a channel here goes out at once", async () => {
    provider.lag = 300;

    const { before, now } = await change(async () => {
      await owner.playOnTv({ id: "tv1", name: "Living Room TV", model: null });
      await passes(5_000);
      owner.playHere(false);
    });

    expect(before.asked).toEqual(["one", "one"]);
    expect(now.asked).toEqual(["one", "one refused", "one"]);
    expect(now.ended).toBe("playing");
  });
});

describe("before the one more try", () => {
  /** Refused at once, half a second before the provider's second ends. */
  async function refusedOnce() {
    provider.lag = 300;
    await app("now");
    await playing();
    await watch("two");
    await passes(500);
    expect(provider.asked).toEqual([{ what: "two", refused: true }]);
    expect(phase()).toBe("loading");
  }

  it.each([20, 500])("Pause after %i ms holds it, and Play goes on", async (ms) => {
    provider.lag = 300;
    await app("now");
    await playing();
    await watch("two");
    await passes(ms);
    owner.togglePause();
    await passes(10_000);
    expect(phase()).toBe("paused");
    owner.togglePause();
    expect(phase()).toBe("playing");
    expect(provider.asked).toHaveLength(2);
  });

  it("closing Watch leaves it paused", async () => {
    await refusedOnce();
    void owner.closeWatch();
    await passes(10_000);
    expect(phase()).toBe("paused");
    expect(provider.asked).toHaveLength(2);
  });

  it("Picture in Picture plays it", async () => {
    await refusedOnce();
    owner.pictureInPicture(true);
    await passes(10_000);
    expect(phase()).toBe("playing");
    expect(provider.asked).toHaveLength(2);
  });

  it.each([
    ["Stop", () => void owner.stop()],
    ["removing its provider", () => sources.dropSource("sub")],
    ["a changed password", () => signIn()],
  ])("%s ends it, and nothing more is asked", async (_, end) => {
    await refusedOnce();
    end();
    await passes(60_000);
    expect(phase()).toBe("idle");
    expect(provider.asked).toHaveLength(1);
  });
});
