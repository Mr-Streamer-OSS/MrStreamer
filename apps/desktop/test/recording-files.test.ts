// The files the recordings folder keeps, as read: a missing one is empty, and one this build can't
// make sense of is refused, never taken for empty, so nothing writes over it.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_KEEP_FREE } from "@mrstreamer/contracts/recordings";
import { type } from "arktype";
import { describe, expect, it } from "vitest";
import { readRules } from "../src/main/recordings/rule-store.ts";
import {
  readOurs,
  readRecordings,
  readSchedules,
  readStorage,
} from "../src/main/recordings/store.ts";
import { tempDir } from "./support.ts";

const refused = { kind: "refused" };
const none = { kind: "read", items: [] };
const channel = { subscriptionId: "a", id: "1" };
const padding = { before: 0, after: 0 };

const recording = {
  id: "r1",
  file: "News.ts",
  channel,
  channelName: "One",
  title: "News",
  start: 1,
  stop: 2,
  ended: 2,
  bytes: 3,
  status: { kind: "complete" },
};

const schedule = {
  id: "s1",
  plan: { kind: "programme", channel, title: "News", padding, start: 0, stop: 60_000 },
  channelName: "One",
  created: 1,
  through: 2,
};

const rule = { id: "u1", plan: { title: "News", channels: [channel], padding }, occurrences: [] };
const storage = { folder: "/kept", keepFree: 5, space: null };

describe.each([
  {
    name: "recordings.json",
    read: readRecordings,
    missing: none,
    unusable: refused,
    // Presence protects, whatever an older or damaged file kept there.
    held: { recordings: [recording, { ...recording, id: "r2", protected: false }] },
    items: { kind: "read", items: [recording, { ...recording, id: "r2", protected: true }] },
    mismatched: { recordings: [{ ...recording, bytes: -1 }] },
  },
  {
    name: "schedules.json",
    read: readSchedules,
    missing: none,
    unusable: refused,
    held: { schedules: [schedule] },
    items: { kind: "read", items: [schedule] },
    mismatched: { schedules: [{ ...schedule, plan: { ...schedule.plan, stop: 0 } }] },
  },
  {
    name: "storage.json",
    read: readStorage,
    missing: { keepFree: DEFAULT_KEEP_FREE, space: null },
    unusable: null,
    held: storage,
    items: storage,
    mismatched: { ...storage, space: 0 },
  },
  {
    name: "rules.json",
    read: readRules,
    missing: [],
    unusable: null,
    held: { rules: [rule] },
    items: [rule],
    mismatched: { rules: [{ ...rule, id: "" }] },
  },
])("$name", ({ name, read, missing, unusable, held, items, mismatched }) => {
  it("reads what version 1 holds, and a missing file as empty", async () => {
    const path = join(await tempDir(), name);
    expect(await read(path)).toStrictEqual(missing);
    await writeFile(path, JSON.stringify({ version: 1, ...held }));
    expect(await read(path)).toStrictEqual(items);
  });

  it.each([
    ["not JSON", "{ not json"],
    ["empty", ""],
    ["literal null", "null"],
    ["of a newer version", JSON.stringify({ version: 2, ...held })],
    ["of an older version", JSON.stringify({ version: 0, ...held })],
    ["of a version in text", JSON.stringify({ version: "1", ...held })],
    ["of no version", JSON.stringify(held)],
    ["mismatched", JSON.stringify({ version: 1, ...mismatched })],
  ])("refuses a file that is %s", async (_, text) => {
    const path = join(await tempDir(), name);
    await writeFile(path, text);
    expect(await read(path)).toStrictEqual(unusable);
  });

  it("refuses what it can't read from disk", async () => {
    const path = join(await tempDir(), name);
    await mkdir(path);
    expect(await read(path)).toStrictEqual(unusable);
  });
});

it("refuses a file when schema validation throws", async () => {
  const path = join(await tempDir(), "throwing.json");
  await writeFile(path, JSON.stringify({ version: 1 }));

  const throwing = type({ version: "1" }).pipe(() => {
    throw new RangeError("Maximum call stack size exceeded");
  });

  expect(await readOurs(path, throwing)).toStrictEqual(refused);
});
