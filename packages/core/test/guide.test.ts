import { type } from "arktype";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { afterEach, describe, expect, it } from "vitest";
import { AppFailure } from "@mrstreamer/contracts/errors";
import {
  GUIDE_RANGE,
  GUIDE_SCHEDULE,
  type GuideSearchPage,
  type GuideSearchPageInput,
} from "@mrstreamer/contracts/guide";
import { ipcInputs } from "@mrstreamer/contracts/ipc";
import type { LiveChannel } from "@mrstreamer/contracts/library";
import { failedWith } from "../src/failure.ts";
import { guideAddress } from "../src/guide/address.ts";
import { xmltvDocument } from "../src/guide/document.ts";
import {
  buildGuideIndex,
  eachMatch,
  openGuideIndex,
  searchEach,
  searchFirst,
  type GuideBuild,
  type GuideIndex,
  type GuideSearching,
} from "../src/guide/index-file.ts";
import { GUIDE_KEPT, GUIDE_LIMITS } from "../src/guide/limits.ts";
import {
  coverage,
  guideChannelsAt,
  guideRef,
  guidesOf,
  listingsAt,
  mapChannel,
  mappedChannels,
  OWN_GUIDE,
  programmeAt,
  rangeAt,
  scheduleAt,
  searchAt,
  searchPageAt,
  searchChannelsAt,
  unresolvedMappings,
  type GuideMapping,
  type MappedChannels,
} from "../src/guide/programmes.ts";
import {
  Guide,
  GUIDE_ARCHIVE_MS,
  GuideAddresses,
  GuideCatalogue,
  GuideIndexer,
  GuideSearcher,
  GuideSource,
  GuideStore,
  type GuideDocument,
  type StoredConfig,
  type StoredSource,
} from "../src/guide/service.ts";
import { xmltvReader, type XmltvChannel, type XmltvProgramme } from "../src/guide/xmltv.ts";

/** Noon on a day in October 2026, in UTC. */
const NOON = Date.UTC(2026, 9, 2, 12);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** `bytes` as a sender splits them: in pieces of `size`. */
async function* pieces(bytes: Uint8Array | string, size = 64 * 1024): AsyncGenerator<Uint8Array> {
  const all = type.keywords.string.root.allows(bytes) ? Buffer.from(bytes) : bytes;

  for (let at = 0; at < all.length; at += size) yield all.subarray(at, at + size);
}

/** `document` as a sender splits it, all at once: in pieces of `size`. */
function* slices(document: string, size: number): Generator<Uint8Array> {
  const all = Buffer.from(document);

  for (let at = 0; at < all.length; at += size) yield all.subarray(at, at + size);
}

async function text(document: AsyncIterable<Uint8Array>): Promise<string> {
  const read: Uint8Array[] = [];

  for await (const piece of document) read.push(piece);

  return Buffer.concat(read).toString("utf8");
}

/** Why a guide was refused. */
async function refusal(work: Promise<unknown>) {
  const cause = await work.then(
    () => null,
    (cause: unknown) => cause,
  );

  if (cause instanceof AppFailure && cause.error.kind === "guide") return cause.error.failure;

  if (cause instanceof Error) return cause;

  throw cause ?? new Error("Expected a guide failure.");
}

const programme = (channel: string, start: string, stop: string | null, title: string) =>
  `<programme start="${start}"${stop ? ` stop="${stop}"` : ""} channel="${channel}"><title>${title}</title></programme>`;

/** A time as XMLTV writes it in UTC: "20261002130000 +0000". */
const stamp = (time: number) =>
  `${new Date(time).toISOString().slice(0, 19).replace(/[-T:]/g, "")} +0000`;

/** A programme on `channel` from one o'clock, UTC, for an hour: still to come at NOON. */
const later = (channel: string, title = "Later") =>
  programme(channel, "20261002130000 +0000", "20261002140000 +0000", title);

const tv = (...elements: string[]) => `<?xml version="1.0"?><tv>${elements.join("")}</tv>`;

describe("an XMLTV document as it arrives", () => {
  const document = tv(later("one.test"));

  it("is unpacked when it is gzip by its first bytes, however they are split, and read as it is otherwise", async () => {
    const packed = gzipSync(document);

    expect(await text(xmltvDocument(pieces(packed, 1), GUIDE_LIMITS.bytes))).toBe(document);
    expect(await text(xmltvDocument(pieces(packed), GUIDE_LIMITS.bytes))).toBe(document);
    // A guide named .xml.gz that the connection already unpacked is XML by now.
    expect(await text(xmltvDocument(pieces(document, 1), GUIDE_LIMITS.bytes))).toBe(document);
    // Packed as several members, as some tools write one.
    const members = Buffer.concat([gzipSync(document.slice(0, 20)), gzipSync(document.slice(20))]);
    expect(await text(xmltvDocument(pieces(members, 7), GUIDE_LIMITS.bytes))).toBe(document);
    expect(await text(xmltvDocument(pieces(""), GUIDE_LIMITS.bytes))).toBe("");
  });

  it("fails a gzip that stops early or is damaged, and never as a guide that just ends", async () => {
    const packed = gzipSync(tv(...Array.from({ length: 400 }, (_, at) => later(`c${at}.test`))));
    const cut = packed.subarray(0, packed.length - 12);

    const damaged = Buffer.concat([
      packed.subarray(0, 40),
      Buffer.alloc(24, 7),
      packed.subarray(64),
    ]);

    expect(await refusal(text(xmltvDocument(pieces(cut, 900), GUIDE_LIMITS.bytes)))).toEqual({
      kind: "incomplete",
    });
    expect(await refusal(text(xmltvDocument(pieces(damaged), GUIDE_LIMITS.bytes)))).toEqual({
      kind: "incomplete",
    });
  });

  it("stops at the size it may unpack to, packed small or not, and hands on nothing past it", async () => {
    const limit = 256 * 1024;
    // A megabyte that packs into about a kilobyte.
    const bomb = gzipSync(Buffer.alloc(1024 * 1024, "a"));
    expect(bomb.length).toBeLessThan(4096);
    let handed = 0;

    const counted = async (document: AsyncIterable<Uint8Array>) => {
      for await (const piece of document) handed += piece.byteLength;
    };

    expect(await refusal(counted(xmltvDocument(pieces(bomb), limit)))).toEqual({
      kind: "too-large",
      limit: "bytes",
    });
    expect(handed).toBeLessThanOrEqual(limit);
    expect(await refusal(text(xmltvDocument(pieces("a".repeat(limit + 1)), limit)))).toEqual({
      kind: "too-large",
      limit: "bytes",
    });
    expect(await text(xmltvDocument(pieces("a".repeat(limit)), limit))).toHaveLength(limit);
  });
});

describe("reading XMLTV as it arrives", () => {
  /** How a document ends and how many programmes it lists, read in pieces of `size`. */
  const read = (document: string, size: number) => {
    let programmes = 0;
    const reader = xmltvReader({ programme: () => programmes++, channel: () => {} }, 1024 * 1024);

    for (const piece of slices(document, size)) reader.push(piece);

    return { ending: reader.end(), programmes };
  };

  it("keeps text and the last used attribute when elements are split anywhere", () => {
    for (const [raw, shown] of [
      ["  News\t from\n abroad  ", "News from abroad"],
      ["News\u00a0\u00a0from  abroad ", "News from abroad"],
      ["  News <b>from</b> &amp; <![CDATA[<abroad>]]>  ", "News from & <abroad>"],
    ] as const) {
      const found: XmltvProgramme[] = [];
      const channels: XmltvChannel[] = [];

      const reader = xmltvReader(
        { programme: (entry) => found.push(entry), channel: (entry) => channels.push(entry) },
        1024 * 1024,
      );

      const document = tv(
        '<channel ignored="a=b" id="wrong" id="one&amp;only"><display-name>One</display-name></channel>',
        `<programme stop='20261002140000 +0000' ignored='x=y' channel='wrong' start='20261002130000 +0000' channel='one&amp;only'><title>${raw}</title><desc>${raw}</desc></programme>`,
      );

      for (const piece of slices(document, 7)) reader.push(piece);

      expect(channels).toEqual([{ id: "one&only", name: "One" }]);
      expect(found).toEqual([
        {
          channel: "one&only",
          start: NOON + HOUR,
          stop: NOON + 2 * HOUR,
          title: shown,
          description: shown,
        },
      ]);
    }
  });

  describe("as one whole <tv> and nothing that only reads like one", () => {
    const one = later("one.test");

    /** A programme whose description is `text`, as a CDATA section holds it. */
    const described = (text: string) =>
      later("two.test").replace("</programme>", `<desc><![CDATA[${text}]]></desc></programme>`);

    it.each<[what: string, document: string, ending: string, programmes: number]>([
      ["no opening tag", `${one}</tv>`, "not-xmltv", 1],
      ["an opening tag only in a comment", `<!-- <tv> -->${one}</tv>`, "not-xmltv", 1],
      ["another element that starts alike", `<tvirus>${one}</tv>`, "not-xmltv", 1],
      ["a guide inside a page", `<html><tv>${one}</tv></html>`, "not-xmltv", 1],
      ["a programme before it", `${one}<tv>${one}</tv>`, "not-xmltv", 2],
      ["a programme after it", `<tv>${one}</tv>${one}`, "not-xmltv", 2],
      ["a second document after it", `<tv>${one}</tv><tv>${one}</tv>`, "not-xmltv", 2],
      ["a closing tag cut short", `<tv>${one}</tv`, "incomplete", 1],
      ["another element's closing tag", `<tv>${one}</tvirus>`, "incomplete", 1],
      ["a closing tag with more in it", `<tv>${one}</tv x="1">`, "incomplete", 1],
      ["a closing tag only in a comment", `<tv>${one}<!-- </tv> -->`, "incomplete", 1],
      ["a closing tag only in CDATA", `<tv>${one}<![CDATA[</tv>]]>`, "incomplete", 1],
      [
        "cut in a description that reads like the end",
        `<tv>${one}${described("</programme></tv>").slice(0, -"]]></desc></programme>".length)}`,
        "incomplete",
        1,
      ],
      ["a second <tv> that never closes", `<tv><tv>${one}</tv>`, "incomplete", 1],
      ["an empty element for a document", '<?xml version="1.0"?><tv/>', "whole", 0],
      [
        "comments and descriptions that read like the end, before the end",
        `<tv>${one}<!-- </tv> -->${described("</programme></tv>")}</tv>`,
        "whole",
        2,
      ],
      [
        "space in the closing tag and a comment after it",
        `<tv>${one}</tv\n>\n<!-- </tv> -->`,
        "whole",
        1,
      ],
      [
        "a declaration and a DOCTYPE before it",
        `<?xml version="1.0"?>\n<!DOCTYPE tv SYSTEM "xmltv.dtd">\n<tv date="2026">${one}</tv>`,
        "whole",
        1,
      ],
    ])("%s", (_what, document, ending, programmes) => {
      // However the sender splits it: a byte at a time, mid-tag, or all at once.
      for (const size of [1, 7, 64 * 1024]) {
        expect(read(document, size)).toEqual({ ending, programmes });
      }
    });
  });
});

/** A catalogue channel by its id. */
const liveChannel = (id: string): LiveChannel => ({
  subscriptionId: "s",
  id,
  name: `Channel ${id}`,
  title: `Channel ${id}`,
  tags: [],
  number: null,
  logoUrl: null,
  categoryIds: [],
  variants: [{ id, name: `Channel ${id}`, tags: [], quality: null }],
  catchupDays: null,
});

/** Catalogue channels by their ids, each with the guide ids `ids` gives it, and `mappings`. */
function catalogueOf(
  ids: Readonly<Record<string, readonly string[]>>,
  mappings: Readonly<Record<string, GuideMapping>> = {},
): MappedChannels {
  const all = Object.keys(ids).map(liveChannel);
  const byId = new Map(all.map((channel) => [channel.id, channel]));

  return mappedChannels(
    {
      all,
      searchNames: all.map((channel) => channel.title.toLowerCase()),
      channel: (id) => byId.get(id),
      listed: (id) => byId.has(id),
      guideIdsOf: (id) => ids[id] ?? [],
    },
    mappings,
  );
}

/** `index` as a subscription's one guide, its own. */
const ownGuide = (index: GuideIndex, path = "") =>
  guidesOf([{ source: OWN_GUIDE, origin: null, index, path }], new Map());

/** A search that nothing stops. */
const stopNever = new AbortController().signal;

/** Searches run where the test runs, as the app's search worker runs them. */
const inProcess: GuideSearching = {
  first: async (search) => searchFirst(search),
  each: async (search) => searchEach(search),
};

const opened: GuideIndex[] = [];
const directories: string[] = [];

/** One owned guide scratch folder, registered even if writing or indexing fails. */
async function guideDir() {
  const dir = await mkdtemp(join(tmpdir(), "mr-streamer-guide-index-"));
  directories.push(dir);

  return dir;
}

afterEach(async () => {
  for (const guide of opened.splice(0)) guide.close();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Indexes `document` as of NOON, as an own guide unless `strict`, and opens what it wrote. */
async function index(document: string | Uint8Array, build: Partial<GuideBuild> = {}) {
  const dir = await guideDir();
  const target = join(dir, `${Math.random()}.sqlite`);
  await writeFile(join(dir, "document"), document);
  const told: number[] = [];

  const summary = await buildGuideIndex(
    {
      document: join(dir, "document"),
      target,
      previous: null,
      since: NOON,
      archive: DAY,
      strict: false,
      ...build,
    },
    (programmes) => told.push(programmes),
  );

  const guide = await openGuideIndex(target);

  if (!guide) throw new Error("The index can't be opened.");
  opened.push(guide);

  return { guide, summary, told, target };
}

describe("indexing a guide", () => {
  /** Every programme of a guide channel the index keeps, as [title, start, stop]. */
  const of = (guide: GuideIndex, id: string) => {
    const channel = guide.channels.get(id);

    return channel
      ? guide
          .range(channel, 0, Number.MAX_SAFE_INTEGER)
          .map(({ title, start, stop }) => [title, start, stop])
      : undefined;
  };

  it("lists every channel the guide names with its name, and by its id where it names none, by name", async () => {
    const { guide } = await index(
      tv(
        '<channel id="one.test"><display-name lang="en">One &amp; Only</display-name><display-name>1</display-name><icon src="http://x/1.png"/></channel>',
        "<channel id='quiet.test'><display-name><![CDATA[Quiet <TV>]]></display-name></channel>",
        '<channel id="bare.test"/>',
        later("one.test"),
        later("unnamed.test"),
        // A name given after the programmes, as some guides write their channels last.
        later("late.test"),
        '<channel id="late.test"><display-name>Late</display-name></channel>',
      ),
    );

    expect([...guide.channels.values()].map(({ id, name, until }) => [id, name, until])).toEqual([
      ["bare.test", "bare.test", null],
      ["late.test", "Late", NOON + 2 * HOUR],
      ["one.test", "One & Only", NOON + 2 * HOUR],
      ["quiet.test", "Quiet <TV>", null],
      ["unnamed.test", "unnamed.test", NOON + 2 * HOUR],
    ]);
    expect(guide.until).toBe(NOON + 2 * HOUR);
  });

  it("reads each time by its own offset, UTC without one, across midnight and a change of clocks", async () => {
    // The same instant written five ways.
    const equivalent = [
      ["offset.test", "20261002230000 +0200", "20261003000000 +0200"],
      ["colon.test", "20261002210000 +00:00", "20261002220000 +00:00"],
      ["nosec.test", "202610022100 +0000", "202610022200 +0000"],
      ["none.test", "20261002210000", "20261002220000"],
      ["minus.test", "20261002163000 -0430", "20261002173000 -0430"],
    ] as const;

    const { guide } = await index(
      tv(
        ...equivalent.map(([id, start, stop]) => programme(id, start, stop, id)),
        // Malformed timestamps are skipped without failing the document.
        programme("bad.test", "20261302210000 +0000", "20261302220000 +0000", "Bad month"),
        programme("badsec.test", "20261002210061 +0000", "20261002220000 +0000", "Bad second"),
        // Past midnight where it is broadcast, still the day before in UTC.
        programme(
          "midnight.test",
          "20261003003000 +0200",
          "20261003013000 +0200",
          "After midnight",
        ),
        // The hour Europe has twice as summer time ends: 02:30 at +0200, then 02:30 at +0100.
        programme("clocks.test", "20261025023000 +0200", "20261025030000 +0200", "Before"),
        programme("clocks.test", "20261025023000 +0100", "20261025030000 +0100", "After"),
      ),
    );

    const nine = Date.UTC(2026, 9, 2, 21);

    for (const [id] of equivalent) expect(of(guide, id)).toEqual([[id, nine, nine + HOUR]]);
    expect(of(guide, "bad.test")).toBeUndefined();
    expect(of(guide, "badsec.test")).toBeUndefined();
    expect(of(guide, "midnight.test")).toEqual([
      ["After midnight", Date.UTC(2026, 9, 2, 22, 30), Date.UTC(2026, 9, 2, 23, 30)],
    ]);
    expect(of(guide, "clocks.test")).toEqual([
      ["Before", Date.UTC(2026, 9, 25, 0, 30), Date.UTC(2026, 9, 25, 1)],
      ["After", Date.UTC(2026, 9, 25, 1, 30), Date.UTC(2026, 9, 25, 2)],
    ]);
  });

  it("lays each channel out in time order without overlaps, whatever order the guide lists it in", async () => {
    const { guide } = await index(
      tv(
        programme("one.test", stamp(NOON + 3 * HOUR), stamp(NOON + 4 * HOUR), "Third"),
        // Without an end: it runs until the next one starts.
        programme("one.test", stamp(NOON + HOUR), null, "First"),
        // The same start with an end counts once too. Releases before 0.0.13 showed this one.
        programme("one.test", stamp(NOON + HOUR), stamp(NOON + 1.5 * HOUR), "Timed again"),
        // Runs into the next one, which cuts it short.
        programme("one.test", stamp(NOON + 2 * HOUR), stamp(NOON + 5 * HOUR), "Second"),
        // The same start again counts once: the first one listed.
        programme("one.test", stamp(NOON + 2 * HOUR), stamp(NOON + 3 * HOUR), "Again"),
        // The last without an end has nothing to end it, and is left out.
        programme("one.test", stamp(NOON + 6 * HOUR), null, "Open"),
      ),
    );

    expect(of(guide, "one.test")).toEqual([
      ["First", NOON + HOUR, NOON + 2 * HOUR],
      ["Second", NOON + 2 * HOUR, NOON + 3 * HOUR],
      ["Third", NOON + 3 * HOUR, NOON + 4 * HOUR],
    ]);

    // An otherwise ordered, non-overlapping guide still drops programmes shorter than a minute
    // and keeps repeated lone-surrogate titles and channel ids readable.
    const { guide: ordered } = await index(
      tv(
        '<channel id="sur&#xD800;.test"><display-name>Named</display-name></channel>',
        programme(
          "sur&#xD800;.test",
          stamp(NOON + HOUR),
          stamp(NOON + HOUR + 30_000),
          "Sub-minute",
        ),
        programme(
          "sur&#xD800;.test",
          stamp(NOON + 2 * HOUR),
          stamp(NOON + 3 * HOUR),
          "Repeat &#xD800;",
        ),
        programme(
          "sur&#xD800;.test",
          stamp(NOON + 3 * HOUR),
          stamp(NOON + 4 * HOUR),
          "Repeat &#xD800;",
        ),
      ),
    );

    expect(ordered.channels.get("sur\uFFFD.test")?.name).toBe("Named");
    expect(of(ordered, "sur\uFFFD.test")).toEqual([
      ["Repeat \uFFFD", NOON + 2 * HOUR, NOON + 3 * HOUR],
      ["Repeat \uFFFD", NOON + 3 * HOUR, NOON + 4 * HOUR],
    ]);
  });

  it("answers now and next, a schedule and a stretch of time from the programmes on then", async () => {
    const { guide } = await index(
      tv(
        programme("one.test", stamp(NOON - 2 * HOUR), stamp(NOON - HOUR), "Morning"),
        programme("one.test", stamp(NOON - HOUR), stamp(NOON + HOUR), "Lunch"),
        programme("one.test", stamp(NOON + HOUR), stamp(NOON + 2 * HOUR), "Afternoon"),
        // A gap, then the evening.
        programme("one.test", stamp(NOON + 3 * HOUR), stamp(NOON + 4 * HOUR), "Evening"),
      ),
    );

    const channel = guide.channels.get("one.test");

    if (!channel) throw new Error("No channel.");

    const titles = (programmes: readonly { title: string }[]) =>
      programmes.map((each) => each.title);

    expect(guide.listing(channel, NOON)).toMatchObject({
      now: { title: "Lunch" },
      next: { title: "Afternoon" },
    });
    expect(guide.listing(channel, NOON + 2.5 * HOUR)).toMatchObject({
      now: null,
      next: { title: "Evening" },
    });
    expect(guide.listing(channel, NOON + 4 * HOUR)).toBeNull();
    expect(titles(guide.schedule(channel, NOON, NOON, NOON + DAY))).toEqual([
      "Lunch",
      "Afternoon",
      "Evening",
    ]);
    // The past it keeps, from the programme on at the start of the stretch.
    expect(titles(guide.range(channel, NOON - 1.5 * HOUR, NOON + HOUR))).toEqual([
      "Morning",
      "Lunch",
    ]);
    expect(titles(guide.range(channel, NOON + 2 * HOUR, NOON + 3 * HOUR))).toEqual([]);
  });

  it("keeps each row small however large the guide writes it, and no programme under a minute", async () => {
    const minute = 60_000;
    // A description cut where the character it ends on is two code units: the whole character goes.
    const description = `${"d".repeat(GUIDE_KEPT.descriptionChars - 1)}😀${"e".repeat(500)}`;

    const { guide } = await index(
      tv(
        `<channel id="one.test"><display-name>${"N".repeat(400)}</display-name></channel>`,
        `<programme start="${stamp(NOON)}" stop="${stamp(NOON + HOUR)}" channel="one.test"><title>${"T".repeat(400)}</title><desc>${description}</desc></programme>`,
        // Half a minute, and a programme cut to half a minute by the next one.
        programme("one.test", stamp(NOON + HOUR), stamp(NOON + HOUR + minute / 2), "Short"),
        programme("one.test", stamp(NOON + 2 * HOUR), stamp(NOON + 3 * HOUR), "Cut short"),
        programme("one.test", stamp(NOON + 2 * HOUR + minute / 2), stamp(NOON + 3 * HOUR), "Kept"),
        // An id longer than any a catalogue names: no channel the guide keeps.
        programme(`${"x".repeat(GUIDE_KEPT.idChars + 1)}`, stamp(NOON), stamp(NOON + HOUR), "Lost"),
      ),
    );

    const channel = guide.channels.get("one.test");

    if (!channel) throw new Error("No channel.");

    expect(channel.name).toBe("N".repeat(GUIDE_KEPT.nameChars));
    expect([...guide.channels.keys()]).toEqual(["one.test"]);
    const [first] = guide.schedule(channel, NOON, NOON, NOON + DAY);
    expect(first?.title).toBe("T".repeat(GUIDE_KEPT.titleChars));
    expect(first?.description).toBe("d".repeat(GUIDE_KEPT.descriptionChars - 1));
    expect(of(guide, "one.test")?.map(([title]) => title)).toEqual([
      "T".repeat(GUIDE_KEPT.titleChars),
      "Kept",
    ]);
  });

  it("answers a whole day of one-minute programmes where the clocks go back two hours, the one a search finds among them, and a grid's stretch without descriptions", async () => {
    const zone = process.env["TZ"];
    process.env["TZ"] = "Antarctica/Troll";

    try {
      // 25 October 2026 at Troll: +02:00 until 01:00 UTC, +00:00 after, so 26 hours long.
      const morning = new Date(2026, 9, 25).setHours(0, 0, 0, 0);
      const midnight = new Date(2026, 9, 25).setHours(24, 0, 0, 0);
      expect(midnight - morning).toBe(26 * HOUR);

      // A programme on as the day begins, then one a minute to its end.
      const { guide, target } = await index(
        tv(
          ...Array.from({ length: 26 * 60 + 2 }, (_, n) =>
            programme(
              "one.test",
              stamp(morning - MINUTE / 2 + n * MINUTE),
              stamp(morning + MINUTE / 2 + n * MINUTE),
              n === 1_400 ? "Needle" : `Minute ${n}`,
            ).replace("</programme>", `<desc>About minute ${n}</desc></programme>`),
          ),
        ),
        { since: morning, archive: 2 * DAY },
      );

      const channel = guide.channels.get("one.test");

      if (!channel) throw new Error("No channel.");

      const day = guide.schedule(channel, morning, morning, midnight);
      expect(day).toHaveLength(GUIDE_SCHEDULE.most);
      expect(day[0]?.title).toBe("Minute 0");
      expect(day.at(-1)?.title).toBe(`Minute ${26 * 60}`);
      // Those that start before the end asked for, from the one on now.
      expect(guide.schedule(channel, morning, morning, morning + 10 * MINUTE)).toHaveLength(11);
      // At least a few more when fewer do.
      expect(guide.schedule(channel, morning, morning, morning + 2 * MINUTE)).toHaveLength(
        GUIDE_SCHEDULE.atLeast,
      );

      // Late in the day, what a search of it finds.
      const [found] = [
        ...eachMatch(
          searchEach({
            path: target,
            words: ["needle"],
            at: morning,
            until: midnight,
            channels: [channel.key],
          }),
        ),
      ];

      expect(found?.later).toEqual({
        start: morning - MINUTE / 2 + 1_400 * MINUTE,
        title: "Needle",
      });
      // A grid's stretch: every slot, and what one leaves out read on its own.
      const stretch = guide.range(channel, morning, morning + GUIDE_RANGE.hours * HOUR);
      expect(stretch).toHaveLength(GUIDE_RANGE.hours * 60 + 1);
      expect(stretch[0]).toEqual({
        start: morning - MINUTE / 2,
        stop: morning + MINUTE / 2,
        title: "Minute 0",
      });
      expect(guide.programme(channel, morning + 4.5 * MINUTE)).toEqual({
        start: morning + 4.5 * MINUTE,
        stop: morning + 5.5 * MINUTE,
        title: "Minute 5",
        description: "About minute 5",
      });
      expect(guide.programme(channel, morning + 4.5 * MINUTE + 1)).toBeNull();
      expect(
        ipcInputs["guide.schedule"]().allows({
          channel: { subscriptionId: "s", id: "1" },
          from: morning,
          until: midnight,
        }),
      ).toBe(true);
    } finally {
      if (zone === undefined) delete process.env["TZ"];
      else process.env["TZ"] = zone;
    }
  });

  it("reads a day from its start, what aired among it, and a few aired and to come either side when it holds fewer", async () => {
    // Hourly, from ten hours before NOON to thirty after: "Hour -10" to "Hour 29".
    const { guide } = await index(
      tv(
        ...Array.from({ length: 40 }, (_, n) =>
          programme(
            "one.test",
            stamp(NOON + (n - 10) * HOUR),
            stamp(NOON + (n - 9) * HOUR),
            `Hour ${n - 10}`,
          ),
        ),
      ),
    );

    const channel = guide.channels.get("one.test");

    if (!channel) throw new Error("No channel.");

    const read = (from: number, until: number) =>
      guide.schedule(channel, NOON + HOUR / 2, from, until).map((programme) => programme.title);

    // The stretch asked for, what aired in it first.
    const day = read(NOON - 8 * HOUR, NOON + 12 * HOUR);
    expect(day[0]).toBe("Hour -8");
    expect(day.at(-1)).toBe("Hour 11");
    expect(day).toHaveLength(20);
    // Two aired since it began: a few more from before it.
    expect(read(NOON - 2 * HOUR, NOON + 12 * HOUR).slice(0, 7)).toEqual([
      "Hour -6",
      "Hour -5",
      "Hour -4",
      "Hour -3",
      "Hour -2",
      "Hour -1",
      "Hour 0",
    ]);
    // From now on, none aired.
    expect(read(NOON + HOUR / 2, NOON + 12 * HOUR)[0]).toBe("Hour 0");
    // Near its end, a few more to come past it.
    expect(read(NOON - 8 * HOUR, NOON + 2 * HOUR).slice(-6)).toEqual([
      "Hour 0",
      "Hour 1",
      "Hour 2",
      "Hour 3",
      "Hour 4",
      "Hour 5",
    ]);
  });

  it("keeps ended programmes for the archive window, and drops what ended before it", async () => {
    const { guide } = await index(
      tv(
        programme("one.test", stamp(NOON - DAY - 2 * HOUR), stamp(NOON - DAY - HOUR), "Too old"),
        programme("one.test", stamp(NOON - DAY + HOUR), stamp(NOON - DAY + 2 * HOUR), "Yesterday"),
        later("one.test"),
        // Programmes alone name a channel: one with nothing in the window isn't listed.
        programme("old.test", stamp(NOON - 2 * DAY), stamp(NOON - 2 * DAY + HOUR), "Gone"),
      ),
    );

    expect(of(guide, "one.test")).toEqual([
      ["Yesterday", NOON - DAY + HOUR, NOON - DAY + 2 * HOUR],
      ["Later", NOON + HOUR, NOON + 2 * HOUR],
    ]);
    expect(guide.channels.has("old.test")).toBe(false);
  });

  it("brings along the past the next download of the same source no longer lists, for the channels it still has, and none that ends before the archive window once cut short", async () => {
    const before = await index(
      tv(
        programme("one.test", stamp(NOON - 3 * HOUR), stamp(NOON - 2 * HOUR), "Earlier"),
        programme("one.test", stamp(NOON - 2 * HOUR), stamp(NOON), "Before noon"),
        programme("gone.test", stamp(NOON - 2 * HOUR), stamp(NOON - HOUR), "Gone"),
        programme("long.test", stamp(NOON - 23 * HOUR), stamp(NOON + HOUR), "Old long"),
      ),
    );

    // Six hours on, the source lists from an hour ago only, and no longer lists one channel.
    // It begins another 20 hours ago: what came before it there ends before the archive window.
    const { guide, summary } = await index(
      tv(
        programme("one.test", stamp(NOON - HOUR), stamp(NOON + 7 * HOUR), "Long"),
        programme("one.test", stamp(NOON + 7 * HOUR), stamp(NOON + 8 * HOUR), "Evening"),
        programme("long.test", stamp(NOON - 20 * HOUR), stamp(NOON + 8 * HOUR), "New long"),
      ),
      { previous: before.target, since: NOON + 6 * HOUR },
    );

    expect(of(guide, "one.test")).toEqual([
      ["Earlier", NOON - 3 * HOUR, NOON - 2 * HOUR],
      // Cut short where the new document's first programme there begins.
      ["Before noon", NOON - 2 * HOUR, NOON - HOUR],
      ["Long", NOON - HOUR, NOON + 7 * HOUR],
      ["Evening", NOON + 7 * HOUR, NOON + 8 * HOUR],
    ]);
    expect(guide.channels.has("gone.test")).toBe(false);
    expect(of(guide, "long.test")).toEqual([["New long", NOON - 20 * HOUR, NOON + 8 * HOUR]]);
    expect(summary.programmes).toBe(5);
  });

  it("fails rather than bring nothing along when the index before is gone", async () => {
    const before = await index(tv(later("one.test")));
    await rm(before.target);

    expect(await refusal(index(tv(later("one.test")), { previous: before.target }))).toBeInstanceOf(
      Error,
    );
    // Nothing was made where the index before was.
    await expect(readFile(before.target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("shows each channel from a guide id with programmes still to come, its past from that id too, and nothing of an id that only keeps the past", async () => {
    const { guide, target } = await index(
      tv(
        programme("past.test", stamp(NOON - 2 * HOUR), stamp(NOON - HOUR), "Old news"),
        programme("future.test", stamp(NOON - HOUR), stamp(NOON + HOUR), "Current news"),
        // A channel the guide only keeps the past of.
        programme("over.test", stamp(NOON - 3 * HOUR), stamp(NOON - 2 * HOUR), "Ended news"),
      ),
    );

    // One names an id that ended before the one on now; Two names only an ended one.
    const catalogue = catalogueOf({ "1": ["past.test", "future.test"], "2": ["over.test"] });
    const guides = ownGuide(guide, target);

    expect(listingsAt(guides, catalogue, ["1", "2"], NOON)).toEqual({
      "1": { now: expect.objectContaining({ title: "Current news" }), next: null },
    });
    expect(
      (await searchAt(guides, catalogue, "news", NOON, inProcess, stopNever)).map(
        (match) => match.programme.title,
      ),
    ).toEqual(["Current news"]);
    // Only what has programmes to come is covered.
    expect((await coverage(guides, catalogue, NOON)).covered).toBe(1);
    // Two and a half hours ago, both ended ids still had programmes to come.
    expect((await coverage(guides, catalogue, NOON - 2.5 * HOUR)).covered).toBe(2);
    // A stretch of the past reads the id on now, whatever another id had then.
    expect(await rangeAt(guides, catalogue, ["1", "2"], NOON, NOON - 2.5 * HOUR, NOON)).toEqual({
      "1": [expect.objectContaining({ title: "Current news" })],
    });
  });

  it("answers repeated coverage requests correctly", async () => {
    const ids = Array.from({ length: 3 }, (_, n) => `c${n}.test`);

    const { guide } = await index(
      tv(...ids.map((id) => programme(id, stamp(NOON), stamp(NOON + HOUR), "Show"))),
    );

    const catalogue = catalogueOf(
      Object.fromEntries(ids.map((_, n) => [String(n), [`c${n}.test`]])),
    );

    const guides = ownGuide(guide);

    const answers = await Promise.all([
      coverage(guides, catalogue, NOON),
      coverage(guides, catalogue, NOON),
    ]);

    expect(answers.map((each) => each.covered)).toEqual([3, 3]);
    expect((await coverage(guides, catalogue, NOON + 1)).covered).toBe(3);
  });

  it("gives each channel of a grid's page the stretch of the guide channel it shows, also when several show one", async () => {
    const { guide } = await index(
      tv(
        programme("shared.test", stamp(NOON), stamp(NOON + HOUR), "Shared"),
        programme("own.test", stamp(NOON), stamp(NOON + HOUR), "Own"),
      ),
    );

    const catalogue = catalogueOf({
      "1": ["shared.test"],
      "2": ["shared.test"],
      "3": ["shared.test"],
      "4": ["own.test"],
    });

    const page = await rangeAt(
      ownGuide(guide),
      catalogue,
      ["1", "2", "3", "4"],
      NOON,
      NOON,
      NOON + HOUR,
    );

    const shared = [
      {
        start: NOON,
        stop: NOON + HOUR,
        title: "Shared",
        guide: guideRef(OWN_GUIDE, "shared.test"),
      },
    ];

    expect(page).toEqual({
      "1": shared,
      "2": shared,
      "3": shared,
      "4": [
        { start: NOON, stop: NOON + HOUR, title: "Own", guide: guideRef(OWN_GUIDE, "own.test") },
      ],
    });
  });

  it("finds programmes whose title has every word, on the channels asked, on now first and as far as it is asked to look", async () => {
    const { guide, target } = await index(
      tv(
        programme("one.test", stamp(NOON - HOUR), stamp(NOON + HOUR), "Évening News"),
        programme("one.test", stamp(NOON + HOUR), stamp(NOON + 2 * HOUR), "Sport"),
        programme("two.test", stamp(NOON + 2 * DAY), stamp(NOON + 2 * DAY + HOUR), "Late news"),
        programme("two.test", stamp(NOON - 3 * HOUR), stamp(NOON - 2 * HOUR), "Old news"),
        // On since long before the others: a day's rolling coverage.
        programme("three.test", stamp(NOON - 20 * HOUR), stamp(NOON + 4 * HOUR), "Rolling news"),
      ),
    );

    const keys = (ids: string[]) => ids.map((id) => guide.channels.get(id)?.key ?? 0);
    const all = ["one.test", "two.test", "three.test"];

    const first = (words: string[], ids = all, limit = 50) =>
      searchFirst({ path: target, words, at: NOON, channels: keys(ids), limit }).map(
        (found) => found.programme.title,
      );

    const each = (words: string[], until: number, ids = all) =>
      Object.fromEntries(
        [
          ...eachMatch(searchEach({ path: target, words, at: NOON, until, channels: keys(ids) })),
        ].map(({ channel, now, later }) => [
          guide.channel(channel)?.id,
          { now, later: later?.title },
        ]),
      );

    // On now first, then by start.
    expect(first(["news"])).toEqual(["Rolling news", "Évening News", "Late news"]);
    expect(first(["evening", "news"])).toEqual(["Évening News"]);
    expect(first(["news"], all, 1)).toEqual(["Rolling news"]);
    expect(first(["weather"])).toEqual([]);
    // Only the channels asked for.
    expect(first(["news"], ["two.test"])).toEqual(["Late news"]);
    expect(first(["news"], ["three.test"])).toEqual(["Rolling news"]);
    // Each channel's on now and first later one, as far as `until`.
    expect(each(["news"], NOON + DAY)).toEqual({
      "one.test": { now: true, later: undefined },
      "three.test": { now: true, later: undefined },
    });
    expect(each(["news"], NOON + 3 * DAY)).toMatchObject({ "two.test": { later: "Late news" } });
  });

  it("finds the first of programmes that start together on the channel the guide keys first, past a page of titles", async () => {
    // c0 is keyed first. Fifty programmes start together on the others; its own, as early,
    // has a title read pages of titles later.
    const { guide, target } = await index(
      tv(
        '<channel id="c0"/>',
        ...Array.from({ length: 50 }, (_, n) =>
          programme(`c${n + 1}`, stamp(NOON + HOUR), stamp(NOON + 2 * HOUR), "News early"),
        ),
        ...Array.from({ length: 10_000 }, (_, n) =>
          programme(
            "filler.test",
            stamp(NOON + n * HOUR),
            stamp(NOON + (n + 1) * HOUR),
            `Filler ${n}`,
          ),
        ),
        programme("c0", stamp(NOON + HOUR), stamp(NOON + 2 * HOUR), "News late"),
      ),
    );

    const keys = Array.from({ length: 51 }, (_, n) => guide.channels.get(`c${n}`)?.key ?? 0);

    const found = searchFirst({
      path: target,
      words: ["news"],
      at: NOON,
      channels: keys,
      limit: 50,
    });

    expect(found[0]).toMatchObject({ channel: keys[0], programme: { title: "News late" } });
    expect(found).toHaveLength(50);
  });

  it("refuses an address's answer that isn't a whole XMLTV guide with something still to come", async () => {
    const strict = (document: string) => refusal(index(document, { strict: true }));
    const whole = tv(later("one.test"));

    expect(await strict("<!doctype html><html><body>Sign in</body></html>")).toEqual({
      kind: "not-xmltv",
    });
    expect(await strict('{"error":"no such guide"}')).toEqual({ kind: "not-xmltv" });
    expect(await strict(whole.slice(0, -30))).toEqual({ kind: "incomplete" });
    expect(await strict(whole.slice(0, -"</tv>".length))).toEqual({ kind: "incomplete" });
    expect(await strict(tv())).toEqual({ kind: "empty" });
    expect(await strict(tv('<channel id="one.test"/>'))).toEqual({ kind: "empty" });
    // Ended, though within the archive window.
    expect(
      await strict(
        tv(programme("one.test", "20261002090000 +0000", "20261002100000 +0000", "Past")),
      ),
    ).toEqual({ kind: "ended" });
    expect((await index(`${whole}\n<!-- generated -->\n`, { strict: true })).guide.until).toBe(
      NOON + 2 * HOUR,
    );
  });

  it("takes an own guide as its provider sends it, packed, cut short or ended, and refuses only one without programmes", async () => {
    const whole = tv(later("one.test"));

    expect((await index(gzipSync(whole))).guide.until).toBe(NOON + 2 * HOUR);
    expect((await index(whole.slice(0, -"</tv>".length))).guide.until).toBe(NOON + 2 * HOUR);
    // Without a `<tv>` around its programmes, too.
    expect((await index(`${later("one.test")}</tvirus>`)).guide.until).toBe(NOON + 2 * HOUR);

    const ended = await index(
      tv(programme("one.test", "20261002090000 +0000", "20261002100000 +0000", "Past")),
    );

    expect(ended.guide.until).toBe(NOON - 2 * HOUR);
    expect(await refusal(index(tv()))).toEqual({ kind: "empty" });
  });

  it("refuses a guide past a limit whole, writing nothing, and reads one at it, however many programmes it has", async () => {
    const limits = { ...GUIDE_LIMITS, elementBytes: 2048, channels: 3 };

    const channels = (count: number) =>
      Array.from({ length: count }, (_, at) => `<channel id="c${at}.test"/>`);

    /** Half-hour programmes from one o'clock on, an hour apart: all still to come. */
    const programmes = (count: number, channel = () => "c0.test") =>
      Array.from({ length: count }, (_, at) => {
        const start = NOON + (at + 1) * HOUR;

        return programme(channel(), stamp(start), stamp(start + HOUR / 2), `Programme ${at}`);
      });

    const many = await index(tv(...channels(3), ...programmes(5_000)), { limits });
    expect(many.summary).toMatchObject({ channels: 3, programmes: 5_000 });
    // It says how far it got as it reads.
    expect(many.told.at(-1)).toBe(5_000);
    expect(await refusal(index(tv(...channels(4), ...programmes(1)), { limits }))).toEqual({
      kind: "too-large",
      limit: "channels",
    });
    // Channels the guide never names count too: programmes alone list them.
    let named = 0;
    expect(
      await refusal(index(tv(...programmes(4, () => `p${named++}.test`)), { limits })),
    ).toEqual({ kind: "too-large", limit: "channels" });

    const long = (bytes: number) => {
      const element = programme("c0.test", "20261002130000 +0000", "20261002140000 +0000", "");

      return element.replace("<title>", `<title>${"t".repeat(bytes - Buffer.byteLength(element))}`);
    };

    expect((await index(tv(long(2048)), { limits })).guide.until).toBe(NOON + 2 * HOUR);
    expect(await refusal(index(tv(long(2049)), { limits }))).toEqual({
      kind: "too-large",
      limit: "element",
    });
    expect(
      await refusal(
        index(gzipSync(tv(later("one.test"), "x".repeat(4096))), {
          limits: { ...limits, bytes: 1024 },
        }),
      ),
    ).toEqual({ kind: "too-large", limit: "bytes" });
  });

  it("leaves nothing where it was to write when it fails", async () => {
    const dir = await guideDir();
    await writeFile(join(dir, "document"), tv());
    const target = join(dir, "index.sqlite");
    const build = { document: join(dir, "document"), target, previous: null, since: NOON };

    expect(
      await refusal(buildGuideIndex({ ...build, archive: DAY, strict: false }, () => {})),
    ).toEqual({ kind: "empty" });
    expect(await readdir(dir)).toEqual(["document"]);
  });
});

describe("a subscription's guides in order", () => {
  /**
   * The subscription's own guide, then the sources "early" and "late": three guides that each
   * know "shared.test", with programmes for it in the last two only, and one that only "late"
   * has programmes for. The early source also competes for own.test, so own-first is observable.
   */
  const guides = async () => {
    const own = await index(
      tv(
        '<channel id="shared.test"/>',
        programme("own.test", stamp(NOON - HOUR), stamp(NOON + HOUR), "Own news"),
      ),
    );

    const early = await index(
      tv(
        programme("own.test", stamp(NOON - HOUR), stamp(NOON + HOUR), "External own"),
        programme("shared.test", stamp(NOON - HOUR), stamp(NOON + HOUR), "Early news"),
        programme("shared.test", stamp(NOON + 3 * HOUR), stamp(NOON + 4 * HOUR), "Early late"),
      ),
    );

    const late = await index(
      tv(
        programme("shared.test", stamp(NOON - HOUR), stamp(NOON + HOUR), "Late news"),
        // Where the early source has a gap: still none of it fills the early one's channel.
        programme("shared.test", stamp(NOON + HOUR), stamp(NOON + 2 * HOUR), "Late gap"),
        programme("late.test", stamp(NOON - HOUR), stamp(NOON + HOUR), "Only late news"),
      ),
    );

    return guidesOf(
      [
        { source: OWN_GUIDE, origin: null, index: own.guide, path: own.target },
        {
          source: "early",
          origin: "https://early.example",
          index: early.guide,
          path: early.target,
        },
        { source: "late", origin: "https://late.example", index: late.guide, path: late.target },
      ],
      new Map([
        ["early", "https://early.example"],
        ["late", "https://late.example"],
        ["waiting", "https://waiting.example"],
      ]),
    );
  };

  it("takes each channel whole from the first guide with programmes for it, its own guide first", async () => {
    const ordered = await guides();

    const catalogue = catalogueOf({
      "1": ["own.test"],
      "2": ["shared.test"],
      "3": ["late.test"],
      "4": ["missing.test"],
    });

    const now = listingsAt(ordered, catalogue, ["1", "2", "3", "4"], NOON);
    expect(
      Object.fromEntries(Object.entries(now).map(([id, { now: on }]) => [id, on?.title])),
    ).toEqual({ "1": "Own news", "2": "Early news", "3": "Only late news" });
    // The whole channel from the early source: its gap stays a gap.
    expect(
      scheduleAt(ordered, catalogue, "2", NOON, NOON, NOON + 6 * HOUR).map(({ title }) => title),
    ).toEqual(["Early news", "Early late"]);
    expect(
      (await rangeAt(ordered, catalogue, ["2"], NOON, NOON, NOON + 6 * HOUR))["2"],
    ).toMatchObject([
      { title: "Early news", guide: guideRef("early", "shared.test") },
      { title: "Early late" },
    ]);
    // A search finds each channel's programmes from the guide that supplies it, from all of them.
    expect(
      (await searchAt(ordered, catalogue, "news", NOON, inProcess, stopNever)).map(
        ({ channel, programme }) => [channel.id, programme.title],
      ),
    ).toEqual([
      ["1", "Own news"],
      ["2", "Early news"],
      ["3", "Only late news"],
    ]);
    expect(
      await searchChannelsAt(
        ordered,
        catalogue,
        ["1", "2", "3"],
        "news",
        NOON,
        NOON + DAY,
        inProcess,
        stopNever,
      ),
    ).toEqual({
      "1": { now: true, later: null },
      "2": { now: true, later: null },
      "3": { now: true, later: null },
    });
    const covered = await coverage(ordered, catalogue, NOON);
    expect(covered.covered).toBe(3);
    expect([...covered.bySource]).toEqual([
      [OWN_GUIDE, 1],
      ["early", 1],
      ["late", 1],
    ]);
  });

  it("reads every stretch of a channel from the guide that supplies it now, so pages of a grid agree however they are cut", async () => {
    // The own guide's last programme ended ten minutes ago; the source has one on now.
    const own = await index(
      tv(
        programme("shared.test", stamp(NOON - 3 * HOUR), stamp(NOON - 2 * HOUR), "Own earlier"),
        programme("shared.test", stamp(NOON - 2 * HOUR), stamp(NOON - 10 * MINUTE), "Own ended"),
      ),
    );

    const source = await index(
      tv(
        programme(
          "shared.test",
          stamp(NOON - 4 * HOUR),
          stamp(NOON - 90 * MINUTE),
          "Source earlier",
        ),
        programme(
          "shared.test",
          stamp(NOON - 90 * MINUTE),
          stamp(NOON + 2 * HOUR),
          "Source current",
        ),
        programme("shared.test", stamp(NOON + 2 * HOUR), stamp(NOON + 3 * HOUR), "Source later"),
      ),
    );

    const ordered = guidesOf(
      [
        { source: OWN_GUIDE, origin: null, index: own.guide, path: own.target },
        {
          source: "source",
          origin: "https://source.example",
          index: source.guide,
          path: source.target,
        },
      ],
      new Map([["source", "https://source.example"]]),
    );

    const catalogue = catalogueOf({ "1": ["shared.test"] });
    const fromSource = guideRef("source", "shared.test");

    expect(listingsAt(ordered, catalogue, ["1"], NOON)["1"]?.now?.title).toBe("Source current");
    expect(
      scheduleAt(ordered, catalogue, "1", NOON, NOON - 5 * HOUR, NOON + 5 * HOUR).map(
        ({ title }) => title,
      ),
    ).toEqual(["Source earlier", "Source current", "Source later"]);
    expect(
      (await searchAt(ordered, catalogue, "current", NOON, inProcess, stopNever)).map(
        ({ programme: found }) => found.title,
      ),
    ).toEqual(["Source current"]);

    /** The slots of the stretch, read a page at a time between `cuts`, as a grid reads them. */
    const paged = async (...cuts: number[]) => {
      const pages = await Promise.all(
        cuts
          .slice(1)
          .map(
            async (to, at) =>
              (await rangeAt(ordered, catalogue, ["1"], NOON, cuts[at] ?? to, to))["1"] ?? [],
          ),
      );

      const seen = new Map(pages.flat().map((slot) => [`${slot.guide} ${slot.start}`, slot]));

      return [...seen.values()].toSorted((one, other) => one.start - other.start);
    };

    const whole = await paged(NOON - 6 * HOUR, NOON + 6 * HOUR);
    expect(whole.map(({ title, guide }) => [title, guide])).toEqual([
      ["Source earlier", fromSource],
      ["Source current", fromSource],
      ["Source later", fromSource],
    ]);
    // Pages side by side, one wholly past and one with now: the same slots.
    expect(await paged(NOON - 6 * HOUR, NOON - HOUR, NOON + 6 * HOUR)).toEqual(whole);
    // The own guide's past isn't shown beside the source's: one guide supplies the channel.
    expect(
      (await rangeAt(ordered, catalogue, ["1"], NOON, NOON - 3 * HOUR, NOON - 2 * HOUR))["1"],
    ).toMatchObject([{ title: "Source earlier", guide: fromSource }]);
    // A slot's details come from where it came from, while that guide supplies the channel.
    const current = whole.find((slot) => slot.title === "Source current");
    expect(
      programmeAt(ordered, catalogue, "1", current?.guide ?? "", current?.start ?? 0, NOON)?.title,
    ).toBe("Source current");
    // A slot the own guide gave before the source took over has no details any more.
    const ownEnded = guideRef(OWN_GUIDE, "shared.test");
    expect(
      programmeAt(ordered, catalogue, "1", ownEnded, NOON - 2 * HOUR, NOON - 30 * MINUTE)?.title,
    ).toBe("Own ended");
    expect(programmeAt(ordered, catalogue, "1", ownEnded, NOON - 2 * HOUR, NOON)).toBeNull();
    // Coverage says when the supplier can next change: the end of the source's channel.
    expect((await coverage(ordered, catalogue, NOON)).changes).toBe(NOON + 3 * HOUR);
    expect((await coverage(ordered, catalogue, NOON - 30 * MINUTE)).changes).toBe(
      NOON - 10 * MINUTE,
    );
  });

  it("shows a mapped channel the guide channel of the guide it names, alone, and its slot's details from there", async () => {
    const ordered = await guides();

    const catalogue = catalogueOf(
      { "1": ["shared.test"], "2": [], "3": ["shared.test"], "4": ["shared.test"] },
      {
        // Past the early source, to the late one's.
        "1": { source: "late", guideId: "shared.test", name: "One" },
        "2": { source: "late", guideId: "late.test", name: "Two" },
        // To a source whose download is still to come: nothing until it is.
        "3": { source: "waiting", guideId: "shared.test", name: "Three" },
        // To a source that went: back to automatic.
        "4": { source: "gone", guideId: "x", name: "Four" },
        "9": { source: "gone", guideId: "x", name: "Nine" },
      },
    );

    const now = listingsAt(ordered, catalogue, ["1", "2", "3", "4"], NOON);
    expect(now["1"]?.now?.title).toBe("Late news");
    expect(now["2"]?.now?.title).toBe("Only late news");
    expect(now["3"]).toBeUndefined();
    expect(now["4"]?.now?.title).toBe("Early news");
    const [slot] = (await rangeAt(ordered, catalogue, ["1"], NOON, NOON, NOON + HOUR))["1"] ?? [];
    expect(slot?.guide).toBe(guideRef("late", "shared.test"));
    expect(programmeAt(ordered, catalogue, "1", slot?.guide ?? "", NOON - HOUR, NOON)?.title).toBe(
      "Late news",
    );
    // The same id in another guide isn't the channel's, nor is another channel's.
    expect(
      programmeAt(ordered, catalogue, "1", guideRef("early", "shared.test"), NOON - HOUR, NOON),
    ).toBeNull();
    expect(
      programmeAt(ordered, catalogue, "1", guideRef("late", "late.test"), NOON - HOUR, NOON),
    ).toBeNull();

    const lateRef = {
      ref: guideRef("late", "shared.test"),
      id: "shared.test",
      source: "late",
      origin: "https://late.example",
    };

    expect(mapChannel(ordered, catalogue, liveChannel("1"), NOON)).toEqual({
      id: "1",
      number: null,
      title: "Channel 1",
      shown: lateRef,
      mapped: lateRef,
      listed: true,
    });
    // The removed source and the removed provider channel both leave unresolved mappings.
    expect(unresolvedMappings(ordered, catalogue)).toBe(2);
  });

  it("lists the guides' channels to map to, each guide's in turn, with the guide it is of", async () => {
    const page = guideChannelsAt(await guides(), "shared", 0, 10, NOON);

    /** "shared.test" as the chooser lists it from `source`'s guide, the own one for null. */
    const shared = (source: string | null, origin: string | null, programmes: boolean) => ({
      ref: guideRef(source ?? OWN_GUIDE, "shared.test"),
      id: "shared.test",
      source,
      origin,
      name: "shared.test",
      programmes,
    });

    expect(page.channels).toEqual([
      shared(null, null, false),
      shared("early", "https://early.example", true),
      shared("late", "https://late.example", true),
    ]);
  });
});

describe("mappings over a catalogue", () => {
  it("finds a mapping's channel by any of its streams' ids, and keeps those of channels the provider no longer lists apart", () => {
    const three = liveChannel("3");

    const byId = new Map([
      ["3", three],
      ["30", three],
    ]);

    const mapped = mappedChannels(
      {
        all: [three],
        searchNames: ["three"],
        channel: (id) => byId.get(id),
        listed: (id) => byId.has(id) || id === "8",
        guideIdsOf: () => [],
      },
      {
        // Made under another of its streams' ids: still this channel's.
        "30": { source: OWN_GUIDE, guideId: "a", name: "Three" },
        "9": { source: OWN_GUIDE, guideId: "b", name: "Gone" },
        // One the lists hide for now is neither.
        "8": { source: OWN_GUIDE, guideId: "b", name: "Hidden" },
      },
    );

    expect([...mapped.mapped]).toEqual([["3", { source: OWN_GUIDE, guideId: "a", name: "Three" }]]);
    expect([...mapped.unlisted]).toEqual([
      ["9", { source: OWN_GUIDE, guideId: "b", name: "Gone" }],
    ]);
  });
});

describe("a guide's address", () => {
  it("is an http or https address, made whole, that names its origin and tells itself apart", () => {
    const address = guideAddress("  HTTPS://Guide.Example.org/xmltv.gz?key=s3cret#top ");

    expect(address).toEqual({
      href: "https://guide.example.org/xmltv.gz?key=s3cret",
      origin: "https://guide.example.org",
      identity: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    // The same address typed another way is the same guide; another key is another.
    expect(guideAddress("guide.example.org/xmltv.gz?key=s3cret")?.identity).toBe(address?.identity);
    expect(guideAddress("https://guide.example.org/xmltv.gz?key=other")?.identity).not.toBe(
      address?.identity,
    );
    expect(guideAddress("http://guide.example.org:8080/x")?.origin).toBe(
      "http://guide.example.org:8080",
    );
    expect(address?.identity).not.toContain("s3cret");
  });

  it("is nothing else", () => {
    for (const typed of [
      "",
      "   ",
      "ftp://guide.example.org/xmltv.xml",
      "file:///etc/passwd",
      "https://user:pass@guide.example.org/xmltv.xml",
      "https://",
      "not an address",
    ]) {
      expect(guideAddress(typed), typed).toBeNull();
    }
  });
});

describe("available-horizon guide reads", () => {
  it("pages every available day with date/channel filters and selected sources", async () => {
    const document = tv(
      ...Array.from({ length: 125 }, (_, i) =>
        programme("one.test", stamp(NOON + i * DAY), stamp(NOON + i * DAY + HOUR), "Horizon news"),
      ),
      programme("two.test", stamp(NOON), stamp(NOON + HOUR), "Other news"),
    );

    const own = await index(document);
    const external = await index(tv(later("one.test", "Wrong source news")));

    const guides = guidesOf(
      [
        { source: OWN_GUIDE, origin: null, index: own.guide, path: own.target },
        {
          source: "external",
          origin: "https://example.test",
          index: external.guide,
          path: external.target,
        },
      ],
      new Map([["external", "https://example.test"]]),
    );

    const channels = catalogueOf({ a: ["one.test"], b: ["two.test"] });
    const input = { subscriptionId: "subscription", query: "news", channels: ["a"], limit: 50 };
    const first = await searchPageAt(guides, channels, input, NOON, inProcess, stopNever);

    const second = await searchPageAt(
      guides,
      channels,
      { ...input, after: first.next! },
      NOON,
      inProcess,
      stopNever,
    );

    const third = await searchPageAt(
      guides,
      channels,
      { ...input, after: second.next! },
      NOON,
      inProcess,
      stopNever,
    );

    expect([first.matches.length, second.matches.length, third.matches.length, third.next]).toEqual(
      [50, 50, 25, null],
    );
    expect(
      new Set([...first.matches, ...second.matches, ...third.matches].map((m) => m.programme.start))
        .size,
    ).toBe(125);
    expect(third.matches.at(-1)?.programme.start).toBe(NOON + 124 * DAY);
    expect(
      first.matches.every((m) => m.channel.id === "a" && m.programme.title === "Horizon news"),
    ).toBe(true);

    const filtered = await searchPageAt(
      guides,
      channels,
      { ...input, query: "", from: NOON + DAY, until: NOON + 2 * DAY },
      NOON,
      inProcess,
      stopNever,
    );

    expect(filtered.matches.map((m) => m.programme.start)).toEqual([NOON + DAY]);

    const mapped = catalogueOf(
      { a: ["one.test"] },
      { a: { source: "external", guideId: "one.test", name: "Mapped" } },
    );

    expect(
      (await searchPageAt(guides, mapped, input, NOON, inProcess, stopNever)).matches.map(
        (m) => m.programme.title,
      ),
    ).toEqual(["Wrong source news"]);
  });

  it("answers for a few of many channels what a search of them all finds on those", async () => {
    // Sixty channels by two hours, two days back and four on, every title its own. Each starts
    // with a thirty-hour event, so some are on for long, and channels start programmes together.
    const count = 60;

    const { guide, target } = await index(
      tv(
        ...Array.from({ length: count }, (_, channel) => {
          const first = NOON - 2 * DAY + (channel % 5) * 12 * HOUR;

          return [
            programme(
              `c${channel}`,
              stamp(first),
              stamp(first + 30 * HOUR),
              `News marathon ${channel}`,
            ),
            ...Array.from({ length: 30 }, (_, n) =>
              programme(
                `c${channel}`,
                stamp(first + (30 + n * 2) * HOUR),
                stamp(first + (32 + n * 2) * HOUR),
                `${["Évening news", "Film", "Sport"][(channel + n) % 3]} ${channel} ${n}`,
              ),
            ),
          ].join("");
        }),
      ),
      { archive: 7 * DAY },
    );

    const guides = ownGuide(guide, target);

    // The catalogue's order, by channel id, is the opposite of the file's.
    const channels = catalogueOf(
      Object.fromEntries(
        Array.from({ length: count }, (_, channel) => [`${90 - channel}`, [`c${channel}`]]),
      ),
    );

    const pages = async (
      limit: number,
      input: Omit<GuideSearchPageInput, "subscriptionId" | "limit" | "after">,
    ) => {
      const found: string[] = [];
      let after: GuideSearchPageInput["after"] | null = null;

      do {
        const page: GuideSearchPage = await searchPageAt(
          guides,
          channels,
          { subscriptionId: "s", limit, ...input, ...(after && { after }) },
          NOON,
          inProcess,
          stopNever,
        );

        expect(page.matches.length).toBeLessThanOrEqual(limit);
        found.push(
          ...page.matches.map(
            ({ channel, programme }) =>
              `${programme.start} ${channel.id} ${programme.stop} ${programme.title}`,
          ),
        );
        after = page.next ?? null;
      } while (after);

      return found;
    };

    const few = ["85", "90", "31"];

    const onFew = (found: readonly string[]) =>
      found.filter((each) => few.includes(each.split(" ")[1] ?? ""));

    for (const days of [
      {},
      { from: NOON },
      { until: NOON },
      { from: NOON - 5 * HOUR, until: NOON + 9 * HOUR },
    ]) {
      for (const query of ["", "news", "evening news 5", "marathon", "weather"]) {
        const expected = onFew(await pages(100, { query, ...days }));

        for (const limit of [1, 7, 100])
          expect(await pages(limit, { query, ...days, channels: few })).toEqual(expected);
      }
    }

    expect(await pages(7, { query: "marathon", channels: few })).toHaveLength(3);

    // Of two that start together, the one the guide keys first, whichever is asked for first.
    const keys = ["c7", "c2"].map((id) => guide.channels.get(id)?.key ?? 0);

    expect(
      searchFirst({ path: target, words: ["marathon"], at: NOON, channels: keys, limit: 1 }).map(
        (found) => found.programme.title,
      ),
    ).toEqual(["News marathon 2"]);

    // And each channel's own first later match, for a list of them.
    const each = (ids: readonly string[], query: string, until: number) =>
      searchChannelsAt(guides, channels, ids, query, NOON, until, inProcess, stopNever);

    const all = channels.all.map((channel) => channel.id);

    for (const query of ["news", "marathon", "weather"]) {
      for (const until of [NOON + HOUR, NOON + 6 * HOUR, NOON + 9 * DAY]) {
        const found = await each(all, query, until);

        expect(await each(few, query, until)).toEqual(
          Object.fromEntries(few.flatMap((id) => (found[id] ? [[id, found[id]]] : []))),
        );
      }
    }
  });

  it("does not lose same-time channels or exclude a selected alias", async () => {
    const own = await index(tv(later("one.test", "News"), later("two.test", "News")));
    const guides = ownGuide(own.guide, own.target);
    const channels = catalogueOf({ a: ["one.test"], b: ["two.test"], c: ["one.test"] });
    const input = { subscriptionId: "s", query: "news", limit: 1 };
    const first = await searchPageAt(guides, channels, input, NOON, inProcess, stopNever);

    const second = await searchPageAt(
      guides,
      channels,
      { ...input, after: first.next! },
      NOON,
      inProcess,
      stopNever,
    );

    expect([first.matches[0]?.channel.id, second.matches[0]?.channel.id, second.next]).toEqual([
      "a",
      "b",
      null,
    ]);
    expect(
      (
        await searchPageAt(
          guides,
          channels,
          { ...input, channels: ["c"] },
          NOON,
          inProcess,
          stopNever,
        )
      ).matches[0]?.channel.id,
    ).toBe("c");

    const adults: MappedChannels = {
      ...channels,
      all: channels.all.map((c) => ({ ...c, adult: true })),
    };

    expect((await searchPageAt(guides, adults, input, NOON, inProcess, stopNever)).matches).toEqual(
      [],
    );
  });

  it("retains optional episode facts through indexing without enlarging grid slots or guessing first-run", async () => {
    const entry = (extra: string, i: number) =>
      programme(
        "one.test",
        stamp(NOON + i * HOUR),
        stamp(NOON + (i + 1) * HOUR),
        "Readable",
      ).replace("</programme>", `${extra}</programme>`);

    const { guide, target } = await index(
      tv(
        entry(
          '<sub-title>Episode title</sub-title><episode-num system="xmltv_ns">0.1.0</episode-num><previously-shown start="20250101"/><premiere>Season premiere</premiere><new/>',
          0,
        ),
        entry('<episode-num system="xmltv_ns">0..</episode-num><new/>', 1),
        entry(
          '<episode-num system="xmltv_ns">0.1.0</episode-num><episode-num system="xmltv_ns">0.2.0</episode-num>',
          2,
        ),
        entry("<new/><premiere>First ever</premiere>", 3),
      ),
    );

    const reopened = await openGuideIndex(target);

    if (!reopened) throw new Error("Expected readable index");
    opened.push(reopened);
    const guides = ownGuide(reopened, target);
    const channels = catalogueOf({ a: ["one.test"] });

    const found = await searchPageAt(
      guides,
      channels,
      { subscriptionId: "s", query: "Readable", limit: 10 },
      NOON,
      inProcess,
      stopNever,
    );

    expect(found.matches).toHaveLength(4);
    expect(found.matches[0]?.programme.metadata).toMatchObject({
      guide: "own:one.test",
      subtitle: "Episode title",
      episode: { season: 0, episode: 1, part: 0 },
      repeat: { start: "20250101" },
      premiere: "Season premiere",
    });
    expect(found.matches.slice(1).every((m) => m.programme.metadata?.episode === undefined)).toBe(
      true,
    );
    const slots = await rangeAt(guides, channels, ["a"], NOON, NOON, NOON + 4 * HOUR);
    expect(slots["a"]?.every((slot) => !("metadata" in slot) && !("description" in slot))).toBe(
      true,
    );
    expect(guide.programmes).toBe(4);
  });
});

it.each([
  [
    "description markup",
    '<desc><![CDATA[<episode-num system="xmltv_ns">0.1.0</episode-num><previously-shown/>]]></desc><!-- <premiere/> -->',
    undefined,
  ],
  [
    "spaced digits",
    '<episode-num system="xmltv_ns">1 2.0.0</episode-num>',
    { episodes: [{ system: "xmltv_ns", value: "1 2.0.0" }] },
  ],
  [
    "optional part",
    '<episode-num system="xmltv_ns">1.4.</episode-num><premiere/>',
    {
      episodes: [{ system: "xmltv_ns", value: "1.4." }],
      episode: { season: 1, episode: 4 },
      premiere: "",
    },
  ],
  [
    "unrelated overflow before identity",
    "<episode-num>screen</episode-num>".repeat(9) +
      '<episode-num system="external">' +
      "x".repeat(257) +
      '</episode-num><episode-num system="xmltv_ns">1.4.0</episode-num>',
    {
      episodes: Array.from({ length: 8 }, () => ({ system: "onscreen", value: "screen" })),
      episode: { season: 1, episode: 4, part: 0 },
    },
  ],
  [
    "processing instructions",
    '<?provider <episode-num system="xmltv_ns">0.1.</episode-num><previously-shown/> ?>',
    undefined,
  ],
  ["empty premiere", "<premiere></premiere>", { premiere: "" }],
])("keeps honest XMLTV metadata: %s", (_name, extra, metadata) => {
  const found: XmltvProgramme[] = [];

  const reader = xmltvReader(
    { channel() {}, programme: (entry) => found.push(entry) },
    GUIDE_LIMITS.bytes,
  );

  reader.push(Buffer.from(tv(later("one.test").replace("</programme>", extra + "</programme>"))));
  reader.end();
  expect(found[0]?.metadata).toEqual(metadata);
});

it("searches the currently shown guide and falls back to retained ended channels", async () => {
  const own = await index(
    tv(programme("one.test", stamp(NOON - 2 * HOUR), stamp(NOON - HOUR), "Past news")),
  );

  const external = await index(tv(later("one.test", "Current news")));

  const guides = guidesOf(
    [
      { source: OWN_GUIDE, origin: null, index: own.guide, path: own.target },
      {
        source: "external",
        origin: "https://example.test",
        index: external.guide,
        path: external.target,
      },
    ],
    new Map([["external", "https://example.test"]]),
  );

  const channels = catalogueOf({ a: ["one.test"] });

  for (const dates of [{}, { until: NOON }]) {
    const result = await searchPageAt(
      guides,
      channels,
      { subscriptionId: "s", query: "news", limit: 10, ...dates },
      NOON,
      inProcess,
      stopNever,
    );

    expect(result.matches.map((m) => m.programme.title)).toEqual(
      dates.until ? [] : ["Current news"],
    );
  }

  expect(
    (
      await searchPageAt(
        guides,
        channels,
        { subscriptionId: "s", query: "!!!", limit: 10 },
        NOON,
        inProcess,
        stopNever,
      )
    ).matches,
  ).toEqual([]);
});

it("reads offline version-2 guides and carries their retained past into the next index", async () => {
  const old = await index(
    tv(programme("one.test", stamp(NOON - HOUR * 2), stamp(NOON - HOUR), "Kept news")),
  );

  old.guide.close();
  opened.splice(opened.indexOf(old.guide), 1);
  const db = new DatabaseSync(old.target);
  db.exec("alter table programme drop column metadata; pragma user_version = 2;");
  db.close();
  const reopened = await openGuideIndex(old.target);
  expect(reopened).not.toBeNull();

  if (!reopened) throw new Error("Old guide unavailable");
  opened.push(reopened);

  const read = await searchPageAt(
    ownGuide(reopened, old.target),
    catalogueOf({ a: ["one.test"] }),
    { subscriptionId: "s", query: "news", limit: 10 },
    NOON,
    inProcess,
    stopNever,
  );

  expect(read.matches[0]?.programme).toMatchObject({ title: "Kept news" });
  expect(read.matches[0]?.programme.metadata).toBeUndefined();
  const next = await index(tv(later("one.test", "New news")), { previous: old.target });

  const carried = await searchPageAt(
    ownGuide(next.guide, next.target),
    catalogueOf({ a: ["one.test"] }),
    { subscriptionId: "s", query: "news", limit: 10 },
    NOON,
    inProcess,
    stopNever,
  );

  expect(carried.matches.map((m) => m.programme.title)).toEqual(["Kept news", "New news"]);
});

it.each([
  null,
  [],
  { episodes: {} },
  { episodes: Array.from({ length: 9 }, () => ({ system: "xmltv_ns", value: "0.1." })) },
  { episodes: [{ system: "x".repeat(65), value: "0.1." }] },
  { episodes: [{ system: "xmltv_ns", value: "x".repeat(257) }] },
  { episode: { season: 0, episode: -1 } },
  { episode: { season: 0, episode: 0, part: 0.5 } },
  { episode: { season: Number.MAX_SAFE_INTEGER + 1, episode: 0 } },
  { repeat: null },
  { repeat: { start: "x".repeat(65) } },
  { repeat: { channel: "x".repeat(257) } },
  { guide: "x".repeat(1025) },
  { subtitle: "x".repeat(513) },
  { premiere: "x".repeat(513) },
])(
  "keeps programmes readable when stored optional metadata has an invalid shape: %j",
  async (metadata) => {
    const own = await index(tv(later("one.test", "Readable")));
    const db = new DatabaseSync(own.target);
    db.prepare("update programme set metadata = ?").run(JSON.stringify(metadata));
    db.close();

    const read = await searchPageAt(
      ownGuide(own.guide, own.target),
      catalogueOf({ a: ["one.test"] }),
      { subscriptionId: "s", query: "Readable", limit: 10 },
      NOON,
      inProcess,
      stopNever,
    );

    expect(read.matches[0]?.programme.title).toBe("Readable");
    expect(read.matches[0]?.programme.metadata).toBeUndefined();
  },
);

describe("removing a legacy migrated guide source", () => {
  const ADDRESS = "https://guide.example.org/legacy.xml";
  const created: string[] = [];

  afterEach(async () => {
    for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  interface Persisted {
    readonly root: string;
    readonly own: Map<string, GuideDocument | null>;
    readonly config: Map<string, StoredConfig | null>;
    sources: readonly StoredSource[];
  }

  interface Faults {
    readonly failOwnFor?: ReadonlySet<string>;
    readonly failConfigFor?: ReadonlySet<string>;
    readonly failSetConfigFor?: ReadonlySet<string>;
    readonly failCopyFor?: ReadonlySet<string>;
    readonly failSetSources?: boolean;
    readonly yieldSetConfig?: boolean;
  }

  async function persistedWithLegacy(subscriptionIds: readonly string[]): Promise<Persisted> {
    const root = await mkdtemp(join(tmpdir(), "mrstreamer-guide-b063-"));
    created.push(root);
    await mkdir(join(root, "sources"), { recursive: true });

    for (const id of subscriptionIds) await mkdir(join(root, id), { recursive: true });

    const parsed = guideAddress(ADDRESS)!;
    const file = `guide-index.${randomUUID()}.sqlite`;
    const xmlPath = join(root, "a", "legacy.xml");
    await writeFile(xmlPath, tv(later("one.test", "Legacy show")));
    await buildGuideIndex(
      {
        document: xmlPath,
        target: join(root, "a", file),
        previous: null,
        since: NOON,
        archive: GUIDE_ARCHIVE_MS,
        strict: true,
      },
      () => {},
    );
    await rm(xmlPath, { force: true });

    return {
      root,
      own: new Map(),
      config: new Map([
        [
          join(root, "a"),
          {
            external: {
              origin: parsed.origin,
              identity: parsed.identity,
              sealedAddress: parsed.href,
              document: { file, fetchedAt: NOON - HOUR, kind: "index" },
              failure: null,
              source: null,
              since: NOON - HOUR,
            },
            mappings: { "1": { guideId: "one.test", name: "One", source: null } },
          },
        ],
      ]),
      sources: [],
    };
  }

  async function startService(
    persisted: Persisted,
    subscriptionIds: readonly string[],
    faults: Faults = {},
  ) {
    let fetches = 0;

    const storeLayer = Layer.succeed(GuideStore, {
      own: ({ store }) =>
        faults.failOwnFor?.has(store)
          ? Effect.fail(failedWith(new Error("unreadable own guide")))
          : Effect.succeed(persisted.own.get(store) ?? null),
      setOwn: ({ store }, document) =>
        Effect.sync(() => {
          persisted.own.set(store, document);
        }),
      config: ({ store }) =>
        faults.failConfigFor?.has(store)
          ? Effect.fail(failedWith(new Error("unreadable guide config")))
          : Effect.succeed(persisted.config.get(store) ?? null),
      setConfig: ({ store }, config) =>
        Effect.tryPromise({
          try: async () => {
            if (faults.yieldSetConfig) {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }

            if (faults.failSetConfigFor?.has(store)) {
              throw new Error("cannot write guide config");
            }

            persisted.config.set(store, config);
          },
          catch: failedWith,
        }),
      sources: () => Effect.succeed(persisted.sources),
      setSources: (_place, next) =>
        faults.failSetSources
          ? Effect.fail(failedWith(new Error("cannot write sources")))
          : Effect.sync(() => {
              persisted.sources = next;
            }),
      bytesOf: ({ store }, file) =>
        Effect.tryPromise({
          try: async () => {
            try {
              return (await stat(join(store, file))).size;
            } catch {
              return null;
            }
          },
          catch: failedWith,
        }),
      copy: (from, to, file) =>
        Effect.promise(async () => {
          if (faults.failCopyFor?.has(from.store)) return "failed" as const;

          try {
            await copyFile(join(from.store, file), join(to.store, file));

            return "copied" as const;
          } catch {
            return "failed" as const;
          }
        }),
      download: ({ store }, file) =>
        Effect.sync(() => {
          const chunks: Uint8Array[] = [];

          return {
            file,
            async write(bytes: Uint8Array) {
              chunks.push(bytes);
            },
            async close() {
              await writeFile(join(store, file), Buffer.concat(chunks));
            },
            async discard() {
              await rm(join(store, file), { force: true });
            },
          };
        }),
      newDownload: () => `guide-download.${randomUUID()}.part`,
      newIndex: () => `guide-index.${randomUUID()}.sqlite`,
      path: ({ store }, file) => join(store, file),
      discard: ({ store }, file) => Effect.promise(() => rm(join(store, file), { force: true })),
      sweep: () => Effect.void,
      erase: () => Effect.void,
    });

    const ports = Layer.mergeAll(
      storeLayer,
      Layer.succeed(GuideSource, {
        sources: join(persisted.root, "sources"),
        saved: Effect.succeed(
          subscriptionIds.map((id) => ({
            id,
            revision: 1,
            key: "account",
            store: join(persisted.root, id),
            archive: GUIDE_ARCHIVE_MS,
            download: async () => ({ kind: "none" as const }),
          })),
        ),
      }),
      Layer.succeed(GuideCatalogue, {
        channels: () => Effect.succeed(catalogueOf({ "1": ["one.test"] })),
      }),
      Layer.succeed(GuideAddresses, {
        seal: (address) => Effect.succeed(address),
        open: (sealed) => Effect.succeed(sealed),
        fetch: async () => {
          fetches++;

          return { body: pieces(tv(later("one.test", "Fresh show"))), size: null };
        },
      }),
      Layer.succeed(GuideIndexer, {
        build: (build, progress) => buildGuideIndex(build, progress),
      }),
      Layer.succeed(GuideSearcher, inProcess),
    );

    const runtime = ManagedRuntime.make(Guide.layer.pipe(Layer.provide(ports)));
    const guide = await runtime.runPromise(Guide);

    return {
      guide,
      run: <A, E>(effect: Effect.Effect<A, E>) => runtime.runPromise(effect),
      fetches: () => fetches,
      close: () => runtime.dispose(),
    };
  }

  it("does not re-import a removed legacy source after a run where another subscription's own guide was unreadable", async () => {
    const persisted = await persistedWithLegacy(["a", "b"]);

    const first = await startService(persisted, ["a", "b"], {
      failOwnFor: new Set([join(persisted.root, "b")]),
    });

    const [migrated] = await first.run(first.guide.sources);
    expect(migrated?.origin).toBe("https://guide.example.org");
    await first.run(first.guide.removeSource(migrated!.id));
    expect(await first.run(first.guide.sources)).toEqual([]);
    await first.close();

    // Next start with all files healthy: the removed source must stay gone and never re-download.
    const second = await startService(persisted, ["a", "b"]);
    expect(await second.run(second.guide.sources)).toEqual([]);
    await second.run(second.guide.refreshIfStale("a"));
    expect(second.fetches()).toBe(0);
    await second.close();
  });

  it("does not re-import a removed legacy source when the app quits immediately after removeSource resolves", async () => {
    const persisted = await persistedWithLegacy(["a"]);
    const first = await startService(persisted, ["a"], { yieldSetConfig: true });

    const [migrated] = await first.run(first.guide.sources);
    expect(migrated?.origin).toBe("https://guide.example.org");
    await first.run(first.guide.removeSource(migrated!.id));
    // Immediate shutdown right after removeSource resolves.
    await first.close();

    const second = await startService(persisted, ["a"]);
    expect(await second.run(second.guide.sources)).toEqual([]);
    await second.run(second.guide.refreshIfStale("a"));
    expect(second.fetches()).toBe(0);
    await second.close();
  });

  it("fails removeSource and keeps the source intact when clearing the legacy subscription config fails", async () => {
    const persisted = await persistedWithLegacy(["a"]);
    const first = await startService(persisted, ["a"]);
    const [migrated] = await first.run(first.guide.sources);
    expect(migrated?.origin).toBe("https://guide.example.org");
    await first.close();

    // Re-open with setConfig failing for subscription "a".
    const failing = await startService(persisted, ["a"], {
      failSetConfigFor: new Set([join(persisted.root, "a")]),
    });

    const [listed] = await failing.run(failing.guide.sources);
    expect(listed?.id).toBe(migrated!.id);

    await expect(failing.run(failing.guide.removeSource(migrated!.id))).rejects.toThrow();
    // Source must remain intact under its original id so removal does not look done while legacy stays.
    expect((await failing.run(failing.guide.sources)).map((each) => each.id)).toEqual([
      migrated!.id,
    ]);
    await failing.close();

    // Once disk writes work again, the original source is still there and removing it succeeds cleanly.
    const recovered = await startService(persisted, ["a"]);
    expect((await recovered.run(recovered.guide.sources)).map((each) => each.id)).toEqual([
      migrated!.id,
    ]);
    await recovered.run(recovered.guide.removeSource(migrated!.id));
    await recovered.close();

    const final = await startService(persisted, ["a"]);
    expect(await final.run(final.guide.sources)).toEqual([]);
    await final.close();
  });

  it("does not re-import a removed legacy source when its own download ran only during a keepAll run", async () => {
    const persisted = await persistedWithLegacy(["a", "b"]);

    const first = await startService(persisted, ["a", "b"], {
      failOwnFor: new Set([join(persisted.root, "b")]),
    });

    const [migrated] = await first.run(first.guide.sources);
    // Download succeeds during keepAll (so "a" still keeps legacy.external until healthy sweep).
    await first.run(first.guide.refreshSource(migrated!.id));
    expect(first.fetches()).toBe(1);

    await first.run(first.guide.removeSource(migrated!.id));
    await first.close();

    const second = await startService(persisted, ["a", "b"]);
    expect(await second.run(second.guide.sources)).toEqual([]);
    await second.run(second.guide.refreshIfStale("a"));
    expect(second.fetches()).toBe(0);
    await second.close();
  });

  it("refuses removeSource when another subscription's guide-source.json is unreadable", async () => {
    const persisted = await persistedWithLegacy(["a", "b"]);
    const first = await startService(persisted, ["a", "b"]);
    const [migrated] = await first.run(first.guide.sources);
    await first.close();

    const failing = await startService(persisted, ["a", "b"], {
      failConfigFor: new Set([join(persisted.root, "b")]),
    });

    await expect(failing.run(failing.guide.removeSource(migrated!.id))).rejects.toThrow();
    expect((await failing.run(failing.guide.sources)).map((each) => each.id)).toEqual([
      migrated!.id,
    ]);
    await failing.close();
  });

  it("clears a legacy subscription's external address even when its own guide.json is unreadable in that run", async () => {
    const persisted = await persistedWithLegacy(["a"]);
    const first = await startService(persisted, ["a"]);
    const [migrated] = await first.run(first.guide.sources);
    await first.close();

    // Subscription "a"'s own guide.json fails to read (so settings isn't cached), but guide-source.json is readable.
    const second = await startService(persisted, ["a"], {
      failOwnFor: new Set([join(persisted.root, "a")]),
    });

    expect((await second.run(second.guide.sources)).map((each) => each.id)).toEqual([migrated!.id]);
    await second.run(second.guide.removeSource(migrated!.id));
    await second.close();

    const third = await startService(persisted, ["a"]);
    expect(await third.run(third.guide.sources)).toEqual([]);
    await third.run(third.guide.refreshIfStale("a"));
    expect(third.fetches()).toBe(0);
    await third.close();
  });

  it("releases keepAll subscription pins during forget() so subscription removal never hangs", async () => {
    const persisted = await persistedWithLegacy(["a", "b"]);

    const service = await startService(persisted, ["a", "b"], {
      failOwnFor: new Set([join(persisted.root, "b")]),
    });

    const [migrated] = await service.run(service.guide.sources);
    await service.run(service.guide.removeSource(migrated!.id));

    // forget() waits on files.settled(store); it must complete promptly after keepAll clear.
    await service.run(service.guide.forget({ id: "a", store: join(persisted.root, "a") }));
    await service.close();
  });

  it("remaps cached LEGACY mappings to the removed source id instead of binding them to OWN_GUIDE on restart", async () => {
    const persisted = await persistedWithLegacy(["a", "b"]);
    const legacyA = persisted.config.get(join(persisted.root, "a"))!;
    // Give "b" the same legacy address so "b" adopts it into source S while "a"'s copy fails.
    const fileB = `guide-index.${randomUUID()}.sqlite`;
    await copyFile(
      join(persisted.root, "a", legacyA.external!.document.file),
      join(persisted.root, "b", fileB),
    );
    persisted.config.set(join(persisted.root, "b"), {
      external: {
        ...legacyA.external!,
        document: { ...legacyA.external!.document, file: fileB },
      },
      mappings: {},
    });

    const first = await startService(persisted, ["a", "b"], {
      failCopyFor: new Set([join(persisted.root, "a")]),
    });

    // "a" keeps legacy with source: null (cached mappings have source: LEGACY); "b" creates S.
    const [migrated] = await first.run(first.guide.sources);
    expect(migrated).toBeDefined();
    expect(persisted.config.get(join(persisted.root, "a"))?.external?.source).toBeNull();

    await first.run(first.guide.removeSource(migrated!.id));
    expect(persisted.config.get(join(persisted.root, "a"))).toMatchObject({
      external: null,
      mappings: { "1": { guideId: "one.test", source: migrated!.id } },
    });
    await first.close();

    // After restart, mapping stays tied to removed source id (unresolved), never OWN_GUIDE.
    const second = await startService(persisted, ["a", "b"]);
    const [statusA] = await second.run(second.guide.status);
    expect(statusA).toMatchObject({ mapped: 1, unresolved: 1 });
    await second.close();
  });

  it("stops subscription A's pending legacy job on partial config failure and keeps source intact when sources.json write fails", async () => {
    const persisted = await persistedWithLegacy(["a", "b"]);
    const legacyA = persisted.config.get(join(persisted.root, "a"))!;
    const fileB = `guide-index.${randomUUID()}.sqlite`;
    await copyFile(
      join(persisted.root, "a", legacyA.external!.document.file),
      join(persisted.root, "b", fileB),
    );
    persisted.config.set(join(persisted.root, "b"), {
      external: {
        ...legacyA.external!,
        document: { ...legacyA.external!.document, file: fileB },
      },
      mappings: {},
    });

    // Partial failure: "a" has pending legacy (copy failed), "b" adopts S, then "b"'s setConfig fails.
    const partial = await startService(persisted, ["a", "b"], {
      failCopyFor: new Set([join(persisted.root, "a")]),
      failSetConfigFor: new Set([join(persisted.root, "b")]),
    });

    const [migrated] = await partial.run(partial.guide.sources);
    expect(migrated).toBeDefined();
    await expect(partial.run(partial.guide.removeSource(migrated!.id))).rejects.toThrow();
    // "a" cleared its legacy record and stopped serving pending legacy, while S stays intact in sources.
    expect(persisted.config.get(join(persisted.root, "a"))?.external).toBeNull();
    expect((await partial.run(partial.guide.sources)).map((each) => each.id)).toEqual([
      migrated!.id,
    ]);
    await partial.close();

    // Final sources.json write failure: "b" clears, setSources fails, S remains intact and retry succeeds.
    const sourcesFail = await startService(persisted, ["a", "b"], { failSetSources: true });
    await expect(sourcesFail.run(sourcesFail.guide.removeSource(migrated!.id))).rejects.toThrow();
    expect((await sourcesFail.run(sourcesFail.guide.sources)).map((each) => each.id)).toEqual([
      migrated!.id,
    ]);
    await sourcesFail.close();

    const recovered = await startService(persisted, ["a", "b"]);
    await recovered.run(recovered.guide.removeSource(migrated!.id));
    expect(await recovered.run(recovered.guide.sources)).toEqual([]);
    await recovered.close();
  });
});
