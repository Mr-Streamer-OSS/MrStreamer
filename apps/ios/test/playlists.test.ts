import { keychain } from "./keychain.ts";
import { memoryFiles } from "./memory-files.ts";
import { nativePlayer } from "./native-player.ts";
// Installs the native guide stand-in a removal and a mapping forget through.
import { guideFixture } from "./native-guide.ts";
import { kindOf } from "@mrstreamer/core/ondemand/catalogue";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Locale } from "@mrstreamer/contracts/language";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// M3U playlists as subscriptions: added by their link beside Xtream accounts, mapped group by
// group into Live, Movies and Series, and kept so builds before playlists still read the file.
// The app's own owners run over Documents and a Keychain kept in memory across launches; a
// playlist host and one of the desktop tests' fake Xtream panels answer over HTTP.

const memory = vi.hoisted(() => ({
  files: new Map<string, string>(),
  keychain: new Map<string, string>(),
  full: new Set<string>(),
  /** Paths whose deletion the disk refuses while they start with this. */
  undeletable: null as string | null,
}));

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.2.0" } } }));

vi.mock("expo-video", () => ({ createVideoPlayer: () => nativePlayer(() => {}) }));

vi.mock("expo-file-system", () => {
  const files = memoryFiles(memory);

  class File extends files.File {
    override delete() {
      if (memory.undeletable && this.path.startsWith(memory.undeletable))
        throw new Error("The disk refused");
      super.delete();
    }
  }

  return { ...files, File };
});

vi.mock("expo-secure-store", () => keychain(() => memory.keychain));

vi.mock("../src/telemetry/index.ts", () => ({ noteAction: () => {} }));

/** The token every playlist link carries, which must reach no file. */
const TOKEN = "s3cr3t-t0k3n";

interface Host {
  /** The link to add, with its token. */
  readonly link: (path?: string) => string;
  readonly origin: string;
  /** What the playlist lists from now on, as lines after #EXTM3U. */
  serve(lines: readonly string[]): void;
  /** Answers every request with this status from now on, or as it should with null. */
  fail(status: number | null): void;
  close(): Promise<void>;
}

async function startHost(): Promise<Host> {
  let lines: readonly string[] = [];
  let failing: number | null = null;

  const server: Server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://host");

    if (failing !== null) return response.writeHead(failing).end();

    if (pathname === "/page.html") return response.writeHead(200).end("<!doctype html><p>Hi</p>");

    if (!pathname.endsWith(".m3u")) return response.writeHead(404).end();
    response.writeHead(200).end(["#EXTM3U", ...lines, ""].join("\n"));
  });

  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    link: (path = "/list.m3u") => `${origin}${path}?token=${TOKEN}`,
    origin,
    serve(next) {
      lines = next;
    },
    fail(status) {
      failing = status;
    },
    close: () => new Promise((closed) => server.close(() => closed())),
  };
}

/** A playlist with Live channels, films, a DASH film no player here plays, and episodes. */
const MIXED = (origin: string) => [
  '#EXTINF:-1 tvg-id="one.news" group-title="News",News One',
  `${origin}/live/one.ts?token=${TOKEN}`,
  '#EXTINF:-1 tvg-id="two.news" group-title="News",News Two',
  `${origin}/live/two.ts?token=${TOKEN}`,
  '#EXTINF:-1 group-title="Films",Harbour Lights (2019)',
  `${origin}/films/harbour.mp4?token=${TOKEN}`,
  '#EXTINF:-1 group-title="Films",Only In Dash',
  `${origin}/films/dash.mpd?token=${TOKEN}`,
  '#EXTINF:-1 group-title="Shows",Tidewater S01E01',
  `${origin}/shows/t101.mkv?token=${TOKEN}`,
  '#EXTINF:-1 group-title="Shows",Tidewater S01E02',
  `${origin}/shows/t102.mkv?token=${TOKEN}`,
  '#EXTINF:-1 group-title="Shows",Tidewater Behind the Scenes',
  `${origin}/shows/extra.mkv?token=${TOKEN}`,
];

interface FakeProvider {
  readonly url: string;
  close(): Promise<void>;
}

/** The panel is typed by Node's own lib, which the app's tsconfig leaves out: imported by name. */
const FAKE_PROVIDER = "../../desktop/test/fake-provider.ts";

const { startFakeProvider } = (await import(FAKE_PROVIDER)) as {
  startFakeProvider(options: {
    readonly username: string;
    readonly password: string;
    readonly channels: number;
    readonly titles: number;
  }): Promise<FakeProvider>;
};

let host: Host;
let panel: FakeProvider;

beforeAll(async () => {
  [host, panel] = await Promise.all([
    startHost(),
    startFakeProvider({ username: "one", password: "one+Pw@1", channels: 4, titles: 2 }),
  ]);
});

afterAll(async () => {
  await Promise.all([host.close(), panel.close()]);
});

beforeEach(() => {
  memory.files.clear();
  memory.keychain.clear();
  memory.full.clear();
  memory.undeletable = null;
  host.fail(null);
  host.serve(MIXED(host.origin));
});

/** Resolves once `ready` holds; fails the test when it doesn't within a few seconds. */
async function until(ready: () => boolean, what: string) {
  for (let waited = 0; !ready(); waited += 10) {
    if (waited > 8_000) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

/** The app as a launch starts it: fresh modules over the same Documents and Keychain. */
async function launch() {
  vi.resetModules();
  const titles = await import("../src/titles.ts");
  const account = await import("../src/account.ts");
  await account.restore();

  return { ...titles, ...account };
}

type App = Awaited<ReturnType<typeof launch>>;

const PLAYLIST = { username: "", password: "" };
const ids = (app: App) => app.members().map((member) => member.entry.id);
const member = (app: App, id: string) => app.members().find((each) => each.entry.id === id);

const channelNames = (app: App) => {
  const now = app.currentCatalogue();

  return now.kind === "ready"
    ? [...new Set(now.library.byKey.values())].map((each) => each.title)
    : [];
};

const titleNames = (app: App, kind: "movie" | "series") => {
  const lists = app.titleLists();

  return lists.kind === "ready" ? kindOf(lists.index, kind).titles.map((each) => each.name) : [];
};

const signedIn = (app: App) => app.members().every((each) => each.live.kind === "ready");
const registry = () => JSON.parse(memory.files.get("/documents/subscriptions.json") ?? "null");

const modes = (report: Awaited<ReturnType<App["playlistReport"]>>) =>
  Object.fromEntries(report.groups.map((group) => [group.name, group.mode]));

describe("a playlist subscription", () => {
  it("is added by its link, which only the Keychain keeps, and shows its channels after a relaunch", async () => {
    const app = await launch();
    const id = await app.add({ server: host.link(), ...PLAYLIST });

    if (!id) throw new Error("Not added");
    await until(() => channelNames(app).length === 6, "the playlist's channels");
    expect(member(app, id)).toMatchObject({ label: "127.0.0.1", account: { state: "active" } });
    expect(memory.keychain.get(`s.${id}`)).toBe(host.link());
    // Builds before playlists read `subscriptions`, which holds Xtream accounts only.
    expect(registry()).toMatchObject({
      subscriptions: [],
      playlists: [{ id, kind: "m3u", server: host.origin, name: null, position: 0 }],
    });
    await until(
      () => [...memory.files.keys()].some((path) => path.includes(`${id}.live`)),
      "the saved channels",
    );

    for (const [path, text] of memory.files) expect(text, path).not.toContain(TOKEN);

    const again = await launch();
    expect(ids(again)).toEqual([id]);
    await until(() => channelNames(again).includes("News One"), "the channels after a relaunch");
  });

  it("refuses an address that answers with something else, saving nothing", async () => {
    const app = await launch();
    await expect(app.add({ server: host.link("/page.html"), ...PLAYLIST })).rejects.toMatchObject({
      error: { kind: "incomplete-login" },
    });
    expect(registry()).toMatchObject({ subscriptions: [] });
    expect(registry().playlists).toBeUndefined();
    expect(memory.keychain.has("index") ? JSON.parse(memory.keychain.get("index")!) : []).toEqual(
      [],
    );
  });

  it("says when the host no longer serves the link, saving nothing", async () => {
    const app = await launch();
    host.fail(403);
    await expect(app.add({ server: host.link(), ...PLAYLIST })).rejects.toMatchObject({
      error: {
        kind: "incomplete-login",
        detail: expect.stringContaining("refused this playlist link"),
      },
    });
    expect(registry().playlists).toBeUndefined();
  });

  it("keeps its place among Xtream accounts through a relaunch", async () => {
    const app = await launch();
    const playlist = await app.add({ server: host.link(), ...PLAYLIST, name: "Shared list" });
    const xtream = await app.add({ server: panel.url, username: "one", password: "one+Pw@1" });
    expect(ids(await launch())).toEqual([playlist, xtream]);
    expect(registry().subscriptions.map((each: { id: string }) => each.id)).toEqual([xtream]);
  });

  it("reads a file an older build rewrote, keeping what a later build wrote", async () => {
    const app = await launch();
    const playlist = await app.add({ server: host.link(), ...PLAYLIST });
    const xtream = await app.add({ server: panel.url, username: "one", password: "one+Pw@1" });
    // An older build removed the Xtream account, carrying the fields it doesn't know as they
    // were; a later build saved a playlist this one can't read.
    const later = { id: "m3u-later", kind: "m3u", server: host.origin, key: "m3u:0", position: 9 };
    const file = registry();
    memory.files.set(
      "/documents/subscriptions.json",
      JSON.stringify({
        ...file,
        subscriptions: [],
        retired: [file.subscriptions[0]],
        playlists: [...file.playlists, { ...later, mapping: { version: 2, groups: [] } }],
      }),
    );
    const again = await launch();
    expect(ids(again)).toEqual([playlist]);
    // Adding the Xtream account again takes its id back, and the later entry is written back.
    await again.add({ server: panel.url, username: "one", password: "one+Pw@1" });
    expect(ids(again)).toEqual([playlist, xtream]);
    expect(registry().playlists).toContainEqual(expect.objectContaining({ id: "m3u-later" }));
  });

  it("keeps every secret of its link out of the saved lists", async () => {
    const link = `${host.origin}/list.m3u?user=viewer-7&pass=${TOKEN}&token=second-0ne`;
    host.serve([
      `#EXTINF:-1 tvg-logo="${host.origin}/logo.png?pass=${TOKEN}" group-title="News",News One`,
      `${host.origin}/live/one.ts`,
      `#EXTINF:-1 tvg-logo="${host.origin}/logo.png?k=second-0ne" group-title="News",News Two`,
      `${host.origin}/live/two.ts`,
      // A stream address where its name goes shows and saves as none.
      `#EXTINF:-1 group-title="News",${host.origin}/live/three.ts?pass=${TOKEN}`,
      `${host.origin}/live/three.ts`,
    ]);
    const app = await launch();
    const id = await app.add({ server: link, ...PLAYLIST });
    await until(() => channelNames(app).length === 3, "the channels");
    expect(channelNames(app)[2]).toBe("[address]");
    await until(
      () => [...memory.files.keys()].some((path) => path.includes(`${id}.live`)),
      "the saved channels",
    );

    for (const [path, text] of memory.files) {
      if (path.startsWith("/documents/subscriptions") || path.includes(".live"))
        for (const secret of [TOKEN, "second-0ne", "viewer-7"])
          expect(text, path).not.toContain(secret);
    }
  });

  it("saves lists that name a short user only inside another word, not standing alone or in artwork", async () => {
    host.serve([
      `#EXTINF:-1 tvg-logo="${host.origin}/logo.png?u=tv" group-title="News",RTV10 News`,
      `${host.origin}/live/one.ts`,
    ]);
    const app = await launch();
    const id = (await app.add({ server: `${host.link()}&user=tv`, ...PLAYLIST }))!;
    await until(
      () => memory.files.get(`/cache/catalogues/${id}.live.json`) !== undefined,
      "the saved channels",
    );
    const live = memory.files.get(`/cache/catalogues/${id}.live.json`)!;
    expect(live).toContain("RTV10 News");
    expect(live).not.toContain("u=tv");
  });

  it("keeps a user long enough to be a token out of saved artwork, within a longer text too", async () => {
    const user = "a8f3c0d2e7b14a6c55aa99";
    host.serve([
      `#EXTINF:-1 tvg-logo="${host.origin}/p/x${user}y.png" group-title="News",News One`,
      `${host.origin}/live/one.ts`,
    ]);
    const app = await launch();
    const id = (await app.add({ server: `${host.origin}/list.m3u?user=${user}`, ...PLAYLIST }))!;
    await until(
      () => memory.files.get(`/cache/catalogues/${id}.live.json`) !== undefined,
      "the saved channels",
    );
    expect(memory.files.get(`/cache/catalogues/${id}.live.json`)).not.toContain(user);
  });

  it("keeps a token under a name of its own, and a secret encoded as the link has it, out of saved lists", async () => {
    // A long value under a name the app doesn't know is taken for a token; `output=ts` is a setting.
    const signature = "f3a9c0d2e7b14a6c55";
    const link = `${host.origin}/list.m3u?signature=${signature}&output=ts&token=Ab%2F12-canary`;
    host.serve([
      `#EXTINF:-1 tvg-logo="${host.origin}/logo.png?sig=${signature}" group-title="News",News One`,
      `${host.origin}/live/one.ts`,
      `#EXTINF:-1 tvg-logo="${host.origin}/ts/logo.png" group-title="News",News Two`,
      `${host.origin}/live/two.ts`,
      '#EXTINF:-1 group-title="Films",Harbour Lights',
      `${host.origin}/films/harbour.mp4`,
    ]);
    const app = await launch();
    const id = (await app.add({ server: link, ...PLAYLIST }))!;
    await until(
      () => memory.files.get(`/cache/catalogues/${id}.live.json`) !== undefined,
      "the saved channels",
    );
    const live = memory.files.get(`/cache/catalogues/${id}.live.json`)!;
    expect(live).toContain(`${host.origin}/ts/logo.png`);
    expect(live).not.toContain(signature);

    // A channel whose id is the token as the link encodes it leaves Live unsaved.
    host.serve([
      '#EXTINF:-1 tvg-id="Ab%2F12-canary" group-title="News",News One',
      `${host.origin}/live/one.ts`,
      '#EXTINF:-1 group-title="Films",Harbour Lights',
      `${host.origin}/films/harbour.mp4`,
    ]);
    await app.mapPlaylist(id, groupId(await app.playlistReport(id), "Films"), "movie");
    await until(
      () => memory.files.get(`/cache/catalogues/${id}.titles.json`)?.includes("Harbour") === true,
      "the saved films",
    );
    await new Promise((settled) => setTimeout(settled, 200));
    expect(channelNames(app)).toEqual(["News One"]);

    for (const [path, text] of memory.files)
      for (const secret of [signature, "Ab%2F12", "Ab/12"])
        expect(text, path).not.toContain(secret);
  });

  it("keeps a short value under a name of its own out of saved artwork and ids, however it is spelled", async () => {
    // `sig` is no name the app knows, so its value may be a token however short; `output` and
    // `type` are a panel's settings.
    const sig = "short-sig";
    const link = `${host.origin}/list.m3u?sig=${sig}&output=ts&type=m3u_plus`;
    const setting = `${host.origin}/ts/logo.png?output=ts&type=m3u_plus`;
    const proxied = `${host.origin}/art?u=${encodeURIComponent(`${host.origin}/a.png?s=short%2Dsig`)}`;
    host.serve([
      `#EXTINF:-1 tvg-logo="${host.origin}/logo.png?sig=${sig}" group-title="News",News One`,
      `${host.origin}/live/one.ts`,
      `#EXTINF:-1 tvg-logo="${host.origin}/${sig}/logo.png" group-title="News",News Two`,
      `${host.origin}/live/two.ts`,
      `#EXTINF:-1 tvg-logo="${proxied}" group-title="News",News Three`,
      `${host.origin}/live/three.ts`,
      `#EXTINF:-1 tvg-logo="${setting}" group-title="News",News Four`,
      `${host.origin}/live/four.ts`,
      `#EXTINF:-1 tvg-logo="${host.origin}/logo.png?k=guest%7C${sig}" group-title="News",News Five`,
      `${host.origin}/live/five.ts`,
      '#EXTINF:-1 group-title="Films",Harbour Lights',
      `${host.origin}/films/harbour.mp4`,
    ]);
    const app = await launch();
    const id = (await app.add({ server: link, ...PLAYLIST }))!;
    await until(
      () => memory.files.get(`/cache/catalogues/${id}.live.json`) !== undefined,
      "the saved channels",
    );
    const live = memory.files.get(`/cache/catalogues/${id}.live.json`)!;
    expect(live).toContain(setting);
    expect(live).not.toContain("short");

    // A channel whose id holds the value, joined to another as an address part, leaves Live unsaved.
    host.serve([
      `#EXTINF:-1 tvg-id="cdn%2F${sig}%2Fone" group-title="News",News One`,
      `${host.origin}/live/one.ts`,
      '#EXTINF:-1 group-title="Films",Harbour Lights',
      `${host.origin}/films/harbour.mp4`,
    ]);
    await app.mapPlaylist(id, groupId(await app.playlistReport(id), "Films"), "movie");
    await until(
      () => memory.files.get(`/cache/catalogues/${id}.titles.json`)?.includes("Harbour") === true,
      "the saved film",
    );
    await new Promise((settled) => setTimeout(settled, 200));
    expect(channelNames(app)).toEqual(["News One"]);

    for (const [path, text] of memory.files) expect(text, path).not.toContain("short");
  });

  it("saves neither the films nor the details of a film whose name holds a short value of its link", async () => {
    host.serve([
      '#EXTINF:-1 group-title="Films",Harbour Lights',
      `${host.origin}/films/harbour.mp4`,
      '#EXTINF:-1 group-title="Films",Night short-sig',
      `${host.origin}/films/night.mp4`,
    ]);
    const app = await launch();
    const id = (await app.add({ server: `${host.origin}/list.m3u?sig=short-sig`, ...PLAYLIST }))!;
    await app.mapPlaylist(id, groupId(await app.playlistReport(id), "Films"), "movie");
    await until(() => titleNames(app, "movie").length === 2, "the films");
    const lists = app.titleLists();

    if (lists.kind !== "ready") throw new Error("No films");

    // Details are written in the order opened, one at a time: Harbour Lights' come last.
    for (const name of ["Night short-sig", "Harbour Lights"])
      await app.detailsOf(kindOf(lists.index, "movie").titles.find((each) => each.name === name)!);

    // The memory disk keeps a details record as the bytes written.
    const text = (value: string | Uint8Array) =>
      value instanceof Uint8Array ? new TextDecoder().decode(value) : String(value);

    const details = () =>
      [...memory.files].flatMap(([path, value]) =>
        path.startsWith("/cache/details/") ? [text(value)] : [],
      );

    await until(() => details().some((each) => each.includes("Harbour")), "the saved details");
    await new Promise((settled) => setTimeout(settled, 200));
    expect(details()).toHaveLength(1);
    expect(memory.files.has(`/cache/catalogues/${id}.titles.json`)).toBe(false);

    for (const [path, value] of memory.files) expect(text(value), path).not.toContain("short");
  });

  it("keeps a path token and its Base64 form out of saved lists, and replaces an older copy holding them", async () => {
    const pathToken = "tok-7f3kQ9";
    const b64Token = Buffer.from(`http://cdn.example/live/${pathToken}/1.ts`).toString("base64");
    const link = `${host.origin}/playlist/${pathToken}/channels.m3u`;
    host.serve([
      `#EXTINF:-1 tvg-logo="${host.origin}/${pathToken}/logo.png" group-title="News",News One`,
      `${host.origin}/live/one.ts`,
      `#EXTINF:-1 tvg-logo="${host.origin}/logo.png?d=${b64Token}" group-title="News",News Two`,
      `${host.origin}/live/two.ts`,
      `#EXTINF:-1 tvg-logo="${host.origin}/public/logo.png" group-title="News",News Three`,
      `${host.origin}/live/three.ts`,
    ]);
    const app = await launch();
    const id = (await app.add({ server: link, ...PLAYLIST }))!;
    const cachePath = `/cache/catalogues/${id}.live.json`;
    await until(() => memory.files.get(cachePath) !== undefined, "the saved channels");
    const saved = memory.files.get(cachePath)!;
    expect(saved).toContain(`${host.origin}/public/logo.png`);
    expect(saved).not.toContain(pathToken);
    expect(saved).not.toContain(b64Token);

    // Simulate an older version 1 saved copy on disk that still holds the path token in a logoUrl.
    const older = JSON.parse(saved);
    older.version = 1;
    older.catalogue.channels[0].logoUrl = `${host.origin}/${pathToken}/logo.png`;
    memory.files.set(cachePath, JSON.stringify(older));

    const again = await launch();
    await until(() => channelNames(again).length === 3, "reloaded channels");
    await until(
      () =>
        memory.files.get(cachePath) !== undefined &&
        !memory.files.get(cachePath)!.includes(pathToken) &&
        JSON.parse(memory.files.get(cachePath)!).version === 2,
      "replaced copy without path token",
    );

    // Channel text carrying the path token leaves the list unsaved.
    host.serve([`#EXTINF:-1 group-title="News",VIP ${pathToken}`, `${host.origin}/live/one.ts`]);
    memory.files.delete(cachePath);
    const third = await launch();
    await until(() => channelNames(third).includes(`VIP ${pathToken}`), "loaded channels");
    await new Promise((settled) => setTimeout(settled, 200));
    expect(memory.files.has(cachePath)).toBe(false);
  });

  it("still saves an ordinary public playlist and reloads it from cache", async () => {
    host.serve([
      `#EXTINF:-1 tvg-logo="${host.origin}/logos/bbc.png" group-title="News",BBC One HD`,
      `${host.origin}/live/one.ts`,
    ]);
    const app = await launch();

    const id = (await app.add({
      server: `${host.origin}/iptv/countries/be.m3u`,
      ...PLAYLIST,
    }))!;

    const cachePath = `/cache/catalogues/${id}.live.json`;
    await until(() => memory.files.get(cachePath) !== undefined, "saved public playlist");
    expect(memory.files.get(cachePath)).toContain("BBC One HD");

    host.fail(503);
    const again = await launch();
    await until(() => channelNames(again).includes("BBC One"), "reloaded from cache");
  });

  it("stays the same subscription with a new link, added again, or removed and added back", async () => {
    const app = await launch();
    const id = await app.add({ server: host.link(), ...PLAYLIST });
    const moved = host.link("/moved.m3u");
    await app.update(id!, { password: moved });
    expect(memory.keychain.get(`s.${id}`)).toBe(moved);
    // It goes by its new link now: adding that link again finds it, the old one is another.
    await expect(app.add({ server: moved, ...PLAYLIST, name: "Again" })).resolves.toBe(id);
    expect(ids(app)).toEqual([id]);
    const other = await app.add({ server: host.link(), ...PLAYLIST });
    expect(other).not.toBe(id);
    await expect(app.update(other!, { password: moved })).rejects.toMatchObject({
      error: { kind: "incomplete-login" },
    });
    await app.remove(other!, { keepHistory: false });
    // A login in the link makes it an Xtream panel's: another subscription, not this one's link.
    await expect(
      app.update(id!, { password: `${host.origin}/get.php?username=a&password=b` }),
    ).rejects.toMatchObject({ error: { kind: "incomplete-login" } });

    // A new link the registry can't take leaves the link it had, under the fingerprint it had.
    memory.full.add("subscriptions.json");
    await expect(app.update(id!, { password: host.link("/third.m3u") })).rejects.toThrow();
    memory.full.clear();
    expect(memory.keychain.get(`s.${id}`)).toBe(moved);

    await app.remove(id!, { keepHistory: true });
    expect(ids(app)).toEqual([]);
    await expect(app.add({ server: moved, ...PLAYLIST })).resolves.toBe(id);
  });

  it("goes by the link the Keychain holds when the app stopped while saving a new one", async () => {
    const app = await launch();
    const id = (await app.add({ server: host.link(), ...PLAYLIST }))!;
    // Stopped after the Keychain took the new link, before the registry did.
    const moved = host.link("/moved.m3u");
    memory.keychain.set(`s.${id}`, moved);
    const again = await launch();
    await until(() => channelNames(again).length === 6, "the channels after a relaunch");
    await expect(again.add({ server: moved, ...PLAYLIST })).resolves.toBe(id);
    expect(ids(again)).toEqual([id]);
    const other = await again.add({ server: host.link(), ...PLAYLIST });
    expect(other).not.toBe(id);
  });

  it("keeps the link it went by at launch when another playlist has the Keychain's, or the registry refuses it", async () => {
    const app = await launch();
    const id = (await app.add({ server: host.link(), ...PLAYLIST }))!;
    const other = (await app.add({ server: host.link("/other.m3u"), ...PLAYLIST }))!;
    const saved = registry().playlists;
    // Stopped after the Keychain took a new link another playlist goes by.
    memory.keychain.set(`s.${id}`, host.link("/other.m3u"));
    let again = await launch();
    await until(() => signedIn(again), "both signed in after a relaunch");
    expect(registry().playlists).toEqual(saved);
    // Stopped after the Keychain took a new link the registry can't take at launch.
    memory.keychain.set(`s.${id}`, host.link());
    memory.keychain.set(`s.${other}`, host.link("/third.m3u"));
    memory.full.add("subscriptions.json");
    again = await launch();
    await until(() => signedIn(again), "both signed in after a relaunch");
    memory.full.clear();
    expect(registry().playlists).toEqual(saved);
    expect(ids(again)).toEqual([id, other]);
  });

  it("keeps the channels it showed when a reload fails, and loads them on Try again", async () => {
    const app = await launch();
    const id = await app.add({ server: host.link(), ...PLAYLIST });
    await until(() => channelNames(app).length === 6, "the channels");
    host.fail(503);
    app.reloadChannels(id!);
    await until(() => member(app, id!)?.live.kind === "failed", "the failed reload");
    expect(member(app, id!)?.live).toMatchObject({
      error: { kind: "provider-error", status: 503 },
    });
    expect(channelNames(app)).toHaveLength(6);
    host.fail(null);
    app.retryChannels();
    await until(() => member(app, id!)?.live.kind === "ready", "the channels again");
  });

  it("keeps its channels and their open guide programmes through a reload that lists the same", async () => {
    const host$ = globalThis as { expo?: { modules?: { Guide?: unknown } } };
    const before = host$.expo!.modules!.Guide;
    const { native, control } = guideFixture();
    host$.expo!.modules!.Guide = native;

    try {
      const adding = await launch();
      const { guide: addingGuide } = await import("../src/guide.ts");
      const id = (await adding.add({ server: host.link(), ...PLAYLIST }))!;
      await until(
        () => memory.files.has(`/cache/catalogues/${id}.live.json`),
        "the saved channels",
      );
      // This playlist names no guide, so the first launch's own guide check forgets its guide in
      // the shared native store. Seeding the saved guide before that check ends would lose it.
      await until(() => {
        const { availability, activity } = addingGuide.status(id);

        return availability === "none" && activity === "idle";
      }, "the first launch's guide check");
      // A guide saved before this launch, which then shows the saved channels.
      const now = Date.now();
      control.activations.set(id, {
        lease: "saved",
        generation: { id: "db", fetchedAt: now, until: now + 86400_000 },
      });
      const app = await launch();
      const { guide } = await import("../src/guide.ts");
      await until(() => channelNames(app).length === 6, "the saved channels");
      control.query = async () => ({
        kind: "ok",
        value: {
          guideId: "one.news",
          rows: [{ start: now - 60_000, stop: now + 60_000, title: "Morning", description: "" }],
          more: false,
        },
      });
      const shown = app.currentCatalogue();

      if (shown.kind !== "ready") throw new Error("No channels");
      const key = shown.library.channels.find((each) => each.title === "News One")!.key;
      const from = new Date(now).setHours(0, 0, 0, 0);
      const day = { from, until: new Date(from).setDate(new Date(from).getDate() + 1) };
      const [open] = (await guide.schedule(key, day)).programmes;
      const read = guide.withdrawn(key, day.from);

      const loaded = (app: App) => {
        const live = member(app, id)?.live;

        return live?.kind === "ready" ? live.fetchedAt : null;
      };

      const first = loaded(app);
      app.reloadChannels(id);
      await until(() => (loaded(app) ?? 0) > (first ?? 0), "the same channels again");
      expect((app.currentCatalogue() as typeof shown).library).toBe(shown.library);
      expect(guide.withdrawn(key, day.from)).toBe(read);
      expect(await guide.programme(open!.detail)).toMatchObject({ title: "Morning" });

      host.serve([
        ...MIXED(host.origin),
        '#EXTINF:-1 group-title="News",News Three',
        `${host.origin}/live/three.ts`,
      ]);
      app.reloadChannels(id);
      await until(() => channelNames(app).length === 7, "the changed channels");
      expect(guide.withdrawn(key, day.from)).not.toBe(read);
      expect(await guide.programme(open!.detail)).toBeNull();
    } finally {
      host$.expo!.modules!.Guide = before;
    }
  });
});

describe("mapping a playlist's groups", () => {
  it("imports the groups picked as movies and series, and says what stays out and why", async () => {
    const app = await launch();
    const id = (await app.add({ server: host.link(), ...PLAYLIST }))!;
    await until(() => channelNames(app).length === 6, "the channels");
    // Until a first pick everything is Live.
    expect(modes(await app.playlistReport(id))).toEqual({
      News: "live",
      Films: "live",
      Shows: "live",
    });

    await app.mapPlaylist(id, groupId(await app.playlistReport(id), "Films"), "movie");
    await app.mapPlaylist(id, groupId(await app.playlistReport(id), "Shows"), "series");
    await until(() => titleNames(app, "series").length === 1, "the mapped series");
    expect(titleNames(app, "movie")).toEqual(["Harbour Lights (2019)"]);
    expect(titleNames(app, "series")).toEqual(["Tidewater"]);
    await until(() => channelNames(app).length === 2, "Live without the mapped groups");

    const report = await app.playlistReport(id);
    expect(modes(report)).toEqual({ News: "live", Films: "movie", Shows: "series" });
    expect(report.status).toMatchObject({ live: 2, movies: 1, series: 1, episodes: 2, omitted: 2 });
    expect(report.omissions).toEqual([
      { name: "Only In Dash", groups: ["Films"], reason: "unsupported-address" },
      { name: "Tidewater Behind the Scenes", groups: ["Shows"], reason: "invalid-episode" },
    ]);
    expect(JSON.stringify(report)).not.toContain(host.origin);

    // The mapping stays; a group added since waits for a pick, its entries out meanwhile.
    host.serve([
      ...MIXED(host.origin),
      '#EXTINF:-1 group-title="Kids",Paper Boats',
      `${host.origin}/kids/boats.mp4`,
    ]);
    const again = await launch();
    await until(() => titleNames(again, "movie").length === 1, "the films after a relaunch");
    const later = await again.playlistReport(id);
    expect(modes(later)).toEqual({ News: "live", Films: "movie", Shows: "series", Kids: null });
    expect(later.omissions).toContainEqual({
      name: "Paper Boats",
      groups: ["Kids"],
      reason: "unmapped",
    });
  });

  it("keeps its picks when removed with its history and added back", async () => {
    const app = await launch();
    const id = (await app.add({ server: host.link(), ...PLAYLIST }))!;
    await app.mapPlaylist(id, groupId(await app.playlistReport(id), "Films"), "movie");
    await until(() => titleNames(app, "movie").length === 1, "the mapped films");
    await app.remove(id, { keepHistory: true });

    const again = await launch();
    await expect(again.add({ server: host.link(), ...PLAYLIST })).resolves.toBe(id);
    await until(() => titleNames(again, "movie").length === 1, "the films without a new pick");
    expect(modes(await again.playlistReport(id))).toMatchObject({ Films: "movie" });
  });

  it("skips a group, and gives it back to Live", async () => {
    const app = await launch();
    const id = (await app.add({ server: host.link(), ...PLAYLIST }))!;
    await until(() => channelNames(app).length === 6, "the channels");
    await app.mapPlaylist(id, groupId(await app.playlistReport(id), "Shows"), "skip");
    await until(() => channelNames(app).length === 3, "Live without the skipped group");
    expect((await app.playlistReport(id)).omissions).toContainEqual({
      name: "Tidewater S01E01",
      groups: ["Shows"],
      reason: "skip",
    });
    await app.mapPlaylist(id, groupId(await app.playlistReport(id), "Shows"), "live");
    await until(() => channelNames(app).includes("Tidewater S01E01"), "the group back in Live");
    expect(titleNames(app, "series")).toEqual([]);
  });

  it("keeps every secret of its link out of the saved movie lists", async () => {
    const link = `${host.origin}/list.m3u?user=viewer-7&pass=${TOKEN}&token=second-0ne`;
    host.serve([
      `#EXTINF:-1 tvg-logo="${host.origin}/second-0ne/poster.jpg" group-title="Films",Harbour Lights`,
      `${host.origin}/films/harbour.mp4?pass=${TOKEN}`,
      `#EXTINF:-1 tvg-logo="${host.origin}/art/${encodeURIComponent(TOKEN)}.jpg" group-title="Films",Night Ferry`,
      `${host.origin}/films/ferry.mp4`,
    ]);
    const app = await launch();
    const id = (await app.add({ server: link, ...PLAYLIST }))!;
    await app.mapPlaylist(id, groupId(await app.playlistReport(id), "Films"), "movie");
    await until(() => titleNames(app, "movie").length === 2, "the films");
    await until(
      () => [...memory.files.keys()].some((path) => path.includes(`${id}.titles`)),
      "the saved films",
    );

    for (const [path, text] of memory.files)
      for (const secret of [TOKEN, "second-0ne", "viewer-7"])
        expect(text, path).not.toContain(secret);
  });

  it("shows the lists saved under its mapping at a launch offline", async () => {
    const app = await launch();
    const id = (await app.add({ server: host.link(), ...PLAYLIST }))!;
    await app.mapPlaylist(id, groupId(await app.playlistReport(id), "Films"), "movie");
    await until(() => memory.files.has(`/cache/catalogues/${id}.titles.json`), "the saved films");
    host.fail(503);
    const again = await launch();
    await until(() => titleNames(again, "movie").length === 1, "the saved films offline");
  });

  it("keeps its saved lists for a launch offline when the mapping can't be written", async () => {
    const app = await launch();
    const id = (await app.add({ server: host.link(), ...PLAYLIST }))!;
    await until(() => memory.files.has(`/cache/catalogues/${id}.live.json`), "the saved channels");
    const link = memory.keychain.get(`s.${id}`)!;
    memory.keychain.delete(`s.${id}`);
    memory.full.add("subscriptions.json");
    await expect(
      app.mapPlaylist(id, groupId(await app.playlistReport(id), "Shows"), "skip"),
    ).rejects.toThrow();
    memory.full.clear();
    expect(registry().playlists[0].mapping).toBeUndefined();
    expect(member(app, id)).toMatchObject({ needsSecret: false });
    expect(channelNames(app)).toHaveLength(6);

    memory.keychain.set(`s.${id}`, link);
    host.fail(503);
    const again = await launch();
    await until(() => channelNames(again).length === 6, "the saved channels offline");
  });

  it("never shows lists saved under the mapping before, though the disk refused their deletion", async () => {
    const app = await launch();
    const id = (await app.add({ server: host.link(), ...PLAYLIST }))!;
    await until(() => memory.files.has(`/cache/catalogues/${id}.live.json`), "the saved channels");
    memory.undeletable = "/cache/";
    host.fail(503);
    await app.mapPlaylist(id, groupId(await app.playlistReport(id), "Shows"), "skip");
    expect(registry().playlists[0].mapping).toBeDefined();
    await until(() => member(app, id)?.live.kind === "failed", "the failed reload");
    expect(memory.files.has(`/cache/catalogues/${id}.live.json`)).toBe(true);

    const again = await launch();
    await until(() => member(again, id)?.live.kind === "failed", "the reload offline");
    expect(channelNames(again)).toEqual([]);
  });

  it("refuses a group the playlist no longer lists, changing nothing", async () => {
    const app = await launch();
    const id = (await app.add({ server: host.link(), ...PLAYLIST }))!;
    await expect(app.mapPlaylist(id, "0".repeat(64), "movie")).rejects.toMatchObject({
      error: { kind: "unexpected" },
    });
    expect(registry().playlists[0].mapping).toBeUndefined();
  });
});

describe("a playlist's guide", () => {
  /**
   * The adapter over `link` whose playlist names `guide`, which redirects to `moved` when given,
   * and every address it asked.
   */
  async function guideOf(link: string, guide: string, moved?: string) {
    const asked: string[] = [];
    const { playlistProvider } = await import("../src/playlist.ts");

    const provider = playlistProvider(
      { link },
      {
        userAgent: "test",
        fetch: async (input) => {
          const url = String(input);
          asked.push(url);

          return moved && url === guide
            ? new Response(null, { status: 302, headers: { location: moved } })
            : new Response(`#EXTM3U x-tvg-url="${guide}"\n`);
        },
      },
    );

    return { provider, asked };
  }

  it("is not asked over http with the login of an https link", async () => {
    const guide = `http://guide.example/guide.xml?token=${TOKEN}`;
    const { provider, asked } = await guideOf(`https://tv.example/list.m3u?token=${TOKEN}`, guide);
    await expect(provider.liveGuideRequest!()).rejects.toMatchObject({
      error: { kind: "unreachable", server: "https://tv.example" },
    });
    await expect(provider.liveGuide!()).rejects.toMatchObject({ error: { kind: "unreachable" } });
    expect(asked.some((each) => each.startsWith("http://guide.example"))).toBe(false);
  });

  it("is not followed over http with the login of an https link it redirects to", async () => {
    const guide = "http://guide.example/start.xml";
    const moved = `http://guide.example/guide.xml?token=${TOKEN}`;
    const link = `https://tv.example/list.m3u?token=${TOKEN}`;
    const { provider, asked } = await guideOf(link, guide, moved);
    await expect(provider.liveGuide!()).rejects.toThrow();

    // The native reader closes each redirect for the app to check before it asks the next.
    const request = await provider.liveGuideRequest!();

    if (request.kind !== "request") throw new Error("No guide");
    const { native } = guideFixture();
    native.prepare = async (_lease, _job, url) => {
      asked.push(url);

      return { kind: "ok", value: { kind: "redirect", location: moved } };
    };

    const { ingest } = await import("@mrstreamer/mobile/guide/native");
    const { playlistSecrets } = await import("../src/playlist.ts");
    await expect(
      ingest(
        native,
        "lease",
        "job",
        request,
        { login: [...playlistSecrets(link), link] },
        0,
        () => true,
      ),
    ).resolves.toEqual({ kind: "failed", error: "redirect" });
    expect(asked).toContain(guide);
    expect(asked).not.toContain(moved);
  });

  it("is asked where it is when it holds no login, or the link is http too", async () => {
    for (const [link, guide] of [
      [`https://tv.example/list.m3u?token=${TOKEN}`, "http://guide.example/guide.xml"],
      [
        `http://tv.example/list.m3u?token=${TOKEN}`,
        `http://guide.example/guide.xml?token=${TOKEN}`,
      ],
    ] as const) {
      const { provider } = await guideOf(link, guide);
      await expect(provider.liveGuideRequest!()).resolves.toMatchObject({
        kind: "request",
        url: guide,
      });
    }
  });
});

describe("what of an https link stays off http", () => {
  /** The adapter over `link` on a host that names `guide` and sends `from` on to `to`. */
  async function hostOf(link: string, guide: string, from = "", to = "") {
    const { playlistProvider } = await import("../src/playlist.ts");
    const asked: string[] = [];

    const provider = playlistProvider(
      { link },
      {
        userAgent: "test",
        fetch: async (input) => {
          const url = String(input);
          asked.push(url);

          return url === from
            ? new Response(null, { status: 302, headers: { location: to } })
            : new Response(`#EXTM3U x-tvg-url="${guide}"\n`);
        },
      },
    );

    return { provider, asked };
  }

  it.each([
    ["with a broken percent escape", "p%40ss%zz", "p@ss%zz"],
    ["encoded twice", "p%2540ss", "p%40ss"],
    ["with a percent sign of its own", "100%25sure", "100%sure"],
    ["ending in a bare percent sign", "p%40ss100%", "p@ss100%"],
  ])("counts a password %s as the login, in its lists and guide", async (_, written, password) => {
    const { playlistSecrets } = await import("../src/playlist.ts");
    const link = `https://viewer:${written}@tv.example/list.m3u`;
    const sent = encodeURIComponent(password);
    const moved = `http://cdn.example/list.m3u?k=${sent}`;
    expect(playlistSecrets(link)).toContain(password);
    const { provider, asked } = await hostOf(link, "", link, moved);
    await expect(provider.liveCatalogue()).rejects.toMatchObject({
      error: { kind: "unreachable" },
    });
    expect(asked).toEqual([link]);
    const named = await hostOf(link, `http://guide.example/guide.xml?k=${sent}`);
    await expect(named.provider.liveGuideRequest!()).rejects.toMatchObject({
      error: { kind: "unreachable" },
    });
  });

  it.each([
    ["with a login", `https://tv.example/get.php?token=${TOKEN}&type=m3u_plus&output=ts`],
    ["with none", "https://tv.example/list.m3u?type=m3u_plus&output=ts"],
  ])("asks an http guide that names the type and output of a link %s", async (_, link) => {
    const guide = "http://guide.example/guide.xml?type=m3u_plus&output=ts";
    const { provider, asked } = await hostOf(link, guide);
    await expect(provider.liveGuideRequest!()).resolves.toMatchObject({ url: guide });
    await expect(provider.liveGuide!()).resolves.toMatchObject({ kind: "document" });
    expect(asked.at(-1)).toBe(guide);
  });

  it("asks no http guide that holds a long unknown value within a longer text", async () => {
    const link = "https://tv.example/list.m3u?sig=0123456789abcdef";
    const guide = "http://guide.example/x0123456789abcdefx.xml";
    const { provider } = await hostOf(link, guide);
    await expect(provider.liveGuideRequest!()).rejects.toMatchObject({
      error: { kind: "unreachable" },
    });

    // Nor one its guide's address redirects to.
    const start = "http://guide.example/start.xml";
    const moving = await hostOf(link, start, start, guide);
    await expect(moving.provider.liveGuide!()).rejects.toThrow();
    expect(moving.asked).not.toContain(guide);
  });

  it("holds a short unknown value to a whole one, as before", async () => {
    const link = "https://tv.example/list.m3u?sig=abc123";
    const within = "http://guide.example/xabc123x.xml";
    const { provider } = await hostOf(link, within);
    await expect(provider.liveGuideRequest!()).resolves.toMatchObject({ url: within });
    const whole = await hostOf(link, "http://guide.example/guide.xml?k=abc123");
    await expect(whole.provider.liveGuideRequest!()).rejects.toMatchObject({
      error: { kind: "unreachable" },
    });
  });
});

describe("why a playlist didn't load, in the interface language", () => {
  const link = `https://tv.example/list.m3u?token=${TOKEN}`;

  /** What a screen's headline and a message say of what `ask` gets from a host's `answer`. */
  async function said(
    answer: () => Response,
    language: Locale,
    ask: "liveCatalogue" | "authenticate" = "liveCatalogue",
  ) {
    const { playlistProvider } = await import("../src/playlist.ts");
    const { appError, describeError, failureOf } = await import("../src/errors.ts");
    const { setLanguage } = await import("@mrstreamer/core/i18n");
    const provider = playlistProvider({ link }, { userAgent: "test", fetch: async () => answer() });
    const error = appError(await provider[ask]().catch((cause: unknown) => cause));
    setLanguage({ locale: language, formats: language });

    try {
      return { ...failureOf(error, link), message: describeError(error) };
    } finally {
      setLanguage({ locale: "en-US", formats: "en-US" });
    }
  }

  const REFUSED = () => new Response(null, { status: 403 });
  const PAGE = () => new Response("<!doctype html><p>Hi</p>");

  const LARGE = () =>
    new Response("#EXTM3U\n", { headers: { "content-length": String(65 * 1024 * 1024) } });

  const LONG = () => new Response("#EXTM3U\n" + "#EXTINF:-1,A\nhttp://a/1\n".repeat(100_001));

  it.each([
    [
      "en-US",
      "Your provider refused this playlist link. Check it, or get a new one from your provider.",
      "The address answered, but not with a playlist.",
      "This playlist is larger than 64 MB, more than iPhone reads.",
      "This playlist has more than 100,000 entries, more than iPhone reads.",
    ],
    [
      "nl-NL",
      "Je provider heeft deze afspeellijstlink geweigerd. Controleer de link of vraag je provider om een nieuwe.",
      "Het adres antwoordde, maar niet met een afspeellijst.",
      "Deze afspeellijst is groter dan 64 MB, meer dan de iPhone kan lezen.",
      "Deze afspeellijst bevat meer dan 100.000 items, meer dan de iPhone kan lezen.",
    ],
    [
      "fr-FR",
      "Votre fournisseur a refusé ce lien de playlist. Vérifiez-le ou demandez-lui-en un nouveau.",
      "L'adresse a répondu, mais pas avec une playlist.",
      "Cette playlist dépasse 64 Mo, plus que ce que l’iPhone peut lire.",
      "Cette playlist contient plus de 100\u00a0000 entrées, plus que ce que l’iPhone peut lire.",
    ],
    [
      "de-DE",
      "Dein Anbieter hat diesen Playlist-Link abgelehnt. Prüfe ihn oder lass dir von deinem Anbieter einen neuen geben.",
      "Die Adresse hat geantwortet, aber nicht mit einer Playlist.",
      "Diese Playlist ist größer als 64 MB, mehr als das iPhone lesen kann.",
      "Diese Playlist hat mehr als 100.000 Einträge, mehr als das iPhone lesen kann.",
    ],
    [
      "es-ES",
      "Tu proveedor rechazó este enlace de lista. Compruébalo o pídele uno nuevo.",
      "La dirección respondió, pero no con una lista.",
      "Esta lista supera los 64 MB, más de lo que el iPhone puede leer.",
      "Esta lista tiene más de 100.000 entradas, más de lo que el iPhone puede leer.",
    ],
  ] as const)("says it in %s", async (language, refused, page, large, long) => {
    for (const [answer, reason] of [
      [REFUSED, refused],
      [PAGE, page],
      [LARGE, large],
      [LONG, long],
    ] as const) {
      expect(await said(answer, language)).toEqual({
        headline: reason,
        advice: null,
        message: reason,
      });
    }
  });

  it.each([
    ["en-US", "This address isn't a playlist. A server address needs a username and password."],
    [
      "nl-NL",
      "Dit adres is geen afspeellijst. Een serveradres heeft een gebruikersnaam en wachtwoord nodig.",
    ],
    [
      "fr-FR",
      "Cette adresse n'est pas une playlist. Une adresse de serveur nécessite un nom d'utilisateur et un mot de passe.",
    ],
    [
      "de-DE",
      "Diese Adresse ist keine Playlist. Eine Serveradresse braucht Benutzername und Passwort.",
    ],
    [
      "es-ES",
      "Esta dirección no es una lista. Una dirección de servidor necesita usuario y contraseña.",
    ],
  ] as const)(
    "says in %s that an address being added isn't a playlist",
    async (language, reason) => {
      expect(await said(PAGE, language, "authenticate")).toEqual({
        headline: reason,
        advice: null,
        message: reason,
      });
    },
  );

  it("still says a host that didn't answer can't be reached", async () => {
    const down = () => {
      throw new TypeError("Network request failed");
    };

    expect(await said(down, "en-US")).toMatchObject({ headline: "Couldn't reach tv.example" });
  });
});

describe("shared playlist reads", () => {
  const encoder = new TextEncoder();
  const link = `https://tv.example/list.m3u?token=${TOKEN}`;

  const entries = (names: readonly string[]) =>
    names.map((name) => `#EXTINF:-1,${name}\nhttps://example.test/${name}`).join("\n") + "\n";

  // React Native's Response constructor accepts no stream. Supply the body as a fetch would.
  function streamed(body: ReadableStream<Uint8Array>): Response {
    return Object.defineProperty(new Response(null), "body", { value: body });
  }

  /**
   * A playlist host whose responses trickle in piece by piece so a test can cancel mid-read and
   * see whether the provider stopped the fetch; aborting its signal fails its body.
   */
  async function slowHost() {
    const { playlistProvider } = await import("../src/playlist.ts");
    const requests: { signal: AbortSignal; send(text: string): void; end(): void }[] = [];

    const fetch: typeof globalThis.fetch = async (_url, init = {}) => {
      const signal = init.signal ?? new AbortController().signal;
      let body!: ReadableStreamDefaultController<Uint8Array>;

      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => void (body = controller),
      });

      signal.addEventListener("abort", () => body.error(signal.reason), { once: true });

      requests.push({
        signal,
        send: (text) => body.enqueue(encoder.encode(text)),
        end: () => body.close(),
      });

      return streamed(stream);
    };

    return { requests, provider: playlistProvider({ link }, { userAgent: "test", fetch }) };
  }

  it("does not start a read for a caller whose signal already aborted", async () => {
    const { requests, provider } = await slowHost();
    const signal = AbortSignal.abort(new Error("cancelled"));
    await expect(provider.liveCatalogue(signal)).rejects.toBe(signal.reason);
    expect(requests).toHaveLength(0);
  });

  it("stops a read once every caller has given up, and reads afresh for the next caller", async () => {
    const { requests, provider } = await slowHost();
    const first = new AbortController();
    const second = new AbortController();
    const abandonedFirst = provider.liveCatalogue(first.signal);
    const abandonedSecond = provider.onDemandCatalogue(second.signal);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    requests[0]!.send("#EXTM3U\n" + entries(["early"]));

    // Leaving while another caller still waits keeps the shared download running.
    first.abort();
    await expect(abandonedFirst).rejects.toBe(first.signal.reason);
    expect(requests[0]!.signal.aborted).toBe(false);

    // Once the last caller leaves, the download stops and a retry starts fresh while it unwinds.
    second.abort();
    const next = provider.liveCatalogue();
    await expect(abandonedSecond).rejects.toBe(second.signal.reason);
    await vi.waitFor(() => expect(requests[0]!.signal.aborted).toBe(true));

    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests[1]!.send("#EXTM3U\n" + entries(["early", "late"]));
    // While the fresh read runs, another caller still shares it instead of starting a third.
    const joining = provider.onDemandCatalogue();
    requests[1]!.end();
    const loaded = await next;
    expect(loaded.channels.map((channel) => channel.name)).toEqual(["early", "late"]);
    expect(requests).toHaveLength(2);
    await joining;
    const late = loaded.channels.find((channel) => channel.name === "late")!;
    await expect(provider.liveStream(late.id)).resolves.toMatchObject({
      url: "https://example.test/late",
    });
    expect(requests).toHaveLength(2);
  });

  it.each([undefined, new AbortController().signal])(
    "keeps a read going for the caller still waiting with signal %s when another gives up",
    async (signal) => {
      const { requests, provider } = await slowHost();
      const leaving = new AbortController();
      const abandoned = provider.liveCatalogue(leaving.signal);
      const staying = provider.onDemandCatalogue(signal);
      await vi.waitFor(() => expect(requests).toHaveLength(1));

      leaving.abort();
      await expect(abandoned).rejects.toBe(leaving.signal.reason);
      expect(requests[0]!.signal.aborted).toBe(false);
      requests[0]!.send("#EXTM3U\n" + entries(["only"]));
      requests[0]!.end();
      await staying;

      expect(requests).toHaveLength(1);
      expect(
        (await provider.playlistImport!()).live.channels.map((channel) => channel.name),
      ).toEqual(["only"]);
      expect(requests).toHaveLength(1);
    },
  );

  it("retains the previous cache when the last caller leaves after response EOF", async () => {
    const { requests, provider } = await slowHost();
    const initial = provider.liveCatalogue();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    requests[0]!.send("#EXTM3U\n" + entries(["kept"]));
    requests[0]!.end();
    const kept = (await initial).channels[0]!;

    const leaving = new AbortController();
    const abandoned = provider.liveCatalogue(leaving.signal);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests[1]!.send("#EXTM3U\n" + entries(["abandoned"]));
    // Let the reader consume the body chunk and park on the next read before EOF arrives.
    await new Promise<void>((resolve) => setImmediate(resolve));
    requests[1]!.end();
    leaving.abort();
    await expect(abandoned).rejects.toBe(leaving.signal.reason);
    // Let buffered bytes and EOF finish processing before observing the cache.
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect((await provider.playlistImport!()).live.channels.map((channel) => channel.name)).toEqual(
      ["kept"],
    );
    await expect(provider.liveStream(kept.id)).resolves.toMatchObject({
      url: "https://example.test/kept",
    });
    expect(requests).toHaveLength(2);

    const next = provider.liveCatalogue();
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    requests[2]!.send("#EXTM3U\n" + entries(["fresh"]));
    requests[2]!.end();
    expect((await next).channels.map((channel) => channel.name)).toEqual(["fresh"]);
  });

  it("keeps nothing of a read whose last caller leaves between the body's end and its import", async () => {
    const { playlistProvider } = await import("../src/playlist.ts");
    const leaving = new AbortController();
    let onLetGo = () => {};

    const provider = playlistProvider(
      { link },
      {
        userAgent: "test",
        fetch: async () => {
          const body = new Response("#EXTM3U\n" + entries(["only"])).body!;
          const reader = body.getReader();
          // The reader is let go of once the text is read whole, past its last look at the signal.
          reader.cancel = async () => onLetGo();

          return streamed(Object.assign(body, { getReader: () => reader }));
        },
      },
    );

    const kept = await provider.liveCatalogue();
    onLetGo = () => leaving.abort();
    const abandoned = await provider.liveCatalogue(leaving.signal).catch((cause) => cause);
    expect(leaving.signal.aborted).toBe(true);
    expect(abandoned).toBe(leaving.signal.reason);
    // Let the abandoned read finish before observing the cache.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(provider.currentLiveCatalogue!()).toBe(kept);
  });

  /** The adapter over a host whose answers wait: each request takes the next one given. */
  async function heldHost() {
    const { playlistProvider } = await import("../src/playlist.ts");
    const asked: ((response: Response) => void)[] = [];

    const provider = playlistProvider(
      { link },
      { userAgent: "test", fetch: () => new Promise((answer) => asked.push(answer)) },
    );

    /** Starts `ask` and hands back its answer to give, once its request is out. */
    async function start<T>(ask: () => Promise<T>) {
      const before = asked.length;
      const result = ask();
      await vi.waitFor(() => expect(asked).toHaveLength(before + 1));

      return { result, answer: asked[before]! };
    }

    async function refuse() {
      const check = await start(() => provider.authenticate());
      check.answer(new Response(null, { status: 403 }));
      await expect(check.result).rejects.toMatchObject({ error: { kind: "incomplete-login" } });
    }

    return { provider, start, refuse };
  }

  it("says the link was refused when a read begun before that fails after it", async () => {
    const { provider, start, refuse } = await heldHost();
    const older = await start(() => provider.liveCatalogue());
    await refuse();
    older.answer(new Response(null, { status: 503 }));
    await expect(older.result).rejects.toMatchObject({ error: { kind: "incomplete-login" } });
  });

  it("answers the newer read when one begun before a refusal fails after it", async () => {
    const { provider, start, refuse } = await heldHost();
    const older = await start(() => provider.liveCatalogue());
    await refuse();
    const newer = await start(() => provider.liveCatalogue());
    newer.answer(new Response("#EXTM3U\n" + entries(["newer"])));
    const channels = await newer.result;
    older.answer(new Response(null, { status: 503 }));
    await expect(older.result).resolves.toBe(channels);
  });

  it("says the link was refused before anything was read, until a read begun after it", async () => {
    const { provider, start, refuse } = await heldHost();
    expect(provider.currentLiveRefusal!()).toBeUndefined();
    await refuse();
    expect(provider.currentLiveRefusal!()).toMatchObject({ error: { kind: "incomplete-login" } });
    const read = await start(() => provider.liveCatalogue());
    read.answer(new Response("#EXTM3U\n" + entries(["only"])));
    await read.result;
    expect(provider.currentLiveRefusal!()).toBeUndefined();
  });

  it("counts no refusal that comes after its caller gave up, nor starts a newer read again", async () => {
    const { provider, start } = await heldHost();
    const leaving = new AbortController();
    const check = await start(() => provider.authenticate(leaving.signal));
    const read = await start(() => provider.liveCatalogue());
    leaving.abort();
    check.answer(new Response(null, { status: 403 }));
    await expect(check.result).rejects.toBe(leaving.signal.reason);
    expect(provider.currentLiveRefusal!()).toBeUndefined();

    // The read under way is still the one a new caller joins: a second would never be answered.
    const joining = provider.liveCatalogue();
    read.answer(new Response("#EXTM3U\n" + entries(["only"])));
    expect(await joining).toBe(await read.result);
  });

  it("cancels a header read mid-stream without reporting it as a non-playlist", async () => {
    const { playlistProvider } = await import("../src/playlist.ts");
    let reading = false;
    let cancelled = false;
    let requestSignal: AbortSignal | undefined;

    const provider = playlistProvider(
      { link },
      {
        userAgent: "test",
        fetch: async (_url, init = {}) => {
          requestSignal = init.signal ?? undefined;

          // Intentionally ignore init.signal on the stream to exercise reader cancellation too.
          return streamed(
            new ReadableStream<Uint8Array>({
              pull: () => {
                reading = true;
              },
              cancel: () => {
                cancelled = true;
              },
            }),
          );
        },
      },
    );

    const leaving = new AbortController();
    const checking = provider.authenticate(leaving.signal);
    await vi.waitFor(() => expect(reading).toBe(true));
    leaving.abort();
    await expect(checking).rejects.toBe(leaving.signal.reason);
    expect(requestSignal?.aborted).toBe(true);
    expect(cancelled).toBe(true);
  });
});

function groupId(report: Awaited<ReturnType<App["playlistReport"]>>, name: string): string {
  const found = report.groups.find((group) => group.name === name);

  if (!found) throw new Error(`No group ${name}`);

  return found.group;
}
