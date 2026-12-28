import { formatDate } from "@mrstreamer/core/i18n";
import { describe, expect, it, vi } from "vitest";

vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "test" } } }));

vi.mock("expo-file-system", () => ({ File: class {}, Paths: {} }));

import { mapSections, timeLeft, type MapInput } from "../src/guide/present.ts";
import { statusLines } from "../src/guide/status.ts";

// What the guide screens show from the service's answers: Map channels' sections and search, an
// ongoing programme's time left, and how a guide's row says its download stands.

const input: MapInput = {
  channels: new Map([
    [
      "estuary",
      [
        { id: "1", key: "estuary:1", title: "Estuary Max" },
        { id: "2", key: "estuary:2", title: "Kade One" },
        { id: "3", key: "estuary:3", title: "Harbour HD" },
      ],
    ],
  ]),
  mappings: new Map([
    ["estuary:3", "harbour.hd"],
    ["estuary:1042", "kade1.uk"],
    ["unread:7", "nova.tv"],
  ]),
  providers: new Map([["estuary", "Estuary Media"]]),
  categories: new Map([["estuary:2", "United Kingdom"]]),
};

const rows = (query: string) =>
  mapSections(input, query).map(({ title, data }) => [
    title,
    data.map(({ title: name, line, mapped }) => [name, line, mapped]),
  ]);

describe("Android guide screens", () => {
  it("lists mapped channels first, those no longer listed included, then the rest", () => {
    expect(rows("")).toEqual([
      [
        "Mapped",
        [
          ["Harbour HD", null, "harbour.hd"],
          ["Channel 1042", "Estuary Media · No longer listed", "kade1.uk"],
          // Its catalogue isn't read yet: nothing says it isn't listed.
          ["Channel 7", null, "nova.tv"],
        ],
      ],
      [
        "Channels",
        [
          ["Estuary Max", null, null],
          ["Kade One", "United Kingdom", null],
        ],
      ],
    ]);
  });

  it("finds channels by name or mapped guide id and leaves empty sections out", () => {
    expect(rows("kade")).toEqual([
      ["Mapped", [["Channel 1042", "Estuary Media · No longer listed", "kade1.uk"]]],
      ["Channels", [["Kade One", "United Kingdom", null]]],
    ]);
    expect(rows("nothing")).toEqual([]);
  });

  it("says what is left of a programme only while it is on", () => {
    const start = Date.UTC(2026, 10, 3, 14);
    const programme = { start, stop: start + 90 * 60_000 };
    expect(timeLeft(programme, start + 62 * 60_000)).toBe("28 min left");
    expect(timeLeft(programme, start + 30 * 60_000)).toBe("1 h left");
    expect(timeLeft(programme, start + 10 * 60_000)).toBe("1 h 20 min left");
    expect(timeLeft(programme, start - 1)).toBeNull();
    expect(timeLeft(programme, programme.stop)).toBeNull();
  });

  it("says a failed or locked guide still shows only while it is available", () => {
    const at = new Date(2026, 9, 29, 10, 12).getTime();
    const status = { activity: "idle", fetchedAt: at, stale: true } as const;

    const showing = {
      text: `Showing the guide from ${formatDate(at, "day")} ${formatDate(at, "time")}`,
    };

    const failed = { text: "The guide's server didn't answer", failed: true };
    const locked = { text: "Enter the link again", failed: true };

    const available = { ...status, availability: "available" } as const;
    expect(statusLines({ ...available, error: "network" })).toEqual([failed, showing]);
    expect(statusLines({ ...available, error: null }, true)).toEqual([locked, showing]);

    for (const availability of ["unknown", "none"] as const) {
      expect(statusLines({ ...status, availability, error: "network" })).toEqual([failed]);
      expect(statusLines({ ...status, availability, error: null }, true)).toEqual([locked]);
    }
  });

  it("shows a provider without a guide by its error, else when it last downloaded", () => {
    const at = new Date(2026, 9, 29, 10, 12).getTime();

    const none = {
      availability: "none",
      activity: "idle",
      fetchedAt: null,
      stale: true,
      error: null,
    } as const;

    expect(statusLines({ ...none, error: "unavailable" })).toEqual([
      { text: "The guide couldn't be read on this phone", failed: true },
    ]);
    expect(statusLines({ ...none, fetchedAt: at })).toEqual([
      { text: `Updated ${formatDate(at, "day")} ${formatDate(at, "time")}` },
    ]);
    expect(statusLines(none)).toEqual([{ text: "Not downloaded yet" }]);
  });
});

it.each(["xtream:abc123", "m3u:abc123"])("maps the catalogue for %s", (sourceId) => {
  const key = `${sourceId}:1`;

  const sections = mapSections(
    {
      channels: new Map([[sourceId, [{ id: "1", key, title: "News" }]]]),
      mappings: new Map(),
      providers: new Map([[sourceId, "Provider"]]),
      categories: new Map(),
    },
    "",
  );

  expect(sections[0]?.data[0]).toMatchObject({
    sourceId,
    channelId: "1",
    title: "News",
    listed: true,
  });
});
