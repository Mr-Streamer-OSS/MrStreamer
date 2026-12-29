import { type as arkType } from "arktype";
import { JsonValue } from "../../../packages/contracts/src/json-value.ts";
import type { Json } from "@mrstreamer/contracts/json";
import { keychain } from "./keychain.ts";
import type { SeriesDetails, Title, TitleDetails } from "@mrstreamer/contracts/ondemand";
import { ownedId } from "@mrstreamer/contracts/subscription";
import { kindOf } from "@mrstreamer/core/ondemand/catalogue";
import type { EpisodeRef } from "@mrstreamer/core/viewing/service";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

/** A parsed JSON object whose fields stay as stored. */
const JsonRecord = arkType({ "[string]": JsonValue });

// Title and season details a launch shows from the phone: titles.ts and the records it saves in
// Caches/details, over real files (`native-files.ts`). The desktop tests' fake Xtream panel and
// fake TMDB answer over HTTP; a panel's details can be held or rewritten on their way, as a slow
// provider or one that sends other text would. The Keychain is kept in memory across launches,
// which re-import the app's modules as a relaunch starts them.

const memory = vi.hoisted(() => ({
  keychain: new Map<string, string>(),
  /** Passwords the Keychain has stored but whose write it hasn't answered yet. */
  heldSecrets: [] as Array<() => void>,
  holdSecrets: false,
  /**
   * How the Keychain answers a subscription password's write: refused before storing it, stored
   * then refused, or refused with the item lost. Null: it stores it.
   */
  secretFailure: null as null | "before" | "after" | "lost",
  /** Each request to a panel: its `action`, or "login" for the login check. */
  requests: [] as string[],
  /** Channel, movie and series list requests held until a test lets them through. */
  heldLists: [] as Array<() => void>,
  holdLists: false,
  /** Details requests held until a test lets them through. */
  heldDetails: [] as Array<() => void>,
  holdDetails: false,
  /** Changes a details answer on its way to the app. */
  details: null as
    null | ((body: Record<string, Json | undefined>) => Record<string, Json | undefined>),
  /** Passwords a panel takes for its own, as one whose password was changed. */
  aliases: [] as Array<readonly [alias: string, password: string]>,
  /** Details requests whose address holds this answer 503, as for a login the panel refuses. */
  failing: null as string | null,
  /** TMDB's address: its requests pass untouched. */
  tmdb: "",
  translated: [] as Array<{ path: string; language: string; details: boolean }>,
  holdTranslated: false,
  heldTranslated: [] as Array<() => void>,
  /** Hold about responses individually across source replacement and language A-B-A. */
  holdAboutResponses: false,
  heldAboutResponses: [] as Array<() => void>,
  /** TMDB says it doesn't know the titles whose details it is asked for. */
  unknownAbout: false,
  /** Each address the player was given, in order. */
  played: [] as string[],
}));

vi.mock("expo-file-system", () => import("./native-files.ts"));

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.1.0" } } }));

vi.mock("expo-video", async () => {
  const { nativePlayer } = await import("./native-player.ts");

  return {
    createVideoPlayer: () =>
      nativePlayer(({ uri }) => {
        memory.played.push(uri);
      }),
  };
});

vi.mock("expo-router", () => ({ router: { push: () => undefined, navigate: () => undefined } }));

vi.mock("expo-secure-store", () => ({
  ...keychain(() => memory.keychain),
  setItemAsync: async (key: string, value: string) => {
    const failure = key.startsWith("s.") ? memory.secretFailure : null;

    if (failure === "before") throw new Error("The Keychain refused the item");

    if (failure === "lost") {
      memory.keychain.delete(key);
      throw new Error("The Keychain refused the item");
    }

    memory.keychain.set(key, value);

    if (failure === "after") throw new Error("The Keychain refused the answer");

    if (memory.holdSecrets && key.startsWith("s.")) {
      await new Promise<void>((go) => memory.heldSecrets.push(go));
    }
  },
}));

vi.mock("../src/telemetry/index.ts", () => ({ noteAction: () => undefined }));

const DETAILS = new Set(["get_vod_info", "get_series_info"]);
const LISTS = new Set(["get_live_streams", "get_vod_streams", "get_series"]);
const passThrough = globalThis.fetch;

vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
  if (memory.tmdb && input.startsWith(memory.tmdb)) {
    const url = new URL(input);
    const language = url.searchParams.get("language") ?? "en";
    // Only details ask for a title's credits with it, not the lists' names.
    const details = url.searchParams.get("append_to_response") === "credits";
    memory.translated.push({ path: url.pathname, language, details });

    const hold =
      memory.holdTranslated &&
      language === "nl" &&
      (url.searchParams.get("append_to_response") === "credits" ||
        url.pathname.includes("/season/"));

    const response = await passThrough(input, init);

    if (memory.unknownAbout && url.searchParams.get("append_to_response") === "credits") {
      return Response.json({ status_code: 34 }, { status: 404 });
    }

    if (memory.holdAboutResponses && url.searchParams.get("append_to_response") === "credits") {
      await new Promise<void>((go) => memory.heldAboutResponses.push(go));
    }

    if (!hold) return response;
    const body = JsonRecord.assert(await response.json());
    await new Promise<void>((go) => memory.heldTranslated.push(go));

    return Response.json(
      url.pathname.includes("/season/")
        ? {
            ...body,
            episodes: JsonRecord.array()
              .assert(body["episodes"])
              .map((episode) => ({
                ...episode,
                name: "OBSOLETE-NL",
              })),
          }
        : { ...body, overview: "OBSOLETE-NL" },
    );
  }

  const url = memory.aliases.reduce(
    (each, [alias, password]) =>
      each.replaceAll(encodeURIComponent(alias), encodeURIComponent(password)),
    input,
  );

  const action = new URL(url).searchParams.get("action") ?? "login";
  memory.requests.push(action);

  if (LISTS.has(action) && memory.holdLists) {
    await new Promise<void>((go) => memory.heldLists.push(go));
  }

  if (!DETAILS.has(action)) return passThrough(url, init);

  if (memory.holdDetails) await new Promise<void>((go) => memory.heldDetails.push(go));

  if (memory.failing && input.includes(memory.failing)) return new Response(null, { status: 503 });
  const response = await passThrough(url, init);
  const rewrite = memory.details;

  if (!rewrite || !response.ok) return response;

  return Response.json(rewrite(JsonRecord.assert(await response.json())));
});

const { native } = await import("./native-files.ts");

interface FakeProvider {
  readonly url: string;
  readonly titles: FakeTitles;
  detailRequests(): number;
  failDetails(status: number | null): void;
  serveTitles(select: (all: FakeTitles) => FakeTitles): void;
  close(): Promise<void>;
}

interface FakeTitles {
  readonly series: readonly {
    readonly id: number;
    readonly seasons: readonly (readonly { readonly id: number; readonly container: string }[])[];
  }[];
}

interface FakeTmdb {
  readonly url: string;
  aboutRequests(): number;
  seasonRequests(): readonly string[];
  failSeasons(answer: number | "hold" | null): void;
  holdAbout(hold: boolean): void;
  refuse(refused: boolean): void;
  close(): Promise<void>;
}

/** The fakes are typed by Node's own lib, which the app's tsconfig leaves out: imported by name. */
const FAKE_PROVIDER = "../../desktop/test/fake-provider.ts";
const FAKE_TMDB = "../../desktop/test/fake-tmdb.ts";

const { startFakeProvider } = (await import(FAKE_PROVIDER)) as {
  startFakeProvider(options: {
    readonly username: string;
    readonly password: string;
    readonly channels: number;
    readonly titles: number;
  }): Promise<FakeProvider>;
};

const { startFakeTmdb } = (await import(FAKE_TMDB)) as { startFakeTmdb(): Promise<FakeTmdb> };

const ONE = { username: "canaryuser", password: "canary+Pw@1" };
let panel: FakeProvider;
let tmdb: FakeTmdb;

beforeAll(async () => {
  [panel, tmdb] = await Promise.all([
    startFakeProvider({ ...ONE, channels: 4, titles: 12 }),
    startFakeTmdb(),
  ]);
});

afterAll(async () => {
  await Promise.all([panel.close(), tmdb.close()]);
});

const folder = join(native.root, "cache", "details");

/** Every record saved, by its path under Caches/details. */
function records(at = folder, under = ""): string[] {
  if (!existsSync(at)) return [];

  return readdirSync(at, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? records(join(at, entry.name), `${under}${entry.name}/`)
      : [`${under}${entry.name}`],
  );
}

const providerRecords = () => records().filter((path) => path.startsWith("providers/"));
const textOf = (path: string) => readFileSync(join(folder, path), "utf8");

/**
 * Lets the app do what it still would: it saves in a later task and copies a list's rows a task at
 * a time, over files that answer within one, so 25 turns of its own timers see a small list's
 * unwanted save or request land, however busy the machine is.
 */
async function settle() {
  for (let turn = 0; turn < 25; turn++) await new Promise((done) => setTimeout(done, 0));
}

const detailsAskedSince = (from: number) =>
  memory.requests.slice(from).filter((action) => DETAILS.has(action)).length;

/** Resolves once `ready` holds; fails the test when it doesn't within a few seconds. */
async function until(ready: () => boolean, what = "the condition") {
  for (let waited = 0; !ready(); waited += 10) {
    if (waited > 8_000) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

/** The app as a launch starts it, with TMDB or without: fresh modules over the same files. */
async function launch({ withTmdb = false } = {}) {
  vi.resetModules();
  vi.stubEnv("EXPO_PUBLIC_TMDB_KEY", withTmdb ? "test-key" : "");
  vi.stubEnv("EXPO_PUBLIC_TMDB_API", tmdb.url);
  const account = await import("../src/account.ts");
  const preferences = await import("../src/media-preferences.ts");
  const titles = await import("../src/titles.ts");
  await account.restore();

  return {
    ...titles,
    ...account,
    ...preferences,
    get language() {
      return titles.language;
    },
  };
}

type App = Awaited<ReturnType<typeof launch>>;

/** Waits for the movie and series lists, then answers the first of `kind` TMDB knows. */
async function first(app: App, kind: "movie" | "series"): Promise<Title> {
  await until(() => app.titleLists().kind === "ready", "the movie and series lists");
  const lists = app.titleLists();

  if (lists.kind !== "ready") throw new Error("No lists");
  const found = kindOf(lists.index, kind).titles.find((title) => title.tmdbId && !title.adult);

  if (!found) throw new Error(`No ${kind}`);

  return found;
}

const seriesOf = (details: TitleDetails): SeriesDetails => {
  if (details.kind !== "series") throw new Error("Not a series");

  return details;
};

/** Adds the panel's account and waits for its lists. */
async function added(app: App) {
  const id = await app.add({ server: panel.url, ...ONE });

  if (!id) throw new Error("The add was cancelled");
  await until(() => app.titleLists().kind === "ready", "the movie and series lists");

  return id;
}

/** Opens `title`'s details and waits until its provider record is saved. */
async function opened(app: App, title: Title) {
  const details = await app.detailsOf(title);
  await until(
    () => providerRecords().some((path) => path.endsWith(`/${title.kind}.${title.id}.json`)),
    "the saved record",
  );

  return details;
}

/** A series' details answer with every episode's plot as `plot`. */
const episodePlots = (body: Record<string, Json | undefined>, plot: string) => ({
  ...body,
  episodes: Object.fromEntries(
    Object.entries(arkType({ "[string]": JsonRecord.array() }).assert(body["episodes"])).map(
      ([season, episodes]) => [
        season,
        episodes.map((episode) => ({
          ...episode,
          info: { ...JsonRecord.assert(episode["info"]), plot },
        })),
      ],
    ),
  ),
});

const firstEpisodePlot = (details: TitleDetails) => seriesOf(details).seasons[0]?.episodes[0]?.plot;

const plotOf = (body: Record<string, Json | undefined>, plot: string) => ({
  ...body,
  info: { ...JsonRecord.assert(body["info"]), plot },
});

// The app's modules compile once, here, rather than within the first test's own time.
beforeAll(async () => {
  await import("../src/account.ts");
  await import("../src/media-preferences.ts");
  await import("../src/titles.ts");
});

beforeEach(() => {
  rmSync(join(native.root, "documents"), { recursive: true, force: true });
  rmSync(join(native.root, "cache"), { recursive: true, force: true });
  native.gate = null;
  native.undeletable = null;
  native.sizeOf = null;
  memory.aliases = [];
  memory.translated.length = 0;
  memory.holdTranslated = false;
  memory.holdAboutResponses = false;
  memory.unknownAbout = false;
  memory.played.length = 0;
  native.sync = null;
  memory.keychain.clear();
  memory.holdSecrets = false;
  memory.secretFailure = null;
  memory.requests.length = 0;
  memory.holdDetails = false;
  memory.holdLists = false;
  memory.details = null;
  memory.failing = null;
  memory.tmdb = tmdb.url;
  panel.failDetails(null);
  panel.serveTitles((all) => all);
  tmdb.failSeasons(null);
  tmdb.refuse(false);
});

beforeEach(async () => {
  const { Directory, Paths } = await import("./native-files.ts");

  for (const each of [Paths.document, Paths.cache])
    new Directory(each).create({ idempotent: true });
});

afterEach(() => {
  for (const go of [
    ...memory.heldDetails.splice(0),
    ...memory.heldTranslated.splice(0),
    ...memory.heldAboutResponses.splice(0),
    ...memory.heldSecrets.splice(0),
    ...memory.heldLists.splice(0),
  ])
    go();
  memory.holdAboutResponses = false;
  native.gate = null;
  tmdb.holdAbout(false);
  tmdb.failSeasons(null);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** A signed-in launch with a series whose details TMDB can enrich. */
async function withSeries() {
  const app = await launch({ withTmdb: true });
  await added(app);

  return { app, series: await first(app, "series") };
}

/** A replacement password the panel accepts as ONE's. */
const NEW = "canaryNew9";

describe("saved title language", () => {
  it("keeps an unlisted device language until changed, then cold-reads before indexing", async () => {
    const resolved = Intl.DateTimeFormat.prototype.resolvedOptions;

    const locale = vi
      .spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
      .mockImplementation(function (this: Intl.DateTimeFormat) {
        return { ...resolved.call(this), locale: "ja-JP" };
      });

    try {
      let app = await launch();
      expect(app.language).toBe("ja");
      expect(app.getMediaPreferences().titleLanguage).toBeNull();
      await added(app);
      expect(app.updateMediaPreferences("titleLanguage", "nl")).toBe(true);
      await until(() => app.titlesWorkedOut());
      app = await launch();
      expect(app.language).toBe("nl");
      await until(() => app.titleLists().kind === "ready");
      expect(app.language).toBe("nl");
      const series = await first(app, "series");
      expect(series.versions[0]?.tags).toContain("NL");
    } finally {
      locale.mockRestore();
    }
  });

  it("reranks unchanged catalogues, keeps both collections complete and preserves manual version bytes", async () => {
    const app = await launch();
    app.updateMediaPreferences("titleLanguage", "en");
    await added(app);
    const old = app.titleLists();

    if (old.kind !== "ready") throw new Error("No lists");
    const series = kindOf(old.index, "series").titles.find((title) => title.tmdbId === "90000");

    if (!series) throw new Error("No multilingual series");
    expect(series.id).toBe("79998");
    app.updateMediaPreferences("audio", { kind: "original" });
    app.updateMediaPreferences("subtitles", { kind: "off" });
    app.updateMediaPreferences("liveQuality", "hd");
    expect(app.titleLists()).toBe(old);
    const storage = await import("../src/storage.ts");
    const picked = { subscriptionId: series.subscriptionId, id: "79998" };
    storage.pickVersion(series, picked);
    const statePath = join(native.root, "documents", "state.json");
    const bytes = readFileSync(statePath, "utf8");
    const publications: string[] = [];

    const stop = app.onTitleLists(() => {
      for (const kind of ["movie", "series"] as const) {
        const list = app.titleLists();
        expect(list.kind).toBe("ready");
        expect(app.collectionsOf(kind)?.list("all").length).toBeGreaterThan(0);
      }

      publications.push(app.language);
    });

    expect(app.updateMediaPreferences("titleLanguage", "nl")).toBe(true);
    expect(app.titleLists()).toBe(old);
    await until(() => app.titleLists() !== old && app.titlesWorkedOut());
    stop();
    const now = app.titleLists();

    if (now.kind !== "ready") throw new Error("No replacement");
    const ranked = kindOf(now.index, "series").titles.find((title) => title.tmdbId === "90000");

    if (!ranked) throw new Error("Series lost");
    expect(ranked.id).toBe("80000");
    expect(storage.pickedVersion(ranked, storage.readState())).toEqual(picked);
    expect(readFileSync(statePath, "utf8")).toBe(bytes);
    expect(publications).toEqual(["nl"]);
  });

  it("asks metadata, details and episodes in the saved language and updates collection names", async () => {
    const app = await launch({ withTmdb: true });
    app.updateMediaPreferences("titleLanguage", "en");
    await added(app);
    const initial = app.titleLists();

    if (initial.kind !== "ready") throw new Error("No lists");

    const movie = kindOf(initial.index, "movie").titles.find(
      (title) => title.tmdbId && Number(title.tmdbId) % 3 !== 0 && Number(title.tmdbId) % 7 !== 0,
    );

    if (!movie?.tmdbId) throw new Error("No translated fixture movie");
    const expected = `Nederlands ${movie.tmdbId}`;
    app.updateMediaPreferences("titleLanguage", "nl");
    await until(() => app.titlesWorkedOut());
    await until(
      () =>
        app
          .collectionsOf("movie")
          ?.list("all")
          .some((title) => title.title === expected) === true,
      "Dutch collection name",
    );
    expect(
      memory.translated.some(
        (read) => read.language === "nl" && read.path.includes(`/movie/${movie.tmdbId}`),
      ),
    ).toBe(true);
    const series = await first(app, "series");
    const details = seriesOf(await app.detailsOf(series));
    expect(details.plot).toContain("Origineel");
    const season = details.seasons[0];

    if (!season) throw new Error("No season");
    const episodes = await app.episodesOf(series, season);
    expect(episodes[0]?.title).toContain("Origineel");
    expect(tmdb.seasonRequests().some((request) => request.endsWith("/nl"))).toBe(true);
  });

  it("fences pending detail and season callbacks and answers through A-B-A", async () => {
    const app = await launch({ withTmdb: true });
    app.updateMediaPreferences("titleLanguage", "en");
    await added(app);
    const series = await first(app, "series");
    const season = seriesOf(await app.detailsOf(series)).seasons[0];

    if (!season) throw new Error("No season");
    app.updateMediaPreferences("titleLanguage", "nl");
    memory.holdTranslated = true;
    const callbacks: string[] = [];
    const oldDetails = app.detailsOf(series, (details) => callbacks.push(details.plot ?? ""));

    const oldEpisodes = app.episodesOf(series, season, (episodes) =>
      callbacks.push(...episodes.map((episode) => episode.title)),
    );

    await until(() => memory.heldTranslated.length >= 2, "old Dutch answers held");
    app.updateMediaPreferences("titleLanguage", "fr");
    await app.detailsOf(series);
    app.updateMediaPreferences("titleLanguage", "nl");
    memory.holdTranslated = false;
    const latestDetails = await app.detailsOf(series);
    const latestEpisodes = await app.episodesOf(series, season);
    callbacks.length = 0;

    for (const release of memory.heldTranslated.splice(0)) release();
    expect((await oldDetails).plot).toBe(latestDetails.plot);
    expect(await oldEpisodes).toEqual(latestEpisodes);
    expect(callbacks.join(" ")).not.toContain("OBSOLETE");
    await settle();
    expect(records().map(textOf).join(" ")).not.toContain("OBSOLETE");
  });
});

describe("R77 source and language authority", () => {
  it("a language change during a cold provider-record read does not request the provider again", async () => {
    const initial = await launch({ withTmdb: true });
    initial.updateMediaPreferences("titleLanguage", "en");
    await added(initial);
    const series = await first(initial, "series");
    await opened(initial, series);
    const app = await launch({ withTmdb: true });
    const title = await first(app, "series");
    const from = memory.requests.length;
    let release = () => {};
    let held = false;

    const gate = new Promise<void>((done) => {
      release = done;
    });

    native.gate = (operation, file) => {
      if (operation === "text" && file.endsWith(`/series.${title.id}.json`)) {
        held = true;

        return gate;
      }

      return undefined;
    };

    const old = app.detailsOf(title);
    await until(() => held, "the source-owned saved record");
    app.updateMediaPreferences("titleLanguage", "nl");
    native.gate = null;
    release();
    const current = await app.detailsOf(title);
    expect(await old).toEqual(current);
    expect(detailsAskedSince(from)).toBe(0);
  });

  it("persists a current caller after password replacement and language A-B-A compose with an old read", async () => {
    memory.aliases = [[NEW, ONE.password]];
    memory.details = (body) => episodePlots(body, "Old source episode.");
    const app = await launch({ withTmdb: true });
    app.updateMediaPreferences("titleLanguage", "nl");
    const id = await added(app);
    const series = await first(app, "series");
    memory.holdAboutResponses = true;
    const callbacks: (string | null | undefined)[] = [];
    const obsolete = app.detailsOf(series, (details) => callbacks.push(firstEpisodePlot(details)));
    await until(() => memory.heldAboutResponses.length === 1, "old language's about response");
    app.updateMediaPreferences("titleLanguage", "fr");
    app.updateMediaPreferences("titleLanguage", "nl");
    memory.details = (body) => episodePlots(body, "Current source episode.");
    await app.update(id, { password: NEW });
    await until(() => app.members()[0]?.titles.kind === "ready", "replacement source lists");
    callbacks.length = 0;
    const oldResponse = memory.heldAboutResponses.shift();

    if (!oldResponse) throw new Error("No held old response");
    oldResponse();
    await until(() => memory.heldAboutResponses.length === 1, "retried current-language response");
    const fresh = app.detailsOf(series, (details) => callbacks.push(firstEpisodePlot(details)));
    await until(
      () => callbacks.includes("Current source episode."),
      "fresh current-source callback",
    );
    memory.holdAboutResponses = false;

    for (const release of memory.heldAboutResponses.splice(0)) release();
    const current = await fresh;
    expect(firstEpisodePlot(current)).toBe("Current source episode.");
    expect(firstEpisodePlot(await obsolete)).toBe("Current source episode.");
    expect(callbacks.every((plot) => plot === "Current source episode.")).toBe(true);
    const cache = await import("../src/details-cache.ts");

    if (!series.tmdbId) throw new Error("No fixture TMDB id");
    await expect
      .poll(async () => (await cache.readAbout("series", series.tmdbId!, "nl"))?.value?.overview)
      .toBe(current.plot);
    const abouts = tmdb.aboutRequests();
    const cold = await launch({ withTmdb: true });
    const reopened = await cold.detailsOf(await first(cold, "series"));
    expect(firstEpisodePlot(reopened)).toBe("Current source episode.");
    expect(reopened.plot).toBe(current.plot);
    expect(tmdb.aboutRequests()).toBe(abouts);
  });
});

describe("details saved on the phone", () => {
  it("show again after a restart without asking the provider or TMDB", async () => {
    const app = await launch({ withTmdb: true });
    await added(app);
    const movie = await first(app, "movie");
    const series = await first(app, "series");
    const shownMovie = await opened(app, movie);
    const shownSeries = seriesOf(await opened(app, series));
    const [season] = shownSeries.seasons;

    if (!season) throw new Error("No season");
    const episodes = await app.episodesOf(series, season);
    await until(() => records().some((path) => path.startsWith("tmdb/season.")), "the season");
    expect(shownMovie.plot).toMatch(/^TMDB's story of/u);
    expect(episodes.some((episode) => episode.plot?.startsWith("TMDB's story"))).toBe(true);

    const fromPanel = memory.requests.length;
    const abouts = tmdb.aboutRequests();
    const seasonsAsked = tmdb.seasonRequests().length;
    panel.failDetails(503);
    const again = await launch({ withTmdb: true });
    const movieAgain = await first(again, "movie");
    const seriesAgain = await first(again, "series");
    expect(await again.detailsOf(movieAgain)).toMatchObject({ plot: shownMovie.plot });
    const seasonAgain = seriesOf(await again.detailsOf(seriesAgain)).seasons[0];

    if (!seasonAgain) throw new Error("No season");
    expect(seasonAgain.episodes.map((each) => each.id)).toEqual(
      season.episodes.map((each) => each.id),
    );
    expect(await again.episodesOf(seriesAgain, seasonAgain)).toEqual(episodes);
    expect(detailsAskedSince(fromPanel)).toBe(0);
    expect(tmdb.aboutRequests()).toBe(abouts);
    expect(tmdb.seasonRequests().length).toBe(seasonsAsked);
  });

  it("ask the provider again after a day, keeping the saved facts when it fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const app = await launch();
    await added(app);
    memory.details = (body) => plotOf(body, "Saved story.");
    await opened(app, await first(app, "movie"));

    vi.setSystemTime(start + 25 * 60 * 60 * 1000);
    panel.failDetails(503);
    const later = await launch();
    const movie = await first(later, "movie");
    const from = memory.requests.length;
    expect(await later.detailsOf(movie)).toMatchObject({ plot: "Saved story." });
    expect(detailsAskedSince(from)).toBe(1);

    // The next open asks again, and the provider's answer replaces the saved one.
    panel.failDetails(null);
    memory.details = (body) => plotOf(body, "New story.");
    expect(await later.detailsOf(movie)).toMatchObject({ plot: "New story." });
    expect(detailsAskedSince(from)).toBe(2);
    await until(
      () => providerRecords().some((path) => textOf(path).includes("New story.")),
      "the new answer saved",
    );
  });

  it.each([
    [150 * 86_400_000 - 1, false],
    [150 * 86_400_000, true],
  ] as const)(
    "renews TMDB details at 150 days, retaining saved seasons on failure (age: %s)",
    async (age, due) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.now();
      const app = await launch({ withTmdb: true });
      await added(app);
      const series = await first(app, "series");
      const details = seriesOf(await opened(app, series));
      const season = details.seasons[0]!;
      const episodes = await app.episodesOf(series, season);
      await until(() => records().some((path) => path.startsWith("tmdb/season.")), "the season");
      const abouts = tmdb.aboutRequests();
      const seasons = tmdb.seasonRequests().length;

      vi.setSystemTime(start + age);
      tmdb.failSeasons(503);
      const later = await launch({ withTmdb: true });
      const again = await first(later, "series");
      const shown = seriesOf(await later.detailsOf(again));
      expect(shown.plot).toBe(details.plot);
      expect(await later.episodesOf(again, shown.seasons[0]!)).toEqual(episodes);
      expect(tmdb.aboutRequests() > abouts).toBe(due);
      expect(tmdb.seasonRequests().length > seasons).toBe(due);
    },
  );

  it("ask TMDB again at the next open after a season or about failed", async () => {
    const { app, series } = await withSeries();
    tmdb.refuse(true);
    // The provider's facts show when TMDB doesn't answer.
    expect(await app.detailsOf(series)).toMatchObject({
      plot: expect.stringMatching(/^All about/u),
    });
    tmdb.refuse(false);
    const known = seriesOf(await app.detailsOf(series));
    expect(known.plot).toMatch(/^TMDB's story of/u);

    const [season] = known.seasons;

    if (!season) throw new Error("No season");
    tmdb.failSeasons(503);
    const plain = await app.episodesOf(series, season);
    tmdb.failSeasons(null);
    const told = await app.episodesOf(series, season);
    expect(told).not.toEqual(plain);
    expect(told.some((episode) => episode.plot?.startsWith("TMDB's story"))).toBe(true);
  });

  it("never save the password, nor artwork addresses that carry the login", async () => {
    const app = await launch();
    await added(app);
    const movie = await first(app, "movie");
    const series = await first(app, "series");
    memory.details = (body) =>
      "movie_data" in body ? plotOf(body, `Login ${ONE.password} inside.`) : body;
    await app.detailsOf(movie);
    memory.details = (body) => ({
      ...body,
      episodes: Object.fromEntries(
        Object.entries(arkType({ "[string]": JsonRecord.array() }).assert(body["episodes"])).map(
          ([season, episodes]) => [
            season,
            episodes.map((episode) => ({
              ...episode,
              info: {
                ...JsonRecord.assert(episode["info"]),
                movie_image: `${panel.url}/still.php?username=${ONE.username}&password=${encodeURIComponent(ONE.password)}`,
              },
            })),
          ],
        ),
      ),
    });
    await opened(app, series);
    await settle();

    expect(providerRecords().some((path) => path.endsWith(`/movie.${movie.id}.json`))).toBe(false);
    const [saved] = providerRecords();

    if (!saved) throw new Error("Nothing saved");

    const record = JSON.parse(textOf(saved)) as {
      value: { episodes: { stillUrl: string | null }[] };
    };

    expect(record.value.episodes.length).toBeGreaterThan(0);
    expect(record.value.episodes.every((episode) => episode.stillUrl === null)).toBe(true);

    for (const path of records()) {
      const text = textOf(path);

      for (const canary of [ONE.username, ONE.password, encodeURIComponent(ONE.password)]) {
        expect(text).not.toContain(canary);
      }
    }
  });

  it("checks saved title records on read and replaces an earlier copy holding a Base64 login", async () => {
    const b64 = Buffer.from(`http://panel.example/${ONE.password}/still.jpg`).toString("base64");
    const app = await launch();
    await added(app);
    const movie = await first(app, "movie");
    await opened(app, movie);
    const [savedPath] = providerRecords();

    if (!savedPath) throw new Error("Nothing saved");
    const older = JSON.parse(textOf(savedPath));
    older.value.plot = `Old plot with ${b64}`;
    older.value.posterUrl = `${panel.url}/poster.jpg?d=${b64}`;
    writeFileSync(join(folder, savedPath), JSON.stringify(older));

    const again = await launch();
    const movieAgain = await first(again, "movie");
    const from = memory.requests.length;
    const shown: string[] = [];

    const result = await again.detailsOf(movieAgain, (each) => {
      if (each.plot) shown.push(each.plot);
    });

    expect(detailsAskedSince(from)).toBeGreaterThan(0);
    expect(shown.every((plot) => !plot.includes(b64))).toBe(true);
    expect(result.plot ?? "").not.toContain(b64);
    await until(
      () =>
        providerRecords().some((path) => path === savedPath) && !textOf(savedPath).includes(b64),
      "replaced title record on disk",
    );
  });

  it("refuses to save or read a title record whose provider id holds a login secret", async () => {
    const app = await launch();
    const id = await added(app);
    const cache = await import("../src/details-cache.ts");
    const { currentSource } = await import("../src/sources.ts");
    const source = currentSource(id);

    if (!source) throw new Error("No signed-in source");
    const leakyId = `x-${ONE.password}-1`;

    const sample = {
      at: Date.now(),
      listedAt: null,
      value: {
        originalName: null,
        plot: "Clean plot.",
        genres: [],
        cast: [],
        directors: [],
        releaseDate: null,
        duration: null,
        posterUrl: null,
        backdropUrl: null,
        seasons: [],
        episodes: [],
        container: "mp4",
      },
    };

    await cache.writeTitle(id, "movie", leakyId, sample, source, () => true);
    expect(providerRecords()).toEqual([]);

    // An older copy on disk whose id holds the secret is rejected and deleted on read.
    const { encoded } = await import("../src/cache-file.ts");
    const subFolder = join(folder, "providers", encoded(id));
    mkdirSync(subFolder, { recursive: true });
    const legacyPath = join(subFolder, `movie.${encoded(leakyId)}.json`);

    writeFileSync(
      legacyPath,
      JSON.stringify({
        version: 1,
        subscriptionId: id,
        kind: "movie",
        id: leakyId,
        at: sample.at,
        listedAt: null,
        value: sample.value,
      }),
    );

    expect(await cache.readTitle(id, "movie", leakyId, source, () => true)).toBeNull();
    expect(existsSync(legacyPath)).toBe(false);
  });
});

describe("details while they are asked again", () => {
  it("show the saved facts while the provider is asked, then its answer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const app = await launch();
    await added(app);
    memory.details = (body) => plotOf(body, "Saved story.");
    await opened(app, await first(app, "movie"));

    vi.setSystemTime(start + 25 * 60 * 60 * 1000);
    const later = await launch();
    const movie = await first(later, "movie");
    memory.holdDetails = true;
    memory.details = (body) => plotOf(body, "New story.");
    const shown: (string | null)[] = [];
    const reading = later.detailsOf(movie, (details) => shown.push(details.plot));
    await until(() => memory.heldDetails.length === 1 && shown.length === 1, "the saved facts");
    expect(shown).toEqual(["Saved story."]);

    memory.holdDetails = false;

    for (const go of memory.heldDetails.splice(0)) go();
    expect(await reading).toMatchObject({ plot: "New story." });
  });

  it("show the provider's facts while TMDB is slow, then TMDB's", async () => {
    const { app, series } = await withSeries();
    tmdb.holdAbout(true);
    const shown: (string | null)[] = [];
    const reading = app.detailsOf(series, (details) => shown.push(details.plot));
    await until(() => shown.length === 1, "the provider's facts");
    expect(shown[0]).toMatch(/^All about/u);

    tmdb.holdAbout(false);
    expect((await reading).plot).toMatch(/^TMDB's story of/u);
  });

  it("show a season with what TMDB said before while TMDB is asked again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const { app, series } = await withSeries();
    const [season] = seriesOf(await opened(app, series)).seasons;

    if (!season) throw new Error("No season");
    const told = await app.episodesOf(series, season);
    await until(() => records().some((path) => path.startsWith("tmdb/season.")), "the season");

    vi.setSystemTime(start + 151 * 24 * 60 * 60 * 1000);
    const later = await launch({ withTmdb: true });
    const again = await first(later, "series");
    const [now] = seriesOf(await later.detailsOf(again)).seasons;

    if (!now) throw new Error("No season");
    tmdb.failSeasons("hold");
    const asked = tmdb.seasonRequests().length;
    const shown: (readonly unknown[])[] = [];
    const reading = later.episodesOf(again, now, (episodes) => shown.push(episodes));
    await until(() => shown.length === 1, "the saved season");
    expect(shown[0]).toEqual(told);
    await until(() => tmdb.seasonRequests().length > asked, "TMDB asked again");

    tmdb.failSeasons(null);
    expect(await reading).toEqual(told);
  });
});

describe("a series' episodes while TMDB doesn't answer", () => {
  /** Resume, a mark by hand and an open series' relisting, in the app launched last. */
  async function viewer() {
    const viewing = await import("../src/viewing.ts");
    const { resume } = await import("../src/resume.ts");
    const { stop } = await import("../src/playback.ts");
    onTestFinished(() => void stop());

    return {
      mark: (episode: EpisodeRef) => viewing.markEpisode(episode, true),
      relist: (series: Title) => viewing.relist(ownedId(series), series),
      /** The episode the only marked series goes on with in Continue watching; null for none. */
      goesOn: () => viewing.currentViewing()?.marked[0]?.next?.episode ?? null,
      resume: (series: Title) =>
        resume({
          key: series.key,
          title: series,
          version: ownedId(series),
          progress: null,
          line: "",
          done: null,
          artworkUrl: null,
        }),
    };
  }

  /** The player was given `episode`'s file. */
  const plays = ({ id }: EpisodeRef) =>
    until(() => memory.played.some((uri) => uri.includes(`/${id}.`)), `episode ${id} to play`);

  /** `series`' last season as the panel lists it, and its episodes. */
  function lastSeason(series: Title): readonly EpisodeRef[] {
    const seasons = panel.titles.series.find((each) => String(each.id) === series.id)?.seasons;

    return (seasons?.at(-1) ?? []).map(({ id }, at) => ({
      kind: "episode",
      subscriptionId: series.subscriptionId,
      id: String(id),
      seriesId: series.id,
      season: seasons!.length,
      episode: at + 1,
    }));
  }

  const DAY_LATER = 25 * 60 * 60 * 1000;

  /** A panel's details with one more file after those of `last`'s season, listed as `file`. */
  const alsoLists =
    (last: EpisodeRef, file: Record<string, Json>) => (body: Record<string, Json | undefined>) => {
      const seasons = arkType({ "[string]": JsonRecord.array() }).assert(body["episodes"]);
      const listed = seasons[last.season] ?? [];

      return {
        ...body,
        episodes: { ...seasons, [last.season]: [...listed, { ...listed.at(-1), ...file }] },
      };
    };

  /**
   * An app launched a day after another saved a series' episodes and marked its last one watched.
   * The provider lists `another` after it since, and its answers are held; TMDB, never asked about
   * the series, doesn't answer.
   */
  async function dayOldEpisodes() {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const before = await launch();
    const id = await added(before);
    const listed = await first(before, "series");
    const last = lastSeason(listed).at(-1);

    if (!last) throw new Error("No episode");
    await opened(before, listed);
    await (await viewer()).mark(last);

    vi.setSystemTime(start + DAY_LATER);
    const app = await launch({ withTmdb: true });
    const series = await first(app, "series");
    const another = { ...last, id: "990001", episode: last.episode + 1 };
    memory.details = alsoLists(last, { id: another.id, episode_num: another.episode });
    memory.holdDetails = true;
    tmdb.holdAbout(true);

    return { app, id, series, another, ...(await viewer()) };
  }

  /** Lets the provider's held answers, and every later one, through. */
  function answerDetails() {
    memory.holdDetails = false;

    for (const go of memory.heldDetails.splice(0)) go();
  }

  it.each([
    ["was never asked about it", async () => (await withSeries()).app],
    [
      "answered in another title language",
      async () => {
        const app = await launch({ withTmdb: true });
        app.updateMediaPreferences("titleLanguage", "en");
        await added(app);
        await opened(app, await first(app, "series"));
        app.updateMediaPreferences("titleLanguage", "nl");
        await until(() => app.titlesWorkedOut(), "the lists in Dutch");

        return app;
      },
    ],
    [
      "didn't know it a day ago",
      async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const start = Date.now();
        memory.unknownAbout = true;
        const app = await launch({ withTmdb: true });
        await added(app);
        const { about } = await opened(app, await first(app, "series"));
        expect(about).toEqual({ kind: "missing" });
        memory.unknownAbout = false;
        vi.setSystemTime(start + DAY_LATER);

        return launch({ withTmdb: true });
      },
    ],
  ])(
    "are marked, relisted and resumed without asking a TMDB that %s; details still ask",
    async (_when, launched) => {
      const app = await launched();
      const series = await first(app, "series");
      const { mark, relist, resume, goesOn } = await viewer();
      const [watched, next] = lastSeason(series);

      if (!watched || !next) throw new Error("No two episodes");
      const abouts = tmdb.aboutRequests();
      tmdb.holdAbout(true);
      const marked = mark(watched);
      const relisted = relist(series);
      expect(await marked).toMatchObject({ season: watched.season, episode: watched.episode });
      await relisted;
      expect(goesOn()).toBe(next.episode);
      resume(series);
      await plays(next);
      expect(tmdb.aboutRequests()).toBe(abouts);

      tmdb.holdAbout(false);
      expect((await app.detailsOf(series)).about).toEqual({ kind: "tmdb" });
      expect(tmdb.aboutRequests()).toBe(abouts + 1);
    },
  );

  it("wait for the provider's list before they are relisted or resumed, not the day-old saved one", async () => {
    const { series, another, relist, resume, goesOn } = await dayOldEpisodes();
    expect(goesOn()).not.toBe(another.episode);
    let relisted = false;
    const relisting = relist(series).then(() => (relisted = true));
    resume(series);
    await until(() => memory.heldDetails.length === 1, "the provider's list to be asked");
    await settle();
    expect(relisted).toBe(false);
    expect(memory.played).toEqual([]);

    answerDetails();
    await relisting;
    expect(goesOn()).toBe(another.episode);
    await plays(another);
  });

  it("are marked by the provider's list, one it added since the saved list too", async () => {
    const { another, mark } = await dayOldEpisodes();
    const marked = mark(another);
    await until(() => memory.heldDetails.length === 1, "the provider's list to be asked");
    await settle();
    answerDetails();
    expect(await marked).toMatchObject({ episode: another.episode, watched: true });
  });

  it("are read again under a password saved meanwhile", async () => {
    memory.aliases = [[NEW, ONE.password]];
    const { app, id, series, another, relist, goesOn } = await dayOldEpisodes();
    const newLists = memory.details;
    memory.details = null;
    const relisting = relist(series);
    await until(() => memory.heldDetails.length === 1, "the old login's request");
    await app.update(id, { password: NEW });
    await until(
      () => app.members()[0]?.titles.kind === "ready" && app.members()[0]?.account !== null,
      "the new login's lists",
    );
    // The old login's answer lists nothing new.
    const old = memory.heldDetails.splice(0);

    for (const go of old) go();
    await until(() => memory.heldDetails.length === 1, "the new login's request");
    expect(goesOn()).not.toBe(another.episode);
    memory.details = newLists;
    answerDetails();
    await relisting;
    expect(goesOn()).toBe(another.episode);
  });

  it("resume in the title language chosen meanwhile, which picks each episode's file", async () => {
    const app = await launch({ withTmdb: true });
    app.updateMediaPreferences("titleLanguage", "en");
    await added(app);
    const series = await first(app, "series");
    const { resume } = await viewer();
    const [episode] = lastSeason(series);

    if (!episode) throw new Error("No episode");
    const german = { ...episode, id: "990002" };

    memory.details = alsoLists(episode, {
      id: german.id,
      episode_num: episode.episode,
      title: "Part 1 (GER)",
    });
    memory.holdDetails = true;
    tmdb.holdAbout(true);
    resume(series);
    await until(() => memory.heldDetails.length === 1, "the provider's list to be asked");
    app.updateMediaPreferences("titleLanguage", "de");
    await until(() => app.titlesWorkedOut(), "the lists in German");
    answerDetails();
    await plays(german);
    expect(memory.played).toHaveLength(1);
  });

  it("are relisted without asking TMDB again once it refused details", async () => {
    const { app, series } = await withSeries();
    const { relist } = await viewer();
    tmdb.refuse(true);
    expect((await app.detailsOf(series)).about).toMatchObject({ kind: "refused" });
    const abouts = tmdb.aboutRequests();
    await relist(series);
    expect(tmdb.aboutRequests()).toBe(abouts);
  });
});

describe("playback", () => {
  it("asks the provider where an episode streams from, never a saved record", async () => {
    const app = await launch();
    await added(app);
    const series = await first(app, "series");
    const [episode] = seriesOf(await opened(app, series)).seasons[0]?.episodes ?? [];

    if (!episode) throw new Error("No episode");
    const listed = panel.titles.series.find((each) => String(each.id) === series.id);
    const before = listed?.seasons[0]?.[0]?.container;
    const other = before === "mkv" ? "avi" : "mkv";
    panel.serveTitles((all) => ({
      ...all,
      series: all.series.map((each) =>
        each.id === listed?.id
          ? {
              ...each,
              seasons: each.seasons.map((s) => s.map((file) => ({ ...file, container: other }))),
            }
          : each,
      ),
    }));

    const again = await launch();
    const shown = await again.detailsOf(await first(again, "series"));
    const from = memory.requests.length;
    expect(seriesOf(shown).seasons[0]?.episodes[0]?.id).toBe(episode.id);
    expect(detailsAskedSince(from)).toBe(0);

    const ref = {
      kind: "episode" as const,
      subscriptionId: episode.subscriptionId,
      id: episode.id,
      seriesId: episode.seriesId,
      season: episode.season,
      episode: episode.number,
    };

    const file = await again.titleFile(ref, AbortSignal.timeout(5_000));
    expect(detailsAskedSince(from)).toBe(1);
    expect(file.url.endsWith(`.${other}`)).toBe(true);
  });
});

describe("details of a series this run has the provider's answer for", () => {
  /** The saved copies of `series` read from here on, by path. */
  function savedReads(series: Title): string[] {
    const reads: string[] = [];

    native.gate = (operation, path) => {
      if (operation === "text" && path.endsWith(`/series.${series.id}.json`)) reads.push(path);

      return undefined;
    };

    return reads;
  }

  /** Rewrites `series`' saved copy to tell `plot`, so what it shows can be told apart. */
  function saveAs(series: Title, plot: string) {
    const path = providerRecords().find((each) => each.endsWith(`/series.${series.id}.json`));

    if (!path) throw new Error("Nothing saved");
    const record = JSON.parse(textOf(path));
    record.value.plot = plot;
    writeFileSync(join(folder, path), JSON.stringify(record));
  }

  it("leave the saved copy unread, except to show it at once", async () => {
    const app = await launch();
    await added(app);
    const series = await first(app, "series");
    memory.details = (body) => plotOf(body, "This run's story.");
    await opened(app, series);
    saveAs(series, "Saved story.");
    const reads = savedReads(series);
    const from = memory.requests.length;
    expect((await app.detailsOf(series)).plot).toBe("This run's story.");
    expect((await app.detailsOf(series)).plot).toBe("This run's story.");
    expect(reads).toHaveLength(0);

    const shown: (string | null)[] = [];
    const details = await app.detailsOf(series, (each) => shown.push(each.plot));
    expect(details.plot).toBe("This run's story.");
    expect(shown).toEqual(["Saved story.", "This run's story."]);
    expect(reads).toHaveLength(1);
    expect(detailsAskedSince(from)).toBe(0);
  });

  it("fall back to the saved copy when an answer still on its way fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const before = await launch();
    await added(before);
    memory.details = (body) => plotOf(body, "Saved story.");
    const saved = seriesOf(await opened(before, await first(before, "series")));
    const episode = saved.seasons[0]!.episodes[0]!;

    vi.setSystemTime(start + 25 * 60 * 60 * 1000);
    const app = await launch();
    const series = await first(app, "series");
    const from = memory.requests.length;
    memory.holdDetails = true;
    panel.failDetails(503);

    const file = app.titleFile(
      {
        kind: "episode",
        subscriptionId: series.subscriptionId,
        id: episode.id,
        seriesId: series.id,
        season: episode.season,
        episode: episode.number,
      },
      AbortSignal.timeout(5_000),
    );

    const refused = expect(file).rejects.toBeDefined();
    await until(() => memory.heldDetails.length === 1, "the provider to be asked");
    const reads = savedReads(series);
    const reading = app.detailsOf(series);
    // Handled now: a rejection before the assertion below is still told by it.
    reading.catch(() => undefined);
    await until(() => reads.length === 1, "the saved copy to be read");
    memory.holdDetails = false;

    for (const go of memory.heldDetails.splice(0)) go();
    await refused;
    expect((await reading).plot).toBe("Saved story.");
    expect(detailsAskedSince(from)).toBe(1);
  });

  it("are asked again under a new password", async () => {
    memory.aliases = [[NEW, ONE.password]];
    const app = await launch();
    const id = await added(app);
    memory.details = (body) => plotOf(body, "Old login's story.");
    await opened(app, await first(app, "series"));
    await app.update(id, { password: NEW });
    await until(
      () => app.members()[0]?.titles.kind === "ready" && app.members()[0]?.account !== null,
      "the new login's lists",
    );
    memory.details = (body) => plotOf(body, "New login's story.");
    const from = memory.requests.length;
    const series = await first(app, "series");
    expect((await app.detailsOf(series)).plot).toBe("New login's story.");
    expect((await app.detailsOf(series)).plot).toBe("New login's story.");
    expect(detailsAskedSince(from)).toBe(1);
  });

  it("ask only TMDB again in a new title language", async () => {
    const app = await launch({ withTmdb: true });
    app.updateMediaPreferences("titleLanguage", "en");
    await added(app);
    const series = await first(app, "series");
    await opened(app, series);
    app.updateMediaPreferences("titleLanguage", "nl");
    await until(() => app.titlesWorkedOut(), "the lists in Dutch");
    const from = memory.requests.length;
    const abouts = tmdb.aboutRequests();
    expect((await app.detailsOf(series)).about).toEqual({ kind: "tmdb" });
    expect(tmdb.aboutRequests()).toBe(abouts + 1);
    expect(memory.translated.findLast((asked) => asked.details)).toMatchObject({ language: "nl" });
    expect(detailsAskedSince(from)).toBe(0);
  });
});

describe("a login replaced or removed", () => {
  beforeEach(() => {
    memory.aliases = [[NEW, ONE.password]];
  });

  it("never shows or saves what the old password read once a new one is saved", async () => {
    const app = await launch();
    const id = await added(app);
    const series = await first(app, "series");
    memory.holdDetails = true;
    memory.details = (body) => plotOf(body, "Old login's story.");
    const reading = app.detailsOf(series);
    await until(() => memory.heldDetails.length === 1, "the details request");

    await app.update(id, { password: NEW });
    // The new login's read fails: only the old one's answer could show or be saved.
    memory.failing = encodeURIComponent(NEW);
    memory.holdDetails = false;

    for (const go of memory.heldDetails.splice(0)) go();
    await expect(reading).rejects.toBeDefined();
    await settle();
    expect(providerRecords()).toEqual([]);
  });

  it("never shows, saves or plays from a read under the old password", async () => {
    const app = await launch();
    const id = await added(app);
    const series = await first(app, "series");
    memory.holdDetails = true;
    memory.details = (body) => plotOf(body, "Old login's story.");
    const reading = app.detailsOf(series);
    await until(() => memory.heldDetails.length === 1, "the details request");

    await app.update(id, { password: NEW });
    // The new login's lists, saved, before the read under the old one answers.
    await until(
      () => app.members()[0]?.titles.kind === "ready" && app.members()[0]?.account !== null,
      "the new login's lists",
    );
    await settle();
    memory.details = null;
    memory.holdDetails = false;

    for (const go of memory.heldDetails.splice(0)) go();
    const shown = seriesOf(await reading);
    expect(shown.plot).not.toBe("Old login's story.");
    await until(() => providerRecords().length === 1, "the new login's record");
    await settle();
    expect(providerRecords().every((path) => !textOf(path).includes("Old login"))).toBe(true);

    const [episode] = shown.seasons[0]?.episodes ?? [];

    if (!episode) throw new Error("No episode");

    const file = await app.titleFile(
      {
        kind: "episode",
        subscriptionId: id,
        id: episode.id,
        seriesId: episode.seriesId,
        season: episode.season,
        episode: episode.number,
      },
      AbortSignal.timeout(5_000),
    );

    expect(file.url).toContain(encodeURIComponent(NEW));
    expect(file.url).not.toContain(encodeURIComponent(ONE.password));

    const again = await launch();
    const from = memory.requests.length;
    expect(await again.detailsOf(await first(again, "series"))).toMatchObject({ plot: shown.plot });
    expect(detailsAskedSince(from)).toBe(0);
  });

  it("shows nothing of the old password read while TMDB answered during a new one", async () => {
    memory.details = (body) => episodePlots(body, "Old login's episode.");
    tmdb.refuse(true);
    const app = await launch({ withTmdb: true });
    const id = await added(app);
    await opened(app, await first(app, "series"));
    tmdb.refuse(false);

    // Relaunched: the saved facts show while TMDB is held.
    const later = await launch({ withTmdb: true });
    const series = await first(later, "series");
    tmdb.holdAbout(true);
    const shown: (string | null | undefined)[] = [];
    const reading = later.detailsOf(series, (details) => shown.push(firstEpisodePlot(details)));
    await until(() => shown.length === 1, "the saved facts");
    expect(shown).toEqual(["Old login's episode."]);
    let settled = false;
    void reading.then(
      () => (settled = true),
      () => (settled = true),
    );

    // The new password is being written to the Keychain when TMDB answers.
    memory.holdSecrets = true;
    memory.details = (body) => episodePlots(body, "New login's episode.");
    const changing = later.update(id, { password: NEW });
    await until(() => memory.heldSecrets.length === 1, "the password's write");
    tmdb.holdAbout(false);
    await settle();
    expect(settled).toBe(false);
    expect(shown).toHaveLength(1);

    memory.holdSecrets = false;

    for (const go of memory.heldSecrets.splice(0)) go();
    await changing;
    expect(firstEpisodePlot(await reading)).toBe("New login's episode.");
    expect(shown.slice(1).every((plot) => plot === "New login's episode.")).toBe(true);
    await settle();
    expect(providerRecords().every((path) => !textOf(path).includes("Old login"))).toBe(true);
  });

  it("answers nothing for a subscription removed while TMDB is asked", async () => {
    const app = await launch({ withTmdb: true });
    const id = await added(app);
    const series = await first(app, "series");
    tmdb.holdAbout(true);
    const shown: unknown[] = [];
    const reading = app.detailsOf(series, (details) => shown.push(details));
    await until(() => shown.length === 1, "the provider's facts");

    await app.remove(id, { keepHistory: true });
    tmdb.holdAbout(false);
    await expect(reading).rejects.toMatchObject({ error: { kind: "needs-secret" } });
    expect(shown).toHaveLength(1);
  });

  /** The first episode of `series` as `app` lists it now, as Play asks for its file. */
  async function episodeFile(app: App, series: Title) {
    const [episode] = seriesOf(await app.detailsOf(series)).seasons[0]?.episodes ?? [];

    if (!episode) throw new Error("No episode");

    const ref = {
      kind: "episode" as const,
      subscriptionId: episode.subscriptionId,
      id: episode.id,
      seriesId: episode.seriesId,
      season: episode.season,
      episode: episode.number,
    };

    return app.titleFile(ref, AbortSignal.timeout(5_000));
  }

  for (const how of ["given a new password", "added again"] as const) {
    it(`reads under the old password when the Keychain refuses the new one, ${how}`, async () => {
      const app = await launch();
      const id = await added(app);
      const series = await first(app, "series");
      await opened(app, series);

      memory.secretFailure = "before";

      const change =
        how === "added again"
          ? app.add({ server: panel.url, username: ONE.username, password: NEW })
          : app.update(id, { password: NEW });

      await expect(change).rejects.toMatchObject({ error: { kind: "keychain-refused" } });
      expect(memory.keychain.get(`s.${id}`)).toBe(ONE.password);
      expect(await app.detailsOf(series)).toMatchObject({ kind: "series" });
      const file = await episodeFile(app, series);
      expect(file.url).toContain(encodeURIComponent(ONE.password));
      expect(file.url).not.toContain(NEW);
    });
  }

  for (const failure of ["before", "lost"] as const) {
    it(`settles channels loading when the Keychain refused a new password, ${failure === "lost" ? "losing the old one" : "keeping the old one"}`, async () => {
      const app = await launch();
      const id = await added(app);
      await until(() => app.members()[0]?.live.kind === "ready", "the channels");
      const member = () => app.members().find((each) => each.entry.id === id);

      // A Reload is under way when the new password is refused.
      memory.holdLists = true;
      app.reloadChannels(id);
      await until(() => memory.heldLists.length === 1, "the channel request");
      memory.secretFailure = failure;
      await expect(app.update(id, { password: NEW })).rejects.toMatchObject({
        error: { kind: "keychain-refused" },
      });
      const recovered = Date.now();

      // The old login's answer shows nothing; the last channels stay.
      memory.heldLists.shift()?.();
      await settle();
      const last = { channels: expect.any(Array) };

      if (failure === "lost") {
        expect(member()).toMatchObject({
          needsSecret: true,
          live: { kind: "failed", error: { kind: "needs-secret" }, last },
        });

        return;
      }

      expect(member()?.live).toMatchObject({ kind: "loading", last });
      memory.holdLists = false;

      for (const go of memory.heldLists.splice(0)) go();
      await until(
        () => member()?.live.kind === "ready",
        "the channels under the login that stands",
      );
      const live = member()?.live;
      expect(live).toMatchObject({ kind: "ready", from: "provider" });
      expect(live?.kind === "ready" && live.fetchedAt >= recovered).toBe(true);
      expect(member()?.account).toMatchObject({ state: "active" });
    });
  }

  it("reads under the new password when the Keychain stored it though it answered with a failure", async () => {
    const app = await launch();
    const id = await added(app);
    const series = await first(app, "series");
    await opened(app, series);

    memory.secretFailure = "after";
    await expect(app.update(id, { password: NEW })).rejects.toMatchObject({
      error: { kind: "keychain-refused" },
    });
    expect(memory.keychain.get(`s.${id}`)).toBe(NEW);
    const file = await episodeFile(app, series);
    expect(file.url).toContain(NEW);
    expect(file.url).not.toContain(encodeURIComponent(ONE.password));
  });

  it("asks for the password when the Keychain lost it refusing the new one", async () => {
    const app = await launch();
    const id = await added(app);
    const series = await first(app, "series");
    await opened(app, series);

    memory.secretFailure = "lost";
    await expect(app.update(id, { password: NEW })).rejects.toMatchObject({
      error: { kind: "keychain-refused" },
    });
    await expect(app.detailsOf(series)).rejects.toMatchObject({
      error: { kind: "needs-secret" },
    });
    expect(app.members()[0]?.needsSecret).toBe(true);
  });

  it("keeps the old password when its saved details can't be deleted", async () => {
    const app = await launch();
    const id = await added(app);
    await opened(app, await first(app, "movie"));
    native.undeletable = (path) => path.includes(`${join("details", "providers")}`);
    await expect(app.update(id, { password: NEW })).rejects.toMatchObject({
      error: { kind: "unexpected" },
    });
    expect(memory.keychain.get(`s.${id}`)).toBe(ONE.password);
  });

  for (const keepHistory of [true, false]) {
    it(`deletes its details when removed ${keepHistory ? "with" : "without"} its history`, async () => {
      const app = await launch({ withTmdb: true });
      const id = await added(app);
      await opened(app, await first(app, "movie"));
      const series = await first(app, "series");
      memory.holdDetails = true;
      const late = app.detailsOf(series);
      await until(() => memory.heldDetails.length === 1, "the details request");

      await app.remove(id, { keepHistory });
      memory.holdDetails = false;

      for (const go of memory.heldDetails.splice(0)) go();
      await expect(late).rejects.toBeDefined();
      await settle();
      expect(providerRecords()).toEqual([]);
      // TMDB's answers are shared by every subscription, as its list metadata is.
      expect(records().some((path) => path.startsWith("tmdb/about."))).toBe(true);
    });
  }
});

describe("the records", () => {
  it.each([
    [182 * 86_400_000, true],
    [182 * 86_400_000 + 1, false],
    [-600_000, true],
    [-600_001, false],
  ] as const)(
    "reads provider and TMDB records through their inclusive age and clock-drift limits (age: %s)",
    async (age, valid) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.now();
      const app = await launch({ withTmdb: true });
      const id = await added(app);
      const series = await first(app, "series");
      const details = seriesOf(await opened(app, series));
      await app.episodesOf(series, details.seasons[0]!);
      await until(() => records().some((path) => path.startsWith("tmdb/season.")), "the season");

      const cache = await import("../src/details-cache.ts");
      const { currentSource } = await import("../src/sources.ts");
      const source = currentSource(id);

      if (!source) throw new Error("No signed-in source");
      vi.setSystemTime(start + age);
      expect((await cache.readTitle(id, "series", series.id, source, () => true)) !== null).toBe(
        valid,
      );
      expect((await cache.readAbout("series", series.tmdbId!, "en")) !== null).toBe(valid);
      expect(
        (await cache.readSeason(series.tmdbId!, details.seasons[0]!.number, "en")) !== null,
      ).toBe(valid);

      if (!valid) expect(records()).toEqual([]);
    },
  );

  it("treat a corrupt record as missing, and delete it", async () => {
    const app = await launch();
    await added(app);
    const movie = await first(app, "movie");
    await opened(app, movie);
    const [path] = providerRecords();

    if (!path) throw new Error("Nothing saved");
    writeFileSync(join(folder, path), "{not json");

    const again = await launch();
    const from = memory.requests.length;
    panel.failDetails(503);
    await expect(again.detailsOf(await first(again, "movie"))).rejects.toBeDefined();
    expect(detailsAskedSince(from)).toBe(1);
    expect(providerRecords()).toEqual([]);
  });
});

describe("the records' budget", () => {
  const MIB = 1024 * 1024;
  const BUDGET = 64 * MIB;
  const tmdbFolder = join(folder, "tmdb");

  const aboutOf = (overview: string) => ({
    original: null,
    language: "en",
    overview,
    poster: null,
    backdrop: null,
    genres: [],
    runtime: null,
    cast: [],
    directors: [],
  });

  const bytesOnDisk = () =>
    records().reduce((sum, path) => sum + statSync(join(folder, path)).size, 0);

  const saved = (name: string) => records().includes(`tmdb/about.movie.${name}.en.json`);

  /** The records' owner as a launch starts it. */
  async function owner() {
    vi.resetModules();

    return import("../src/details-cache.ts");
  }

  it("counts what a record takes in UTF-8", async () => {
    const { writeAbout } = await owner();

    for (let at = 0; at < 8; at++) {
      await writeAbout("movie", `a${at}`, "en", {
        at: Date.now(),
        value: aboutOf("a".repeat(7.5 * MIB)),
      });
    }

    await writeAbout("movie", "wide", "en", {
      at: Date.now(),
      value: aboutOf("界".repeat(2 * MIB)),
    });
    expect(saved("wide")).toBe(true);
    expect(bytesOnDisk()).toBeLessThanOrEqual(BUDGET);
  });

  it("admits writes under way together within it", async () => {
    const { writeAbout } = await owner();
    await Promise.all(
      Array.from({ length: 9 }, (_, at) =>
        writeAbout("movie", `p${at}`, "en", {
          at: Date.now(),
          value: aboutOf("p".repeat(7.5 * MIB)),
        }),
      ),
    );
    expect(records().length).toBe(8);
    expect(bytesOnDisk()).toBeLessThanOrEqual(BUDGET);
  });

  it("keeps to 2,048 records, written together too, the least recently written going first", async () => {
    mkdirSync(tmdbFolder, { recursive: true });
    const old = new Date(Date.now() - 60 * 60 * 1000);

    for (let at = 0; at < 2047; at++) {
      const path = join(tmdbFolder, `about.movie.seed${at}.en.json`);
      writeFileSync(path, "{}");
      utimesSync(path, old, old);
    }

    const { writeAbout } = await owner();
    await Promise.all(
      ["n0", "n1", "n2"].map((name) =>
        writeAbout("movie", name, "en", { at: Date.now(), value: aboutOf(name) }),
      ),
    );
    expect(records().length).toBe(2048);
    expect(["n0", "n1", "n2"].every(saved)).toBe(true);
  });

  it("never counts a deletion the disk refuses as room, and keeps the records as they are", async () => {
    const { writeAbout } = await owner();

    for (let at = 0; at < 8; at++) {
      await writeAbout("movie", `r${at}`, "en", {
        at: Date.now(),
        value: aboutOf("r".repeat(7.9 * MIB)),
      });
    }

    native.undeletable = () => true;
    await writeAbout("movie", "late", "en", {
      at: Date.now(),
      value: aboutOf("l".repeat(7.9 * MIB)),
    });
    expect(saved("late")).toBe(false);
    expect(records().length).toBe(8);
    expect(bytesOnDisk()).toBeLessThanOrEqual(BUDGET);
  });

  it("keeps counting a write left halfway that the disk won't delete, at the next launch too", async () => {
    native.gate = (operation) =>
      operation === "move" ? Promise.reject(new Error("The move was refused")) : undefined;
    native.undeletable = (path) => path.endsWith(".next");
    const { writeAbout } = await owner();

    for (let at = 0; at < 9; at++) {
      await writeAbout("movie", `h${at}`, "en", {
        at: Date.now(),
        value: aboutOf("h".repeat(7.5 * MIB)),
      });
    }

    expect(bytesOnDisk()).toBeLessThanOrEqual(BUDGET);

    // Relaunched, with the disk still keeping them: a write that doesn't fit beside them isn't made.
    native.gate = null;
    const again = await owner();
    await again.writeAbout("movie", "after", "en", {
      at: Date.now(),
      value: aboutOf("a".repeat(7.5 * MIB)),
    });
    expect(saved("after")).toBe(false);
    expect(bytesOnDisk()).toBeLessThanOrEqual(BUDGET);
  });

  it("keeps to 2,048 records when replacements can't be moved or deleted, and their facts readable", async () => {
    mkdirSync(tmdbFolder, { recursive: true });
    const record = JSON.stringify({ version: 1, at: Date.now(), value: aboutOf("kept") });

    for (let at = 0; at < 2048; at++) {
      writeFileSync(join(tmdbFolder, `about.movie.seed${at}.en.json`), record);
    }

    native.gate = (operation) =>
      operation === "move" ? Promise.reject(new Error("The move was refused")) : undefined;
    native.undeletable = () => true;
    const { readAbout, writeAbout } = await owner();
    await writeAbout("movie", "new", "en", { at: Date.now(), value: aboutOf("new") });
    expect(records().length).toBe(2048);

    await Promise.all(
      ["seed0", "seed1", "seed2", "seed3"].map((name) =>
        writeAbout("movie", name, "en", { at: Date.now(), value: aboutOf("refreshed") }),
      ),
    );
    expect(records().length).toBeLessThanOrEqual(2048);
    native.gate = null;
    expect((await readAbout("movie", "seed0", "en"))?.value?.overview).toBe("kept");
  });
});
