import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sourcesOwner, type SourcesOwner } from "../src/connect/sources.ts";
import type { PlayIntent } from "../src/player/intent.ts";
import type { PlayerState } from "../src/player/player.ts";
import { store } from "../src/platform/store.ts";
import { nothingSaved } from "./nothing-saved.ts";

// What starting a movie or an episode asks its provider for, so subtitles can be found for it. The
// real owner of saved sources, provider adapter, library and subtitles ask fake panels.

const bootstrap = vi.hoisted(() => ({}) as { sources: SourcesOwner });
const saved = vi.hoisted(() => new Map<string, string>());

vi.mock("../src/bootstrap/sources.ts", () => bootstrap);

vi.mock("expo", () => ({ requireNativeModule: () => ({ snapshot: () => '{"rows":[]}' }) }));

interface SavedDirectory {
  readonly exists?: boolean;
}

vi.mock("expo-file-system", () => {
  class File {
    readonly name: string;
    constructor(_directory: SavedDirectory, name: string) {
      this.name = name;
    }
    get exists() {
      return saved.has(this.name);
    }
    textSync() {
      return saved.get(this.name);
    }
    async text() {
      return saved.get(this.name);
    }
  }

  return { Paths: { document: "document", cache: {} }, File, Directory: class {} };
});

vi.mock("../src/guide/secrets.ts", () => ({ sealedLinks: { read: async () => null } }));

vi.mock("../src/player/native.ts", () => ({ nativePlayer: () => ({}) }));

vi.mock("../src/player/preferences.ts", () => ({ mediaPersistence: { read: () => ({}) } }));

vi.mock("../src/platform/preferences.ts", () => ({ preferences: () => ({}) }));

interface Movie {
  readonly stream_id: string;
  readonly name: string;
  readonly tmdb?: string;
}

const LISTS = ["get_vod_categories", "get_series_categories", "get_vod_streams", "get_series"];

/** The lists the panels were asked for, as "home get_vod_streams", and those stopped underway. */
let asked: string[];
let stopped: string[];

/** Answers in place of a panel's movies, one for each time they are asked for. */
let movies: (() => Promise<Response>)[];
let end = () => {};

beforeEach(() => {
  vi.resetModules();
  saved.clear();
  asked = [];
  stopped = [];
  movies = [];
  end = () => {};
});

afterEach(() => end());

/** Opens the app with these subscriptions saved and their movies listed. */
async function launch(panels: Readonly<Record<string, readonly Movie[]>>) {
  const owner = sourcesOwner({
    saved: nothingSaved,
    credentials: {
      read: async (id) => ({
        kind: "xtream",
        server: `https://${id}.invalid`,
        username: "u",
        password: "p",
      }),
      mark: async () => "mark",
      write: async () => "mark",
      remove: async () => {},
      retain: async () => {},
    },
    readJson: () =>
      ({
        kind: "read",
        value: {
          version: 1,
          sources: Object.keys(panels).map((id) => ({ id, kind: "xtream", label: id })),
        },
      }) as never,
    writeJson: () => {},
    userAgent: "test",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const id = url.hostname.replace(".invalid", "");
      const action = url.searchParams.get("action") ?? "";

      if (LISTS.includes(action)) asked.push(`${id} ${action}`);

      if (action === "get_vod_streams") {
        const list = Response.json(panels[id]);
        const answer = movies.shift();

        return new Promise<Response>((resolve, reject) => {
          const stop = () => {
            stopped.push(id);
            reject(init!.signal!.reason);
          };

          init?.signal?.addEventListener("abort", stop);
          void (answer ? answer() : Promise.resolve(list))
            .finally(() => init?.signal?.removeEventListener("abort", stop))
            .then(resolve, reject);
        });
      }

      return Response.json(action ? [] : { user_info: { auth: 1, status: "Active" } });
    },
  });

  bootstrap.sources = owner;
  await owner.restore();
  const { library, setLibraryMetadata } = await import("../src/library/runtime.ts");
  const { startSubtitles } = await import("../src/subtitles/runtime.ts");
  const state = store<PlayerState>({ kind: "idle" });
  const model = startSubtitles({ state, media: { text: async () => true } });
  let attempt = 0;

  end = () => {
    state.set({ kind: "idle" });
    setLibraryMetadata(undefined);
  };

  return {
    owner,
    subtitles: model.state,
    /** Opens the library, which reads the lists. */
    library,
    /** Waits for the library to have read them all. */
    async listed() {
      await vi.waitFor(() => expect(library().state.get().loading).toBe(false));
      asked = [];
    },
    start(media: "movie" | "episode", id: string, sourceId = "home") {
      const intent: PlayIntent = {
        kind: "title",
        sourceId,
        media,
        id,
        container: "mp4",
        title: "What the screen shows",
      };

      state.set({
        kind: "playing",
        attempt: String(++attempt),
        intent,
        phase: "playing",
        positionMs: 0,
        durationMs: null,
        bufferedMs: 0,
        live: false,
        seekable: true,
        speed: 1,
        failure: null,
        tracks: [],
      });

      return JSON.stringify([sourceId, media, id, "mp4"]);
    },
  };
}

/** Panels answer at once, so a few turns of the event loop see every open request through. */
async function answered() {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** A movie list that comes when told to. */
function held() {
  let give!: (list: readonly Movie[]) => void;

  const answer = new Promise<Response>((resolve) => {
    give = (list) => resolve(Response.json(list));
  });

  movies.push(() => answer);

  return give;
}

const FILM: Movie = { stream_id: "1", name: "Blow (2001) (NL)", tmdb: "4133" };

it("names a movie by the version that plays, asking for nothing however often it starts", async () => {
  // The viewer's English version comes first, and gives the one title they share its name. Core
  // doesn't take an id with a leading zero for TMDB's, which leaves the name to search by.
  const { listed, start, subtitles } = await launch({
    home: [
      FILM,
      { stream_id: "2", name: "Blow: The True Story 4K (2002) (EN)", tmdb: "4133" },
      { stream_id: "3", name: "De Aanslag (1986) (NL)", tmdb: "0042" },
      { stream_id: "4", name: "The Assault (1987) (EN)", tmdb: "0042" },
    ],
  });

  await listed();

  for (const [id, query] of [
    ["1", { kind: "movie", tmdbId: 4133, year: 2001 }],
    ["1", { kind: "movie", tmdbId: 4133, year: 2001 }],
    ["1", { kind: "movie", tmdbId: 4133, year: 2001 }],
    ["2", { kind: "movie", tmdbId: 4133, year: 2002 }],
    ["3", { kind: "movie", title: "De Aanslag", year: 1986 }],
    ["4", { kind: "movie", title: "The Assault", year: 1987 }],
  ] as const) {
    const key = start("movie", id);
    expect(subtitles.get().title).toBeNull();
    await vi.waitFor(() => expect(subtitles.get().title).toEqual({ key, query }));
  }

  expect(asked).toEqual([]);
});

it("keeps two providers' movies of one id apart, also while one of them is removed", async () => {
  const { owner, library, listed, start, subtitles } = await launch({
    home: [FILM],
    other: [{ stream_id: "1", name: "Heat (1995)", tmdb: "949" }],
  });

  await listed();
  const key = start("movie", "1", "other");
  await vi.waitFor(() =>
    expect(subtitles.get().title).toEqual({
      key,
      query: { kind: "movie", tmdbId: 949, year: 1995 },
    }),
  );
  start("movie", "1");
  await vi.waitFor(() => expect(subtitles.get().title?.query).toMatchObject({ tmdbId: 4133 }));
  expect(asked).toEqual([]);

  // Screens show no titles until the remaining provider's lists are read again, held here.
  const give = held();
  await owner.remove("other");
  expect(library().made("movie").size("all")).toBe(0);
  start("movie", "1");
  await vi.waitFor(() => expect(subtitles.get().title?.query).toMatchObject({ tmdbId: 4133 }));
  give([FILM]);
  await vi.waitFor(() => expect(library().state.get().loading).toBe(false));
  expect(stopped).toEqual([]);
  expect(asked.toSorted()).toEqual(LISTS.map((list) => `home ${list}`).toSorted());
});

it("waits for the lists a refresh is reading instead of stopping it", async () => {
  const give = held();
  const { library, start, subtitles } = await launch({ home: [FILM] });
  library();
  await vi.waitFor(() => expect(asked).toHaveLength(4));
  start("movie", "1");
  await answered();
  expect(subtitles.get().title).toBeNull();

  give([FILM]);
  await vi.waitFor(() => expect(subtitles.get().title?.query).toMatchObject({ tmdbId: 4133 }));
  await vi.waitFor(() => expect(library().state.get().loading).toBe(false));
  expect(library().state.get().failures).toEqual([]);
  expect(library().made("movie").size("all")).toBe(1);
  expect(stopped).toEqual([]);
  expect(asked).toHaveLength(4);
});

it("waits for the refresh or the library that takes over from the one it waited for", async () => {
  held();
  held();
  const give = held();
  const { library, start, subtitles } = await launch({ home: [FILM] });
  library();
  await vi.waitFor(() => expect(asked).toHaveLength(4));
  start("movie", "1");
  await answered();
  void library().refresh();
  await vi.waitFor(() => expect(asked).toHaveLength(8));
  const { resetLibraryMetadata } = await import("../src/library/runtime.ts");
  resetLibraryMetadata();
  library();
  await answered();
  expect(subtitles.get().error).toBeNull();

  give([FILM]);
  await vi.waitFor(() => expect(subtitles.get().title?.query).toMatchObject({ tmdbId: 4133 }));
  // Each refresh stopped the one before it, and the movie stopped none.
  expect(stopped).toEqual(["home", "home"]);
  expect(asked).toHaveLength(12);
});

it("asks the provider itself once the library's own read has failed", async () => {
  movies.push(async () => new Response(null, { status: 503 }));
  const { library, listed, start, subtitles } = await launch({ home: [FILM] });
  await listed();
  expect(library().state.get().failures).toEqual(["home"]);

  start("movie", "1");
  await vi.waitFor(() => expect(subtitles.get().title?.query).toMatchObject({ tmdbId: 4133 }));
  expect(asked).toHaveLength(4);
});

it("asks for itself, without starting a library nobody opened", async () => {
  const { library, start, subtitles } = await launch({ home: [FILM] });
  start("movie", "1");
  await vi.waitFor(() => expect(subtitles.get().title?.query).toMatchObject({ tmdbId: 4133 }));
  await answered();
  expect(asked).toHaveLength(4);

  // Only opening it has it read lists of its own.
  library();
  await vi.waitFor(() => expect(asked).toHaveLength(8));
  expect(stopped).toEqual([]);
});

it("asks for nothing for an episode no opened details name, library or not", async () => {
  const { listed, start, subtitles } = await launch({ home: [FILM] });
  start("episode", "7");
  await answered();
  expect(subtitles.get()).toMatchObject({ title: null, error: null });
  expect(asked).toEqual([]);

  await listed();
  start("episode", "7");
  await answered();
  expect(subtitles.get()).toMatchObject({ title: null, error: null });
  expect(asked).toEqual([]);
});

it("takes a movie's saved subtitle record before what the library lists now", async () => {
  const { listed, start, subtitles } = await launch({ home: [FILM] });
  await listed();
  const query = { kind: "movie", title: "The name it was found by", year: 1999 };
  const key = JSON.stringify(["home", "movie", "1", "mp4"]);
  saved.set(`${encodeURIComponent(key)}.json`, JSON.stringify({ query }));
  start("movie", "1");
  await vi.waitFor(() => expect(subtitles.get().title).toEqual({ key, query }));
  expect(asked).toEqual([]);
});
