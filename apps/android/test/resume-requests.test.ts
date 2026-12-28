import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Json } from "@mrstreamer/contracts/json";
import type { Title, TitleKind } from "@mrstreamer/contracts/ondemand";
import { xtreamProvider } from "@mrstreamer/core/xtream";
import { libraryModel, type LibraryModel } from "../src/library/model.ts";

const scenario = vi.hoisted(() => ({
  model: undefined as LibraryModel | undefined,
  saved: null as Json,
  push: vi.fn(),
  alert: vi.fn(),
}));

vi.mock("expo-router", () => ({ router: { push: scenario.push } }));

vi.mock("react-native", () => ({ Alert: { alert: scenario.alert } }));

vi.mock("expo", () => ({
  requireNativeModule: () => {
    throw new Error("native unavailable");
  },
}));

vi.mock("../src/bootstrap/sources.ts", async () => {
  const { store } = await import("../src/platform/store.ts");

  return {
    sources: {
      state: store({
        kind: "ready",
        sources: [
          {
            id: "source",
            kind: "xtream",
            label: "Test provider",
            channels: { kind: "ready", rows: [] },
          },
        ],
      }),
    },
  };
});

vi.mock("../src/library/runtime.ts", () => ({ library: () => scenario.model! }));

vi.mock("../src/platform/storage.ts", () => ({
  readJsonStrict: () => structuredClone(scenario.saved),
  writeJson: (_: string, value: Json) => {
    scenario.saved = structuredClone(value);
  },
}));

vi.mock("../src/player/instance.ts", async () => {
  const { playerOwner } = await import("../src/player/player.ts");

  return {
    player: playerOwner(
      {
        admit: async () => true,
        pause: async () => true,
        resume: async () => true,
        seek: async () => true,
        setSpeed: async () => true,
        setQuality: async () => true,
        stop: async () => true,
        addListener: () => ({ remove() {} }),
      },
      async () => ({
        url: "https://fixture.invalid/file",
        headers: {},
        format: "progressive",
        mode: "title",
        startMs: 0,
      }),
    ),
  };
});

import { resumeEntry, startViewing, viewing } from "../src/home/index.ts";
import type { Continuing } from "../src/home/model.ts";
import { startPlayEntries } from "../src/play-entry/runtime.ts";
import { player } from "../src/player/instance.ts";

/** Three series of two episodes and a movie, from the real Xtream adapter over a counted HTTP. */
function provider() {
  /** The details requests the provider got: "get_series_info 1". */
  const asked: string[] = [];

  const lists = {
    offline: false,
    /** The file type the lists name for the movie, and the details for each second episode. */
    movie: "mp4" as string | undefined,
    second: "mp4",
    /** Every series lists the first one's episode files. */
    sameFiles: false,
  };

  /** Runs while the provider works out a details answer. */
  const during = { details: (): void | Promise<void> => {} };

  const answer = async (input: Parameters<typeof fetch>[0]) => {
    const query = new URL(String(input)).searchParams;
    const action = query.get("action") ?? "authenticate";

    if (action.includes("info")) {
      const id = query.get("series_id") ?? query.get("vod_id")!;
      asked.push(`${action} ${id}`);
      await during.details();

      if (lists.offline) throw new Error("Offline");

      if (action === "get_vod_info")
        return { info: { name: "Movie" }, movie_data: { container_extension: "mp4" } };
      const files = lists.sameFiles ? "1" : id;

      return {
        info: { name: `Series ${id}` },
        seasons: [],
        episodes: {
          "1": [
            {
              id: `${files}-1`,
              season: 1,
              episode_num: 1,
              title: "One",
              container_extension: "mp4",
            },
            {
              id: `${files}-2`,
              season: 1,
              episode_num: 2,
              title: "Two",
              container_extension: lists.second,
            },
          ],
        },
      };
    }

    if (action === "get_vod_streams")
      return [{ stream_id: 9, name: "Movie", container_extension: lists.movie }];

    if (action === "get_series")
      return ["1", "2", "3"].map((id) => ({ series_id: id, name: `Series ${id}` }));

    return action.includes("categories") ? [] : { user_info: { auth: 1, status: "Active" } };
  };

  const login = () =>
    xtreamProvider(
      { server: "https://provider.invalid", username: randomUUID(), password: randomUUID() },
      { fetch: async (input) => Response.json(await answer(input)), userAgent: "test" },
    );

  let reader = login();

  const model = libraryModel({
    language: () => "en",
    sources: () => [
      {
        id: "source",
        label: "Test provider",
        reader,
        catalogue: () => reader.onDemandCatalogue(),
        details: (kind: TitleKind, id: string) =>
          kind === "movie" ? reader.movieDetails(id) : reader.seriesDetails(id),
      },
    ],
  });

  return {
    asked,
    lists,
    during,
    model,
    signInAgain: () => {
      reader = login();
    },
    titled: (kind: TitleKind, name: string) =>
      model
        .made(kind)
        .list("all")
        .find((title) => title.title === name)!,
  };
}

let from: ReturnType<typeof provider>;
let stops: (() => void)[] = [];

beforeEach(async () => {
  from = provider();
  scenario.model = from.model;
  await from.model.refresh();
  stops = [startViewing(), startPlayEntries()];
  await expect.poll(() => viewing.state.get().kind).toBe("ready");
});

afterEach(async () => {
  for (const stop of stops) stop();
  await player.stop();
  await viewing.dispose();
  from.model.dispose();
  scenario.saved = null;
  scenario.push.mockReset();
  scenario.alert.mockReset();
});

/** A Continue watching tile, as Home drew it. */
const tile = (title: Title): Continuing => ({
  key: title.key,
  title,
  version: title.versions[0]!,
  progress: null,
  line: "",
  done: null,
  artworkUrl: null,
});

/** What plays, once Watch opened for it the `times`th time. */
async function opened(times = 1) {
  await expect.poll(() => scenario.push.mock.calls.length).toBe(times);

  return player.state.get();
}

/** The player has played five minutes of what is on. */
const playFiveMinutes = () =>
  player.state.set((now) =>
    now.kind === "playing"
      ? { ...now, phase: "playing", positionMs: 300_000, durationMs: 1_800_000 }
      : now,
  );

const continued = () => viewing.state.get().viewing?.continueWatching;

it.each([
  ["movie", "Movie", "get_vod_info 9", "9"],
  ["series", "Series 1", "get_series_info 1", "1-1"],
] as const)(
  "asks the provider once for a resumed %s, and afresh at the next tap",
  async (kind, name, request, id) => {
    const entry = tile(from.titled(kind, name));

    expect(await resumeEntry(entry)).toBe("played");
    expect(await opened()).toMatchObject({ intent: { id, container: "mp4", resumeAt: 0 } });
    expect(from.asked).toEqual([request]);

    expect(await resumeEntry(entry)).toBe("played");
    await opened(2);
    expect(from.asked).toEqual([request, request]);
    expect(scenario.alert).not.toHaveBeenCalled();
  },
);

it("offers Next from the details a resumed series was read with", async () => {
  await resumeEntry(tile(from.titled("series", "Series 2")));
  await opened();
  await expect.poll(() => player.media.state.get().next?.intent.id).toBe("2-2");
  expect(from.asked).toEqual(["get_series_info 2"]);
});

it("refuses a resumed file the lists now name otherwise, and Try again asks the provider afresh", async () => {
  const entry = tile(from.titled("movie", "Movie"));
  from.lists.movie = "mkv";
  await from.model.refresh();

  await resumeEntry(entry);
  await expect.poll(() => scenario.alert.mock.calls.length).toBe(1);
  expect(scenario.alert.mock.calls[0]![0]).toBe("File unavailable");
  expect(scenario.push).not.toHaveBeenCalled();
  expect(player.state.get().kind).toBe("idle");
  expect(from.asked).toHaveLength(1);

  // The lists leave the file type to the details, which only a read of its own can answer.
  from.lists.movie = undefined;
  await from.model.refresh();
  const buttons: { text: string; onPress?: () => void }[] = scenario.alert.mock.calls[0]![2];
  buttons.find((button) => button.text === "Try again")!.onPress!();
  expect(await opened()).toMatchObject({ intent: { id: "9", container: "mp4" } });
  expect(from.asked).toHaveLength(2);
});

it("refuses a resumed version the lists no longer have", async () => {
  const entry = tile(from.titled("series", "Series 1"));
  const gone = { ...entry.title.versions[0]!, id: "4" };

  expect(
    await resumeEntry({ ...entry, version: gone, title: { ...entry.title, versions: [gone] } }),
  ).toBe("played");
  await expect.poll(() => scenario.alert.mock.calls.length).toBe(1);
  expect(scenario.alert.mock.calls[0]![0]).toBe("File unavailable");
  expect(scenario.push).not.toHaveBeenCalled();
  expect(player.state.get().kind).toBe("idle");
});

it.each([
  ["movie", "Movie"],
  ["series", "Series 1"],
] as const)(
  "opens Details for a %s whose details fail or are of a login since replaced",
  async (kind, name) => {
    const entry = tile(from.titled(kind, name));
    from.lists.offline = true;
    expect(await resumeEntry(entry)).toBe("details");
    from.lists.offline = false;
    from.during.details = from.signInAgain;
    expect(await resumeEntry(entry)).toBe("details");
    expect(from.asked).toHaveLength(2);
    expect(scenario.alert).not.toHaveBeenCalled();
    expect(scenario.push).not.toHaveBeenCalled();
    expect(player.state.get().kind).toBe("idle");
  },
);

it("opens Details when the login is replaced while a series' history is read", async () => {
  const episodes = vi.spyOn(viewing, "episodes").mockImplementationOnce(async () => {
    from.signInAgain();

    return { progress: [], marks: [], undoable: null };
  });

  try {
    expect(await resumeEntry(tile(from.titled("series", "Series 1")))).toBe("details");
    expect(episodes).toHaveBeenCalledTimes(1);
    expect(player.state.get().kind).toBe("idle");
  } finally {
    episodes.mockRestore();
  }
});

/** Resumes each series in turn, then plays the last one's next episode. */
async function playOn(...names: string[]) {
  for (const [at, name] of names.entries()) {
    await resumeEntry(tile(from.titled("series", name)));
    await opened(at + 1);
  }

  await expect.poll(() => player.media.state.get().next).not.toBeNull();
  from.asked.length = 0;
}

it("saves a next episode after three series without asking the provider for any", async () => {
  await playOn("Series 1", "Series 2", "Series 3");
  from.lists.offline = true;
  player.media.playNext();
  expect(player.state.get()).toMatchObject({ intent: { id: "3-2" } });
  playFiveMinutes();

  await expect.poll(() => continued()?.length).toBe(1);
  expect(continued()![0]).toMatchObject({
    title: {
      kind: "episode",
      subscriptionId: "source",
      seriesId: "3",
      id: "3-2",
      season: 1,
      episode: 2,
    },
    position: 300,
  });
  expect(from.asked).toEqual([]);
});

it("saves a next episode under the series that plays, though one opened before lists the same file", async () => {
  from.lists.sameFiles = true;
  await playOn("Series 1", "Series 2");
  player.media.playNext();
  playFiveMinutes();
  await expect
    .poll(() => continued()?.map(({ title }) => title))
    .toMatchObject([{ id: "1-2", seriesId: "2" }]);
});

it("reads the series played for a next episode the opened details don't name", async () => {
  await playOn("Series 1");
  // Details opened since name the file otherwise than the Next they were offered with.
  from.lists.second = "mkv";
  await from.model.details(from.titled("series", "Series 1"));
  expect(from.model.playbackEpisode("source", "1-2", "mp4")).toBeNull();
  from.asked.length = 0;
  const read = vi.spyOn(from.model, "details");
  player.media.playNext();
  expect(read).toHaveBeenCalledTimes(1);
  await read.mock.results[0]!.value;
  expect(from.asked).toEqual(["get_series_info 1"]);
  playFiveMinutes();
  await expect
    .poll(() => continued()?.map(({ title }) => title))
    .toMatchObject([{ id: "1-2", seriesId: "1", season: 1, episode: 2 }]);
});
