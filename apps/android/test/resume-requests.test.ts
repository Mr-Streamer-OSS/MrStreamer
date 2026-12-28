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
          {
            id: "other",
            kind: "xtream",
            label: "Other provider",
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
import { libraryIntents } from "../src/library/intents.ts";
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
    /** Every series lists the first one's second episode file. */
    sameFile: false,
    /** The series no longer listed. */
    gone: undefined as string | undefined,
    /** The series whose details name no episode any more. */
    emptied: undefined as string | undefined,
    /** The first two series are versions of one title. */
    oneTitle: false,
  };

  /** Runs while the provider works out the details of `id`. */
  const during = { details: (_id: string): void | Promise<void> => {} };

  const answer = async (input: Parameters<typeof fetch>[0]) => {
    const query = new URL(String(input)).searchParams;
    const action = query.get("action") ?? "authenticate";

    if (action.includes("info")) {
      const id = query.get("series_id") ?? query.get("vod_id")!;
      asked.push(`${action} ${id}`);
      await during.details(id);

      if (lists.offline) throw new Error("Offline");

      if (action === "get_vod_info")
        return { info: { name: "Movie" }, movie_data: { container_extension: "mp4" } };

      if (id === lists.emptied)
        return { info: { name: `Series ${id}` }, seasons: [], episodes: {} };
      const second = lists.sameFile ? "1-2" : `${id}-2`;

      return {
        info: { name: `Series ${id}` },
        seasons: [],
        episodes: {
          "1": [
            {
              id: `${id}-1`,
              season: 1,
              episode_num: 1,
              title: "One",
              container_extension: "mp4",
            },
            {
              id: second,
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
      return ["1", "2", "3"].flatMap((id) =>
        id === lists.gone
          ? []
          : [
              {
                series_id: id,
                name: `Series ${id}`,
                tmdb: lists.oneTitle && id !== "3" ? "7" : "",
              },
            ],
      );

    return action.includes("categories") ? [] : { user_info: { auth: 1, status: "Active" } };
  };

  const login = () =>
    xtreamProvider(
      { server: "https://provider.invalid", username: randomUUID(), password: randomUUID() },
      { fetch: async (input) => Response.json(await answer(input)), userAgent: "test" },
    );

  let reader = login();
  const ids = ["source"];

  const model = libraryModel({
    language: () => "en",
    sources: () =>
      ids.map((id) => ({
        id,
        label: id,
        reader,
        catalogue: () => reader.onDemandCatalogue(),
        details: (kind: TitleKind, id: string) =>
          kind === "movie" ? reader.movieDetails(id) : reader.seriesDetails(id),
      })),
  });

  return {
    asked,
    lists,
    during,
    model,
    signInAgain: () => {
      reader = login();
    },
    /** Signs in to another provider, which lists the same. */
    addOther: () => {
      ids.push("other");

      return model.refresh();
    },
    titled: (kind: TitleKind, name: string, sourceId = "source") =>
      model
        .made(kind)
        .list("all")
        .find((title) => title.title === name && title.subscriptionId === sourceId)!,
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
  for (const name of names) {
    const before = scenario.push.mock.calls.length;
    await resumeEntry(tile(from.titled("series", name)));
    await opened(before + 1);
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
  from.lists.sameFile = true;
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

/** Plays what is on for five minutes, then answers what Continue watching has. */
async function savedAs() {
  playFiveMinutes();
  await expect.poll(() => continued()?.length).toBeGreaterThan(0);

  return continued()!.map(({ title }) => title);
}

/** The provider names each second episode's file otherwise, and Details of `name` opens again. */
async function relisted(name: string) {
  from.lists.second = "mkv";
  await from.model.details(from.titled("series", name));
  from.asked.length = 0;
}

/** Plays Next, until the series it goes on in has answered if that had to be read. */
async function playNext() {
  const read = vi.spyOn(from.model, "details");
  player.media.playNext();
  await read.mock.results[0]?.value;
  read.mockRestore();
}

it("saves Next under the series on, though an earlier one played on to the same file", async () => {
  from.lists.sameFile = true;
  await playOn("Series 1");
  await playNext();
  await playOn("Series 2");
  await playNext();
  expect(player.state.get()).toMatchObject({ intent: { id: "1-2" } });
  expect(from.asked).toEqual([]);
  expect(await savedAs()).toMatchObject([{ id: "1-2", seriesId: "2" }]);
});

it.each([
  ["was opened", false],
  ["played on to it", true],
])(
  "reads the series on once its file is named otherwise, though an earlier one with the old file %s",
  async (_, playedOn) => {
    from.lists.sameFile = true;
    await playOn("Series 1");

    if (playedOn) await playNext();
    await playOn("Series 2");
    await relisted("Series 2");
    await playNext();
    expect(player.state.get()).toMatchObject({ intent: { id: "1-2", container: "mp4" } });
    expect(from.asked).toEqual(["get_series_info 2"]);
    expect(await savedAs()).toMatchObject([{ id: "1-2", seriesId: "2" }]);
  },
);

it("saves nothing under another series while the one on can't be read, and names it on a retry", async () => {
  from.lists.sameFile = true;
  await playOn("Series 1");
  await playNext();
  await playOn("Series 2");
  await relisted("Series 2");
  const saved = vi.spyOn(viewing, "recordProgress");

  try {
    from.during.details = (id) => {
      if (id === "2") throw new Error("Offline");
    };

    await playNext();
    // Series 1 would have been asked before this answers.
    await from.model.details(from.titled("series", "Series 3"));
    expect(from.asked).toEqual(["get_series_info 2", "get_series_info 3"]);
    playFiveMinutes();
    expect(saved).not.toHaveBeenCalled();

    from.during.details = () => {};

    from.asked.length = 0;
    const now = player.state.get();

    if (now.kind !== "playing") throw new Error("idle");
    const read = vi.spyOn(from.model, "details");
    player.play(now.intent);
    await read.mock.results[0]!.value;
    expect(from.asked).toEqual(["get_series_info 2"]);
    expect(await savedAs()).toMatchObject([{ id: "1-2", seriesId: "2" }]);
  } finally {
    saved.mockRestore();
  }
});

it("asks the other series played once the one on no longer lists what plays", async () => {
  await playOn("Series 1", "Series 2");
  player.play({
    kind: "title",
    sourceId: "source",
    media: "episode",
    id: "1-2",
    container: "mkv",
    title: "Two",
  });
  await expect.poll(() => from.asked).toEqual(["get_series_info 2", "get_series_info 1"]);
  await from.model.details(from.titled("series", "Series 1"));
  expect(await savedAs()).toMatchObject([{ id: "1-2", seriesId: "1" }]);
});

/** Picks the shared episode in the Library's details of `name`, as its row does. */
function pick(name: string) {
  const title = from.titled("series", name);
  const version = title.versions[0]!;

  return libraryIntents.state.get().play!(
    {
      kind: "title",
      sourceId: "source",
      media: "episode",
      id: "1-2",
      container: "mp4",
      title: "Two",
    },
    {
      kind: "episode",
      sourceId: "source",
      titleKey: title.key,
      titleId: title.id,
      version,
      episodeId: "1-2",
    },
  );
}

/** Presses `text` in the alert Play refused a tap with. */
function answerAlert(text: string) {
  const buttons: { text: string; onPress?: () => void }[] = scenario.alert.mock.lastCall![2];
  buttons.find((button) => button.text === text)!.onPress!();
}

it("saves an episode picked in Library under its own series, though the one on lists it too", async () => {
  from.lists.sameFile = true;
  await playOn("Series 1");
  await pick("Series 2");
  expect(from.asked).toEqual(["get_series_info 2"]);
  expect(await savedAs()).toMatchObject([{ id: "1-2", seriesId: "2" }]);
});

it.each([
  ["that very file is on", true],
  ["Next then plays it", false],
])(
  "keeps an episode under the series on when resuming it for another is refused, as %s, until Try again plays it",
  async (_, isOn) => {
    from.lists.sameFile = true;
    await viewing.recordProgress(
      {
        kind: "episode",
        subscriptionId: "source",
        seriesId: "2",
        id: "1-2",
        season: 1,
        episode: 2,
      },
      100,
      1800,
      1,
    );
    await playOn("Series 1");

    if (isOn) await playNext();
    const other = tile(from.titled("series", "Series 2"));
    from.lists.gone = "2";
    await from.model.refresh();
    await resumeEntry(other);
    await expect.poll(() => scenario.alert.mock.calls.length).toBe(1);
    expect(scenario.alert.mock.lastCall![0]).toBe("File unavailable");

    if (!isOn) await playNext();
    expect(player.state.get()).toMatchObject({ intent: { id: "1-2" } });
    // The record keeps one position for a file, under the series that saved it last.
    playFiveMinutes();
    await expect
      .poll(() => continued())
      .toMatchObject([{ title: { id: "1-2", seriesId: "1" }, position: 300 }]);

    from.lists.gone = undefined;
    await from.model.refresh();
    const before = scenario.push.mock.calls.length;
    answerAlert("Try again");
    expect(await opened(before + 1)).toMatchObject({ intent: { id: "1-2", resumeAt: 95_000 } });
    playFiveMinutes();
    await expect
      .poll(() => continued())
      .toMatchObject([{ title: { id: "1-2", seriesId: "2" }, position: 300 }]);
  },
);

it.each([
  ["Try again", "Couldn't load details."],
  ["Play from beginning", "Couldn't read viewing history"],
])(
  "keeps the series on while an episode picked in Library is refused, and %s names the picked one",
  async (button, reason) => {
    from.lists.sameFile = true;
    await playOn("Series 1");
    const history = vi.spyOn(viewing, "progress");

    if (button === "Try again")
      from.during.details = () => {
        throw new Error("Offline");
      };
    else history.mockRejectedValueOnce(new Error("disk"));

    try {
      await pick("Series 2");
      expect(scenario.alert.mock.lastCall![0]).toBe(reason);
      expect(await savedAs()).toMatchObject([{ id: "1-1", seriesId: "1" }]);
      from.during.details = () => {};

      answerAlert(button);
      await opened(2);
      playFiveMinutes();
      await expect
        .poll(() => continued()?.map(({ title }) => title))
        .toMatchObject([
          { id: "1-2", seriesId: "2" },
          { id: "1-1", seriesId: "1" },
        ]);
    } finally {
      history.mockRestore();
    }
  },
);

it("saves Next under the series on when it starts before an episode picked in Library does", async () => {
  from.lists.sameFile = true;
  await playOn("Series 1");
  let answer = () => {};

  from.during.details = () =>
    new Promise<void>((done) => {
      answer = done;
    });

  const picked = pick("Series 2");
  await expect.poll(() => from.asked).toEqual(["get_series_info 2"]);
  player.media.playNext();
  answer();
  await picked;
  expect(scenario.push).toHaveBeenCalledTimes(1);
  expect(await savedAs()).toMatchObject([{ id: "1-2", seriesId: "1" }]);
});

it("saves nothing under another series once the lists drop the one on", async () => {
  from.lists.sameFile = true;
  await playOn("Series 1", "Series 2");
  from.lists.gone = "2";
  await from.model.refresh();
  const saved = vi.spyOn(viewing, "recordProgress");

  try {
    await playNext();
    expect(player.state.get()).toMatchObject({ intent: { id: "1-2" } });
    // Series 1 would have been asked before this answers.
    await from.model.details(from.titled("series", "Series 3"));
    expect(from.asked).toEqual(["get_series_info 3"]);
    playFiveMinutes();
    expect(saved).not.toHaveBeenCalled();
  } finally {
    saved.mockRestore();
  }
});

/** Resumes the first two series in turn, listed as versions of one title. */
async function playVersions() {
  from.lists.oneTitle = true;
  await from.model.refresh();

  const title = from.model
    .made("series")
    .list("all")
    .find((each) => each.versions.length === 2)!;

  for (const id of ["1", "2"]) {
    const before = scenario.push.mock.calls.length;
    const version = title.versions.find((each) => each.id === id)!;
    await resumeEntry({ ...tile(title), version });
    expect(await opened(before + 1)).toMatchObject({ intent: { id: `${id}-1` } });
  }

  await expect.poll(() => player.media.state.get().next).not.toBeNull();
  from.asked.length = 0;

  return title;
}

it("saves nothing under another version once the lists drop the one on and keep its title", async () => {
  from.lists.sameFile = true;
  const title = await playVersions();
  from.lists.gone = "2";
  from.lists.emptied = "2";
  await from.model.refresh();
  expect(from.model.title("series", title.key)?.versions).toMatchObject([{ id: "1" }]);
  const saved = vi.spyOn(viewing, "recordProgress");

  try {
    await playNext();
    expect(player.state.get()).toMatchObject({ intent: { id: "1-2" } });
    // The other version would have been asked before this answers.
    await from.model.details(from.titled("series", "Series 3"));
    expect(from.asked).toEqual(["get_series_info 3"]);
    playFiveMinutes();
    expect(saved).not.toHaveBeenCalled();
  } finally {
    saved.mockRestore();
  }
});

it("asks each version of a series that played for an episode none of their opened details name", async () => {
  const title = await playVersions();
  await player.stop();
  from.asked.length = 0;
  player.play({
    kind: "title",
    sourceId: "source",
    media: "episode",
    id: "1-2",
    container: "mkv",
    title: "Two",
  });
  await expect
    .poll(() => from.asked.toSorted())
    .toEqual(["get_series_info 1", "get_series_info 2"]);
  await from.model.details({ ...title, ...title.versions.find((each) => each.id === "1")! });
  expect(await savedAs()).toMatchObject([{ id: "1-2", seriesId: "1" }]);
});

it("knows an episode Watch plays again after a stop, whatever series was on before", async () => {
  from.lists.sameFile = true;
  await playOn("Series 1");
  await playNext();
  const first = player.state.get();

  if (first.kind !== "playing") throw new Error("idle");
  await playOn("Series 2");
  await player.stop();
  player.play(first.intent);
  expect(await savedAs()).toMatchObject([{ id: "1-2", seriesId: "1" }]);
  expect(from.asked).toEqual([]);
});

it("doesn't look for another provider's episode in the series on", async () => {
  await from.addOther();
  await playOn("Series 1");
  await from.model.details(from.titled("series", "Series 2", "other"));
  from.asked.length = 0;
  player.play({
    kind: "title",
    sourceId: "other",
    media: "episode",
    id: "2-2",
    container: "mp4",
    title: "Two",
  });
  expect(await savedAs()).toMatchObject([{ id: "2-2", subscriptionId: "other", seriesId: "2" }]);
  expect(from.asked).toEqual([]);
});
