import { CONTINUE_OFFERED } from "@mrstreamer/contracts/viewing";
import { joined, RECENT_TITLES, type AccountViewing } from "@mrstreamer/core/viewing/project";
import { describe, expect, it } from "vitest";

// Several accounts' records as one, as every store reads them.

const film = (id: string, at: number) => ({
  title: { kind: "movie" as const, id },
  position: 600,
  duration: 6000,
  finished: false,
  at,
  since: at,
});

const mark = (series: string, at: number) => ({
  mark: {
    series,
    title: {
      kind: "episode" as const,
      id: `${series}-e1`,
      seriesId: series,
      season: 1,
      episode: 1,
    },
    season: 1,
    episode: 1,
    watched: true,
    revision: at,
    at,
  },
  next: null,
});

const record = (account: string, given: Partial<AccountViewing> = {}): AccountViewing => ({
  account,
  state: { favourites: [], recent: [] },
  sequence: 0,
  placed: () => ({ favourites: new Map(), recent: new Map() }),
  continueWatching: [],
  recentTitles: [],
  marked: [],
  ...given,
});

/** `count` times, the latest first, two apart and ending at `last`. */
const times = (count: number, last: number) =>
  Array.from({ length: count }, (_, index) => last + 2 * (count - 1 - index));

const progressIds = (list: ReturnType<typeof joined>["recentTitles"]) =>
  list.map(({ account, progress }) => `${account}:${progress.title.id}`);

describe("joined", () => {
  it("orders channels by the events that placed them, whichever account they are of", () => {
    const { favourites, recent } = joined([
      record("a", {
        state: { favourites: ["1", "2"], recent: ["2", "1"] },
        placed: () => ({
          favourites: new Map([
            ["1", 1],
            ["2", 4],
          ]),
          recent: new Map([
            ["2", 8],
            ["1", 5],
          ]),
        }),
      }),
      record("b", {
        state: { favourites: ["1"], recent: ["1"] },
        placed: () => ({ favourites: new Map([["1", 3]]), recent: new Map([["1", 7]]) }),
      }),
    ]);

    expect(favourites).toEqual([
      { account: "a", id: "1" },
      { account: "b", id: "1" },
      { account: "a", id: "2" },
    ]);
    expect(recent).toEqual([
      { account: "a", id: "2" },
      { account: "b", id: "1" },
      { account: "a", id: "1" },
    ]);
  });

  it("gives titles and marks most recent first, and ties in the order of the accounts", () => {
    const a = [film("late", 30), film("tied", 20)];
    const b = [film("latest", 40), film("tied", 20), film("early", 10)];

    const viewing = joined([
      record("b", { continueWatching: b, recentTitles: b, marked: [mark("s", 20)] }),
      record("a", { continueWatching: a, recentTitles: a, marked: [mark("n", 30), mark("s", 20)] }),
    ]);

    const order = ["b:latest", "a:late", "b:tied", "a:tied", "b:early"];
    expect(progressIds(viewing.continueWatching)).toEqual(order);
    expect(progressIds(viewing.recentTitles)).toEqual(order);
    expect(viewing.marked).toEqual([
      { account: "a", ...mark("n", 30) },
      { account: "b", ...mark("s", 20) },
      { account: "a", ...mark("s", 20) },
    ]);
  });

  it("cuts what several accounts give together to what one gives", () => {
    const each = (account: string, last: number) =>
      record(account, {
        continueWatching: times(CONTINUE_OFFERED, last).map((at) => film(`${at}`, at)),
        recentTitles: times(RECENT_TITLES, last).map((at) => film(`${at}`, at)),
        marked: times(CONTINUE_OFFERED, last).map((at) => mark(`${at}`, at)),
      });

    const viewing = joined([each("a", 1), each("b", 2)]);

    /** The latest `count` of both accounts' times, which take turns. */
    const latest = (count: number) =>
      Array.from({ length: count }, (_, index) => 2 * count - index);

    expect(viewing.continueWatching.map(({ progress }) => progress.at)).toEqual(latest(100));
    expect(viewing.marked.map(({ mark }) => mark.at)).toEqual(latest(100));
    expect(viewing.recentTitles.map(({ progress }) => progress.at)).toEqual(latest(32));
  });

  it("keeps one account's lists as stored, without asking where its channels stand", () => {
    const viewing = joined([
      record("a", {
        state: { favourites: ["2", "1"], recent: ["1", "3"] },
        sequence: 6,
        placed: () => {
          throw new Error("asked where one account's channels stand");
        },
        continueWatching: [film("1", 10), film("2", 20)],
        marked: [mark("s", 10), mark("n", 20)],
      }),
    ]);

    expect(viewing).toEqual({
      favourites: [
        { account: "a", id: "2" },
        { account: "a", id: "1" },
      ],
      recent: [
        { account: "a", id: "1" },
        { account: "a", id: "3" },
      ],
      continueWatching: [
        { account: "a", progress: film("1", 10) },
        { account: "a", progress: film("2", 20) },
      ],
      marked: [
        { account: "a", ...mark("s", 10) },
        { account: "a", ...mark("n", 20) },
      ],
      recentTitles: [],
      sequence: 6,
    });
  });

  it("stands at the highest sequence of its accounts, and at 0 without any", () => {
    const sequences = [3, 9, 5].map((sequence) => record(`${sequence}`, { sequence }));

    expect(joined(sequences).sequence).toBe(9);
    expect(joined([]).sequence).toBe(0);
  });
});
