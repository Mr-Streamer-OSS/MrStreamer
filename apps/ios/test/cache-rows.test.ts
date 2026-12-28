import type { Json } from "@mrstreamer/contracts/json";
import { type as arkType } from "arktype";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Finite, MaybeFinite } from "../src/cache-file.ts";
import { readList } from "../src/catalogue-cache.ts";
import { readFiles, readTitle } from "../src/details-cache.ts";
import { NO_SECRETS } from "../src/login-safety.ts";
import { native } from "./native-files.ts";

// Which rows of a saved list, and which numbers of a saved record, a read accepts, and that it
// builds no ArkType errors to say so: a launch checks every row of every list. The schemas run
// without compiled code, as they do on Hermes; saved-lists.test.ts and saved-details.test.ts run
// the same reads with it.

await vi.hoisted(async () => {
  const { configure } = await import("arktype/config");
  configure({ jitless: true });
});

vi.mock("expo-file-system", () => import("./native-files.ts"));

const LOGIN = { secrets: NO_SECRETS };
const stands = () => true;

const category = { id: "c1", name: "Films" };

const channel = {
  id: "1",
  name: "One",
  number: 1,
  logoUrl: "http://art.test/one.png",
  categoryIds: ["c1"],
  guideId: "one.test",
  adult: false,
  catchupDays: 7,
};

const title = {
  id: "1",
  name: "Film",
  posterUrl: "http://art.test/poster.jpg",
  backdropUrl: "http://art.test/backdrop.jpg",
  rating: 7.5,
  addedAt: 1_700_000_000_000,
  releaseDate: "2020-01-01",
  categoryIds: ["c1"],
  adult: false,
  container: "mkv",
  tmdbId: "42",
  metadata: "lazy",
  episodeFiles: ["1.mkv"],
};

type Row = Record<string, Json>;

interface Case {
  readonly what: string;
  /** The row's JSON, as text: some of it no `JSON.stringify` writes. */
  readonly row: string;
}

const put = (path: string, text: string) => {
  const at = join(native.root, "cache", path);
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, text);

  return at;
};

/** Where each row schema is used: a list with `rows`, JSON texts, in that place, and what reads. */
const places = {
  category: { kind: "live", list: "categories" },
  channel: { kind: "live", list: "channels" },
  title: { kind: "titles", list: "movies" },
} as const;

async function read(place: keyof typeof places, rows: readonly string[]) {
  const { kind, list } = places[place];

  const lists: Record<string, string> =
    kind === "live"
      ? { categories: "[]", channels: "[]" }
      : { movieCategories: "[]", movies: "[]", seriesCategories: "[]", series: "[]" };

  lists[list] = `[${rows.join(",")}]`;
  const catalogue = Object.entries(lists).map(([name, text]) => `"${name}":${text}`);

  const at = put(
    `catalogues/sub.${kind}.json`,
    `{"version":2,"subscriptionId":"sub","fetchedAt":${Date.now()},"kind":"${kind}","catalogue":{${catalogue.join(",")}}}`,
  );

  const saved = await readList("sub", kind, LOGIN, null, stands);

  if (!saved) return { rows: null, kept: existsSync(at) };

  const read =
    saved.kind === "live"
      ? { categories: saved.catalogue.categories, channels: saved.catalogue.channels, movies: [] }
      : { categories: [], channels: [], movies: saved.catalogue.movies };

  return { rows: read[list], kept: existsSync(at) };
}

/** How many ArkType error lists `work` builds: each check that needs a context makes one. */
async function errorsBuilt<A>(work: () => Promise<A>): Promise<{ result: A; built: number }> {
  const parent = Object.getPrototypeOf(arkType.errors);
  let built = 0;

  // `super()` in ArkErrors calls whatever its prototype is at that moment.
  class Counted extends parent {
    constructor() {
      super();
      built++;
    }
  }

  Object.setPrototypeOf(arkType.errors, Counted);

  try {
    return { result: await work(), built };
  } finally {
    Object.setPrototypeOf(arkType.errors, parent);
  }
}

const json = (row: Json) => JSON.stringify(row);

/** `row` with `field` as the JSON text `value`, or without it. */
function swapped(row: Row, field: string, value: string | null) {
  const others = Object.entries(row).filter(([key]) => key !== field);
  const texts = others.map(([key, each]) => `"${key}":${json(each)}`);

  if (value !== null) texts.push(`"${field}":${value}`);

  return `{${texts.join(",")}}`;
}

/** What a field of each kind accepts and refuses, as JSON text. */
const long = (length: number) => `"${"x".repeat(length)}"`;

const kinds = {
  text: { accepts: ['""', long(8192), long(8193)], refuses: ["null", "1", "true", "[]", "{}"] },
  textOrNull: { accepts: ["null", '""', long(8192), long(8193)], refuses: ["1", "false", "[]"] },
  address: {
    accepts: ["null", '""', long(2048)],
    refuses: [long(2049), long(8192), long(8193), "1", "[]"],
  },
  number: {
    accepts: ["null", "0", "-1", "1.5", "1e308"],
    refuses: ["1e400", "-1e400", "NaN", "Infinity", '"1"', "true", "[1]"],
  },
  flag: { accepts: ["true", "false"], refuses: ["null", "0", '"true"'] },
  texts: {
    accepts: ["[]", '["a","b"]', `[${long(8193)}]`],
    refuses: ["null", '"a"', "[1]", '["a",null]', "{}", '{"length":0}'],
  },
  lazy: { accepts: ['"lazy"'], refuses: ["null", '"eager"', "true"] },
} as const;

interface Schema {
  readonly full: Row;
  readonly fields: Readonly<Record<string, keyof typeof kinds>>;
  readonly optional: readonly string[];
}

const schemas: Record<keyof typeof places, Schema> = {
  category: { full: category, fields: { id: "text", name: "text" }, optional: [] },
  channel: {
    full: channel,
    fields: {
      id: "text",
      name: "text",
      number: "number",
      logoUrl: "address",
      categoryIds: "texts",
      guideId: "textOrNull",
      adult: "flag",
      catchupDays: "number",
    },
    optional: ["adult"],
  },
  title: {
    full: title,
    fields: {
      id: "text",
      name: "text",
      posterUrl: "address",
      backdropUrl: "address",
      rating: "number",
      addedAt: "number",
      releaseDate: "textOrNull",
      categoryIds: "texts",
      adult: "flag",
      container: "textOrNull",
      tmdbId: "textOrNull",
      metadata: "lazy",
      episodeFiles: "texts",
    },
    optional: ["tmdbId", "metadata", "episodeFiles"],
  },
};

function casesOf({ full, fields, optional }: Schema): { accepted: Case[]; refused: Case[] } {
  const accepted: Case[] = [{ what: "every field", row: json(full) }];

  const refused: Case[] = [
    ...["null", "1", '"row"', "[]", "{}"].map((row) => ({ what: `${row} for a row`, row })),
    ...["extra", "__proto__", "constructor"].flatMap((key) =>
      ["null", "{}", '"x"'].map((value) => ({
        what: `${key} as ${value}`,
        row: swapped(full, key, value),
      })),
    ),
    // Under a name the schema doesn't read, a field it needs is still missing.
    { what: "fields under __proto__", row: `{"__proto__":${json(full)}}` },
  ];

  for (const [field, kind] of Object.entries(fields)) {
    (optional.includes(field) ? accepted : refused).push({
      what: `no ${field}`,
      row: swapped(full, field, null),
    });

    for (const [cases, values] of [
      [accepted, kinds[kind].accepts],
      [refused, kinds[kind].refuses],
    ] as const) {
      for (const value of values) {
        const shown = value.length > 40 ? `${value.length - 2} characters` : value;
        cases.push({ what: `${field} as ${shown}`, row: swapped(full, field, value) });
      }
    }
  }

  return { accepted, refused };
}

beforeEach(() => rmSync(join(native.root, "cache"), { recursive: true, force: true }));

describe.each(Object.keys(schemas) as (keyof typeof schemas)[])("a saved %s row", (place) => {
  const { accepted, refused } = casesOf(schemas[place]);
  const good = json(schemas[place].full);

  it("reads as it was stored when each field is what the app reads", async () => {
    for (const { what, row } of accepted) {
      const { result, built } = await errorsBuilt(() => read(place, [good, row]));
      expect(result, what).toEqual({ rows: [JSON.parse(good), JSON.parse(row)], kept: true });
      expect(built, `errors built for ${what}`).toBe(0);
    }
  });

  it("refuses the whole list, and deletes it, when a field is missing, wrong or unknown", async () => {
    for (const { what, row } of refused) {
      const { result, built } = await errorsBuilt(() => read(place, [good, row]));
      expect(result, what).toEqual({ rows: null, kept: false });
      expect(built, `errors built for ${what}`).toBe(0);
    }
  });
});

describe("a saved number", () => {
  it("is finite, or null where a field may have none", () => {
    for (const value of [0, -0, 1.5, -1, Number.MAX_VALUE, Number.MIN_VALUE]) {
      expect(Finite().allows(value), `${value}`).toBe(true);
      expect(MaybeFinite().allows(value), `${value}`).toBe(true);
    }

    for (const value of [NaN, Infinity, -Infinity, "1", undefined, true, [1], {}]) {
      expect(Finite().allows(value), `${value}`).toBe(false);
      expect(MaybeFinite().allows(value), `${value}`).toBe(false);
      expect(Finite()(value), `${value}`).toBeInstanceOf(arkType.errors);
    }

    expect(Finite().allows(null)).toBe(false);
    expect(MaybeFinite().allows(null)).toBe(true);
  });

  /** A title's record with these JSON texts for its season's number and its episode's duration. */
  const titleRecord = (number: string, duration: string) =>
    `{"version":1,"subscriptionId":"sub","kind":"series","id":"1","at":${Date.now()},"listedAt":null,` +
    `"value":{"originalName":null,"plot":null,"genres":[],"cast":[],"directors":[],"releaseDate":null,` +
    `"duration":null,"posterUrl":null,"backdropUrl":null,"container":null,` +
    `"seasons":[{"number":${number},"name":null,"posterUrl":null}],` +
    `"episodes":[{"id":"e1","season":1,"number":1,"name":"One","plot":null,"duration":${duration},` +
    `"stillUrl":null,"airDate":null,"addedAt":null,"container":"mkv"}]}}`;

  const details = async (number: string, duration: string) => {
    const at = put("details/providers/sub/series.1.json", titleRecord(number, duration));
    const saved = await readTitle("sub", "series", "1", LOGIN, stands);

    return { value: saved?.value ?? null, kept: existsSync(at) };
  };

  it("lets a title's details read when finite, building no errors", async () => {
    for (const [number, duration] of [
      ["1", "null"],
      ["0", "1.5"],
      ["-1", "1e308"],
    ] as const) {
      const { result, built } = await errorsBuilt(() => details(number, duration));

      expect(result).toMatchObject({
        value: {
          seasons: [{ number: Number(number) }],
          episodes: [{ duration: JSON.parse(duration) }],
        },
        kept: true,
      });
      expect(built).toBe(0);
    }
  });

  it("refuses a title's details, and deletes them, when not", async () => {
    for (const [number, duration] of [
      ["1e400", "null"],
      ["-1e400", "null"],
      ["null", "null"],
      ['"1"', "null"],
      ["1", "1e400"],
      ["1", "-1e400"],
      ["1", '"1"'],
      ["1", "NaN"],
    ] as const) {
      expect(await details(number, duration), `${number}, ${duration}`).toEqual({
        value: null,
        kept: false,
      });
    }
  });

  it("refuses the tracks found in files when one was found at no finite time", async () => {
    const files = async (at: string) => {
      put(
        "details/providers/sub/files.json",
        `{"version":1,"subscriptionId":"sub","at":${Date.now()},"files":[{"kind":"movie","id":"1",` +
          `"name":"Film","container":"mkv","audio":["en",null],"subtitles":[],"at":${at}}]}`,
      );

      return readFiles("sub", LOGIN, stands);
    };

    expect(await files(`${Date.now()}`)).toHaveLength(1);
    expect(await files("1e400")).toBeNull();
    expect(await files("null")).toBeNull();
  });
});
