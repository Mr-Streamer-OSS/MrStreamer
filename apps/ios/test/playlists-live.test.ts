import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Provider } from "@mrstreamer/core/provider";
import type { ObservedDetachResult } from "expo-video";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TvLink, TvStatus } from "../src/cast.ts";
// Installs the native guide stand-in a sign-in attaches to.
import "./native-guide.ts";
import { nativePlayer } from "./native-player.ts";

// A playlist's live channel plays the address its loaded list has. When that fails before it
// played, the playlist is read again, once in a start, and the channel plays the address it has
// now. The real playlist adapter, account owner and player run over a playlist host and a native
// player that record what they are asked.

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

/** A TV that takes any stream, records its address and says what the test has it say. */
const tv = {
  id: "tv1",
  name: "Living Room TV",
  model: null,
  says: (_status: TvStatus) => {},
};

vi.mock("../src/cast.ts", async (original) => ({
  ...(await original<typeof import("../src/cast.ts")>()),
  serveOnRelay: async (url: string) => ({
    address: url,
    contentType: "application/x-mpegURL",
    segments: "ts",
    revoke: async () => undefined,
  }),
  connectTv: async (): Promise<TvLink> => ({
    tv,
    volume: { get: () => null, subscribe: () => () => undefined },
    setVolume: () => undefined,
    load: async ({ address }, status) => {
      order.push(`tv ${address}`);
      tv.says = status;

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
const LINK = "https://lists.example/tv.m3u?token=list-token-1";
const OTHER_LINK = "https://lists.example/tv.m3u?token=list-token-2";

let account: typeof import("../src/account.ts");
let owner: typeof import("../src/playback.ts");
let sources: typeof import("../src/sources.ts");
let playlists: typeof import("../src/playlist.ts");
let port = nativePlayer();
let revision = 0;

/**
 * What happened, in order: `read` of the playlist, `play <address>`, `tv <address>`, and lease
 * moves.
 */
let order: string[] = [];

/** What the playlist host answers. */
const host = {
  /** The key its stream addresses carry from now on, as a provider that renews them writes it. */
  key: "key-1",
  qualities: ["FHD"] as readonly string[],
  group: "News",
  /** The one quality in a group for adults, whatever the others' group. */
  adultQuality: null as string | null,
  status: 200,
};

/** What the next read's answer waits for, once `holdsRead` holds it. */
let hold: Promise<void> | null = null;

const answer = async () => {
  order.push("read");

  const said =
    host.status === 200 ? new Response(list()) : new Response(null, { status: host.status });

  const held = hold;
  hold = null;
  await held;

  return said;
};

/** Holds the next read's answer, as the host has it when asked, until the returned call. */
function holdsRead() {
  let release!: () => void;
  hold = new Promise((resolve) => (release = resolve));

  return release;
}

const plays = () => order.filter((each) => each.startsWith("play "));
const reads = () => order.filter((each) => each === "read").length;
const address = (key: string, quality = "FHD") => `http://cdn.example/${key}/${quality}.m3u8`;

/** Each channel keeps a week of recordings, beside its stream. */
const list = () =>
  [
    '#EXTM3U catchup="append" catchup-days="7" catchup-source="?utc={utc}"',
    ...host.qualities.flatMap((quality) => [
      `#EXTINF:-1 group-title="${quality === host.adultQuality ? "XXX" : host.group}",NL | News ${quality}`,
      address(host.key, quality),
    ]),
    "",
  ].join("\n");

/** Runs `action`, then waits until it had another stream opened here or on the TV, or failed. */
async function follows(action: () => void) {
  const opened = () => order.filter((each) => /^(?:play|tv) /.test(each)).length;
  const before = opened();
  const was = phase();
  action();
  await vi.waitFor(() => {
    const now = phase();

    if (opened() === before && (now === was || now.kind !== "failed"))
      throw new Error("Nothing opened or failed yet");
  });
  await port.replaceObservedAsync.mock.results.at(-1)?.value;
}

/** Signs "sub" in with `link` and loads its list, as its rows then show it. */
async function signIn(link = LINK) {
  const provider = playlists.playlistProvider(
    { link },
    {
      userAgent: "test",
      fetch: answer,
    },
  );

  sources.setSource("sub", {
    revision: ++revision,
    login: [link],
    secrets: { anywhere: [], words: [] },
    provider,
  });
  const catalogue = await provider.liveCatalogue();
  const { buildLibrary } = await import("../src/library.ts");
  const [channel] = buildLibrary([{ subscriptionId: "sub", label: "Home", catalogue }]).channels;

  if (!channel) throw new Error("No channel");
  order = [];

  return { provider, channel };
}

/** Adds the playlist as the app does, its lists loaded, and answers its one channel. */
async function addPlaylist() {
  vi.stubGlobal("fetch", answer);
  await account.restore();
  await account.add({ server: LINK, username: "", password: "" });

  const channel = await vi.waitFor(() => {
    const now = account.currentCatalogue();
    const [found] = now.kind === "ready" ? now.library.byKey.values() : [];

    if (!found) throw new Error("No channel yet");

    return found;
  });

  order = [];

  return channel;
}

type Channel = Awaited<ReturnType<typeof signIn>>["channel"];

const watch = (channel: Channel, on = true) =>
  follows(() => account.playChannel(channel, "News", { watch: on }));

const again = () => follows(() => owner.retry());

const fails = (kind: "auth" | "missing" | "network" | "rate-limit" = "auth") =>
  follows(() => port.failure({ kind, evidence: null }));

/** Holds the next stream's release until the returned call, which `order` notes as "detached". */
function holdsRelease() {
  const stamp = port.identity();
  let detach!: (result: ObservedDetachResult) => void;
  port.detachObservedAsync.mockReturnValueOnce(new Promise((resolve) => (detach = resolve)));

  return () => {
    order.push("detached");
    detach({
      kind: "detached",
      ...stamp,
      localItemExcluded: true,
      appWorkDrained: true,
      providerDisconnect: "unobservable",
    });
  };
}

const phase = () => owner.playbackState.get().phase;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  native.sync = null;
  native.undeletable = null;
  rmSync(join(native.root, "documents"), { recursive: true, force: true });
  mkdirSync(join(native.root, "documents"));
  Object.assign(host, {
    key: "key-1",
    qualities: ["FHD"],
    group: "News",
    adultQuality: null,
    status: 200,
  });
  order = [];
  hold = null;
  revision = 0;
  port = nativePlayer(({ uri }) => void order.push(`play ${uri}`));
  owner = await import("../src/playback.ts");
  sources = await import("../src/sources.ts");
  playlists = await import("../src/playlist.ts");
  account = await import("../src/account.ts");
});

afterEach(async () => {
  owner.onAdmission(null);
  await owner.stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a playlist's live channel", () => {
  it("plays its loaded address with nothing read", async () => {
    const { channel } = await signIn();
    await watch(channel);
    port.state(true);
    expect(order).toEqual([`play ${address("key-1")}`]);
    expect(phase().kind).toBe("playing");
  });

  it.each(["auth", "missing", "network", "rate-limit"] as const)(
    "reads the playlist again once its loaded address fails with %s, and plays the new one",
    async (kind) => {
      const { channel } = await signIn();
      host.key = "key-2";
      await watch(channel);
      await fails(kind);
      expect(order).toEqual([`play ${address("key-1")}`, "read", `play ${address("key-2")}`]);
      port.state(true);
      expect(phase().kind).toBe("playing");
    },
  );

  it("reads it again when the loaded address shows nothing in time", async () => {
    const { channel } = await signIn();
    host.key = "key-2";
    await watch(channel);
    await follows(() => vi.advanceTimersByTime(20_000));
    expect(order).toEqual([`play ${address("key-1")}`, "read", `play ${address("key-2")}`]);
  });

  it("doesn't read a second time when the new address fails too, until the next start", async () => {
    const { channel } = await signIn();
    host.key = "key-2";
    await watch(channel);
    await fails();
    await fails();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads()).toBe(1);
    expect(plays()).toHaveLength(2);
    expect(phase().kind).toBe("failed");

    // Try again is a start of its own, and doesn't open what just failed first.
    host.key = "key-3";
    await again();
    expect(order.slice(3)).toEqual(["read", `play ${address("key-3")}`]);
  });

  it("reads once for all its streams, the next ones at the addresses it then has", async () => {
    host.qualities = ["FHD", "HD", "SD"];
    const { channel } = await signIn();
    host.key = "key-2";
    await watch(channel);

    for (let failed = 0; failed < 4; failed++) await fails("missing");
    expect(order).toEqual([
      `play ${address("key-1", "FHD")}`,
      "read",
      `play ${address("key-2", "FHD")}`,
      `play ${address("key-2", "HD")}`,
      `play ${address("key-2", "SD")}`,
    ]);
    expect(phase().kind).toBe("failed");
  });

  it.each([
    ["the playlist dropped the stream", { qualities: ["HD"], key: "key-2" }, "key-2"],
    ["the playlist can't be read", { status: 503 }, "key-1"],
  ] as const)("goes on to its next stream when %s", async (_, change, key) => {
    host.qualities = ["FHD", "HD"];
    const { channel } = await signIn();
    Object.assign(host, change);
    await watch(channel);
    await fails("missing");
    expect(order).toEqual([
      `play ${address("key-1", "FHD")}`,
      "read",
      `play ${address(key, "HD")}`,
    ]);
  });

  it("lets go of the failed stream and its connection before it reads and plays again", async () => {
    const { channel } = await signIn();
    host.key = "key-2";
    owner.onAdmission({
      acquire: async () => void order.push("acquire"),
      release: () => void order.push("release"),
    });
    await watch(channel);
    const release = holdsRelease();
    port.failure({ kind: "rate-limit", evidence: null });
    await follows(release);
    expect(order).toEqual([
      "acquire",
      `play ${address("key-1")}`,
      "detached",
      "release",
      "acquire",
      "read",
      `play ${address("key-2")}`,
    ]);
  });

  it("neither reads nor plays again once its login is replaced", async () => {
    const { channel } = await signIn();
    await watch(channel);
    const release = holdsRelease();
    port.failure({ kind: "auth", evidence: null });
    host.key = "key-2";
    const replaced = await signIn(OTHER_LINK);
    release();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(order).toEqual(["detached"]);

    // The next start has the new login's list, never the old one's address.
    await watch(replaced.channel);
    expect(order).toEqual(["detached", `play ${address("key-2")}`]);
  });

  it.each([
    ["as it is read", (provider: Provider) => provider.liveCatalogue()],
    ["as it is checked", (provider: Provider) => provider.authenticate()],
    ["as its guide is looked for", (provider: Provider) => provider.liveGuideRequest!()],
  ])("uses no loaded address once the link is refused %s, until it is read", async (_, ask) => {
    const { provider, channel } = await signIn();
    host.status = 403;
    await expect(ask(provider)).rejects.toMatchObject({ error: { kind: "incomplete-login" } });
    order = [];
    await watch(channel);
    expect(order).toEqual(["read"]);
    expect(phase()).toMatchObject({ kind: "failed", error: expect.stringContaining("refused") });
    Object.assign(host, { status: 200, key: "key-2" });
    await again();
    expect(order).toEqual(["read", "read", `play ${address("key-2")}`]);
  });

  it("uses no address of a read that began before the link was refused", async () => {
    const { provider, channel } = await signIn();
    const release = holdsRead();
    const slow = provider.liveCatalogue();
    await vi.waitFor(() => expect(reads()).toBe(1));
    host.status = 403;
    await expect(provider.authenticate()).rejects.toMatchObject({
      error: { kind: "incomplete-login" },
    });
    release();
    await expect(slow).rejects.toMatchObject({ error: { kind: "incomplete-login" } });
    order = [];
    await watch(channel);
    expect(order).toEqual(["read"]);
    expect(phase()).toMatchObject({ kind: "failed", error: expect.stringContaining("refused") });
  });

  it("reads afresh after a refusal, whose list an older read doesn't replace", async () => {
    const { provider, channel } = await signIn();
    const release = holdsRead();
    const slow = provider.liveCatalogue();
    await vi.waitFor(() => expect(reads()).toBe(1));
    host.status = 403;
    await expect(provider.authenticate()).rejects.toThrow();
    Object.assign(host, { status: 200, key: "key-2" });
    order = [];
    await watch(channel);
    expect(order).toEqual(["read", `play ${address("key-2")}`]);
    await owner.stop();
    release();
    await slow;
    order = [];
    await watch(channel);
    expect(order).toEqual([`play ${address("key-2")}`]);
  });

  it("answers a recording asked of an older read from the newer one", async () => {
    const { channel } = await signIn();

    const provider = playlists.playlistProvider(
      { link: LINK },
      { userAgent: "test", fetch: answer },
    );

    const start = Math.floor(Date.now() / 60_000) * 60_000 - 3_600_000;
    const release = holdsRead();
    const id = channel.variants[0]!.id;
    const recording = provider.archiveStream(id, { start, end: start + 1_800_000 });
    await vi.waitFor(() => expect(reads()).toBe(1));
    host.status = 403;
    await expect(provider.authenticate()).rejects.toThrow();
    Object.assign(host, { status: 200, key: "key-2" });
    const newer = await provider.liveCatalogue();
    release();
    expect((await recording).url).toBe(`${address("key-2")}?utc=${start / 1000}`);
    expect(provider.currentLiveCatalogue?.()).toBe(newer);
  });

  it("keeps showing the newer channels when a start's older read ends after them", async () => {
    const channel = await addPlaylist();
    const provider = sources.currentSource(channel.subscriptionId)!.provider;

    const refused = async () => {
      host.status = 403;
      await expect(provider.authenticate()).rejects.toThrow();
      host.status = 200;
    };

    const shown = () => {
      const [member] = account.members();

      return member?.live.kind === "ready" ? member.live.value.channels.length : null;
    };

    await refused();
    const release = holdsRead();
    order = [];
    const started = watch(channel);
    await vi.waitFor(() => expect(reads()).toBe(1));
    await refused();
    Object.assign(host, { key: "key-2", qualities: ["FHD", "HD"] });
    account.reloadChannels(channel.subscriptionId);
    await vi.waitFor(() => expect(shown()).toBe(2));
    release();
    await started;
    expect(plays()).toEqual([`play ${address("key-2")}`]);
    expect(shown()).toBe(2);
  });

  it.each([
    ["has the channel", ["FHD"]],
    ["dropped the channel", ["HD"]],
  ])("says the link was refused while a start read a list that %s", async (_, qualities) => {
    const { provider, channel } = await signIn();
    host.status = 403;
    await expect(provider.authenticate()).rejects.toThrow();
    Object.assign(host, { status: 200, qualities });
    const release = holdsRead();
    order = [];
    const started = watch(channel);
    await vi.waitFor(() => expect(reads()).toBe(1));
    host.status = 403;
    await expect(provider.authenticate()).rejects.toThrow();
    release();
    await started;
    expect(plays()).toEqual([]);
    expect(phase()).toMatchObject({ kind: "failed", error: expect.stringContaining("refused") });
  });

  it("says the link was refused after the read, when that read dropped the next stream", async () => {
    host.qualities = ["FHD", "HD"];
    const { provider, channel } = await signIn();
    Object.assign(host, { key: "key-2", qualities: ["FHD"] });
    await watch(channel);
    await fails();
    host.status = 403;
    await expect(provider.authenticate()).rejects.toThrow();
    await fails("missing");
    expect(plays()).toEqual([`play ${address("key-1")}`, `play ${address("key-2")}`]);
    expect(phase()).toMatchObject({ kind: "failed", error: expect.stringContaining("refused") });
  });

  it("isn't read again once it played, and Try again then reads it", async () => {
    const { channel } = await signIn();
    host.key = "key-2";
    await watch(channel);
    port.state(true);
    await fails();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(order).toEqual([`play ${address("key-1")}`]);
    expect(phase().kind).toBe("failed");
    await again();
    expect(order.slice(1)).toEqual(["read", `play ${address("key-2")}`]);
  });

  it("starts nothing by itself once the viewer paused it", async () => {
    const { channel } = await signIn();
    await watch(channel);
    owner.togglePause();
    await fails();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(order).toEqual([`play ${address("key-1")}`]);
  });

  it("isn't read by Home's preview, also after it failed in Watch, whose next start does", async () => {
    const { channel } = await signIn();
    host.key = "key-2";
    await watch(channel);
    owner.togglePause();
    await fails();
    await owner.stop();
    order = [];
    await watch(channel, false);
    await fails();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(order).toEqual([`play ${address("key-1")}`]);
    await owner.stop();
    order = [];
    await watch(channel);
    expect(order).toEqual(["read", `play ${address("key-2")}`]);
  });

  it.each([
    ["is still read straight away by Watch after it played in Home's preview", false],
    ["isn't read straight away once Watch opened on the preview it plays in", true],
  ])("%s", async (_, opened) => {
    const { channel } = await signIn();
    await watch(channel);
    port.state(true);
    await fails();
    await owner.stop();
    await watch(channel, false);
    port.state(true);
    expect(phase().kind).toBe("playing");

    if (opened) owner.openWatch();
    await owner.stop();
    host.key = "key-2";
    order = [];
    await watch(channel);
    expect(order).toEqual(
      opened ? [`play ${address("key-1")}`] : ["read", `play ${address("key-2")}`],
    );
  });

  it("isn't read straight away by Watch after only Home's preview failed", async () => {
    const { channel } = await signIn();
    await watch(channel, false);
    await fails();
    expect(phase().kind).toBe("failed");
    await owner.stop();
    order = [];
    await watch(channel);
    expect(order).toEqual([`play ${address("key-1")}`]);
  });

  it("isn't read by Play on TV after it failed here, nor here once the TV played it", async () => {
    const { channel } = await signIn();
    await watch(channel);
    port.state(true);
    await fails();
    order = [];
    await follows(() => void owner.playOnTv(tv));
    expect(order).toEqual([`tv ${address("key-1")}`]);
    tv.says({ state: "playing", time: 1, duration: null });
    expect(phase().kind).toBe("playing");
    await follows(() => owner.playHere());
    expect(order).toEqual([`tv ${address("key-1")}`, `play ${address("key-1")}`]);
  });

  it("plays a recording from its loaded list, though its stream failed and its link is refused", async () => {
    const { provider, channel } = await signIn();
    await watch(channel);
    port.state(true);
    await fails();
    host.status = 403;
    await expect(provider.authenticate()).rejects.toMatchObject({
      error: { kind: "incomplete-login" },
    });
    order = [];
    const start = Math.floor(Date.now() / 60_000) * 60_000 - 3_600_000;
    const programme = { start, stop: start + 1_800_000, title: "Morning" };
    await follows(() => account.playChannel(channel, "News", { watch: true, programme }));
    expect(order).toEqual([`play ${address("key-1")}?utc=${start / 1000}`]);
  });

  it("says why its playlist can't be read, not that a later stream is missing", async () => {
    host.qualities = ["FHD", "HD"];
    const { provider, channel } = await signIn();
    await watch(channel);
    port.state(true);
    owner.togglePause();
    await fails();
    host.status = 403;
    await expect(provider.authenticate()).rejects.toMatchObject({
      error: { kind: "incomplete-login" },
    });
    host.status = 503;
    order = [];
    await again();
    expect(order).toEqual(["read"]);
    expect(phase()).toMatchObject({ kind: "failed", error: expect.stringContaining("503") });
  });

  it("says why its playlist can't be read when only the failed stream still has an address", async () => {
    host.qualities = ["FHD", "HD"];
    const { channel } = await signIn();
    Object.assign(host, { key: "key-2", qualities: ["FHD"] });
    await watch(channel);
    await fails();
    await fails("missing");
    expect(order).toEqual([`play ${address("key-1")}`, "read", `play ${address("key-2")}`]);
    expect(phase().kind).toBe("failed");
    host.status = 503;
    order = [];
    await again();
    expect(order).toEqual(["read"]);
    expect(phase()).toMatchObject({ kind: "failed", error: expect.stringContaining("503") });
  });

  it("plays none of a channel that is for adults once the playlist is read again", async () => {
    host.qualities = ["FHD", "HD"];
    const channel = await addPlaylist();
    Object.assign(host, { key: "key-2", group: "XXX" });
    await watch(channel);
    await fails();
    expect(phase().kind).toBe("failed");
    expect(order).toEqual([`play ${address("key-1")}`, "read"]);

    // Nor on a later start, as a row drawn before still asks.
    account.playChannel(channel, "News", { watch: true });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(plays()).toEqual([`play ${address("key-1")}`]);
  });

  it.each([
    ["the channel", { group: "XXX" }],
    ["one of its streams", { adultQuality: "HD" }],
  ])("plays nothing once a read of the movies alone finds %s is for adults", async (_, moved) => {
    host.qualities = ["FHD", "HD"];
    const channel = await addPlaylist();
    Object.assign(host, { key: "key-2", ...moved });
    account.reloadTitles(channel.subscriptionId);
    await vi.waitFor(() => {
      const [member] = account.members();

      if (reads() !== 1 || member?.titles.kind !== "ready") throw new Error("Not read yet");
    });
    expect(account.currentCatalogue()).toMatchObject({ kind: "ready" });
    order = [];
    await watch(channel);
    expect(phase().kind).toBe("failed");
    const start = Math.floor(Date.now() / 60_000) * 60_000 - 3_600_000;
    const programme = { start, stop: start + 1_800_000, title: "Morning" };
    await follows(() => account.playChannel(channel, "News", { watch: true, programme }));
    expect(phase().kind).toBe("failed");
    expect(plays()).toEqual([]);
  });
});
