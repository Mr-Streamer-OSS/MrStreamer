import type { Json } from "@mrstreamer/contracts/json";
import { TMDB_EXPIRE_MS } from "@mrstreamer/core/metadata/policy";
import { type } from "arktype";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAndroidMetadata } from "../src/library/metadata.ts";

const NOW = 1_793_700_100_000;
const AT = NOW - 1000;

const known = {
  at: AT,
  genres: [18],
  language: "en",
  popularity: 40,
  rating: 8.2,
  votes: 450,
  collection: null,
  backdrop: "/backdrop.jpg",
  names: { en: "Harbour Lights" },
  original: "Harbour Lights",
};

const answer = () =>
  new Response(JSON.stringify({ id: 1, title: "Quiet Pier", original_language: "en" }), {
    headers: { "Content-Type": "application/json" },
  });

/**
 * Whether the cached row alone settles its movie. A corrupt neighbour makes the shared store drop
 * the file, so only the rows Android recorded as missing count. TMDB answers a newer movie at
 * once, while the row's own request still waits for its turn on the held timer: Home is ready
 * then if the row was recorded, and still fetching if not.
 */
async function recordedAsMissing(row: Json): Promise<boolean> {
  const requested: string[] = [];

  const port = createAndroidMetadata({
    key: "test-key",
    api: "http://tmdb.test/3",
    region: "US",
    now: () => NOW,
    read: async () => ({ version: 1, entries: { "movie:1": row, "movie:9": "corrupt" } }),
    write: async () => {},
    fetch: async (input) => {
      requested.push(new URL(String(input)).pathname);

      return answer();
    },
  })!;

  try {
    const answered = new Promise<void>((resolve) => {
      port.subscribe(() => {
        if (port.revision() > 0) resolve();
      });
    });

    port.want?.(
      [
        { kind: "movie", tmdbId: "1", addedAt: 1 },
        { kind: "movie", tmdbId: "2", addedAt: 2 },
      ],
      "en",
    );
    await answered;
    expect(requested).toEqual(["/3/movie/2"]);

    return port.lookupState?.() === "ready";
  } finally {
    await port.close?.();
  }
}

describe("Android's cached TMDB answers", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const rows: readonly (readonly [name: string, row: Json, recorded: boolean])[] = [
    ["a movie TMDB doesn't have", { missing: true, at: AT }, true],
    ["extra fields", { missing: true, at: AT, genres: [18], later: { deep: [null] } }, true],
    ["a time in the future", { missing: true, at: NOW + 1000 }, true],
    ["the last moment before it expires", { missing: true, at: NOW - TMDB_EXPIRE_MS + 1 }, true],
    ["the moment it expires", { missing: true, at: NOW - TMDB_EXPIRE_MS }, false],
    ["time zero", { missing: true, at: 0 }, false],
    ["a movie TMDB knows", known, false],
    ["a movie with only a time", { at: AT }, false],
    ["no time", { missing: true }, false],
    ["missing: false", { missing: false, at: AT }, false],
    ["missing: null", { missing: null, at: AT }, false],
    ["missing: 1", { missing: 1, at: AT }, false],
    ['missing: "true"', { missing: "true", at: AT }, false],
    ["a time in text", { missing: true, at: String(AT) }, false],
    ["a null time", { missing: true, at: null }, false],
    ["a time in a list", { missing: true, at: [AT] }, false],
    ["a NaN time", { missing: true, at: Number.NaN }, false],
    ["an endless time", { missing: true, at: Number.POSITIVE_INFINITY }, true],
    ["an endlessly old time", { missing: true, at: Number.NEGATIVE_INFINITY }, false],
    ["an empty object", {}, false],
    ["null", null, false],
    ["an empty list", [], false],
    ["a list holding the row", [{ missing: true, at: AT }], false],
    ["text", "missing", false],
    ["a number", AT, false],
    ["true", true, false],
  ];

  // What the app did before it stopped building errors: call the type and look for errors.
  const Reference = type({ missing: "true", at: "number" });

  it.each(rows)("reads %s as calling the type did", async (_name, row, recorded) => {
    const called = Reference(row);
    expect(await recordedAsMissing(row)).toBe(recorded);
    expect(!(called instanceof type.errors) && NOW - called.at < TMDB_EXPIRE_MS).toBe(recorded);
  });

  it("loads a valid cache without building a validation error", async () => {
    const built = vi.spyOn(type.errors.prototype, "add");
    Reference(known);
    expect(built).toHaveBeenCalled();
    built.mockClear();

    const entries: Record<string, Json> = { "movie:missing": { missing: true, at: AT } };

    for (let id = 0; id < 200; id++) entries[`movie:${id}`] = known;

    const port = createAndroidMetadata({
      key: "test-key",
      region: "US",
      now: () => NOW,
      read: async () => ({
        version: 1,
        entries,
        services: { region: "US", at: AT, movie: [], tv: [] },
      }),
      write: async () => {},
      fetch: async () => {
        throw new Error("Every title is cached");
      },
    })!;

    try {
      port.want?.(
        ["missing", "0", "199"].map((tmdbId) => ({ kind: "movie", tmdbId, addedAt: 1 })),
        "en",
      );
      await vi.waitFor(() => expect(port.lookupState?.()).toBe("ready"));
      expect(port.facts?.get("movie", "199")).not.toBeNull();
      expect(built).not.toHaveBeenCalled();
    } finally {
      await port.close?.();
    }
  });
});
