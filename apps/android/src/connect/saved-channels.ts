import { lazy } from "@mrstreamer/contracts/lazy";
import { adultIn } from "@mrstreamer/core/adult";
import type { NormalizedStream } from "@mrstreamer/core/catalogue/normalize";
import { defined } from "@mrstreamer/core/defined";
import type { Steps } from "@mrstreamer/core/steps";
import { type } from "arktype";
import { Directory, File, FileMode, Paths } from "expo-file-system";
import type { Listed } from "../guide/part.ts";
import type { Authority } from "../platform/credentials.ts";
import { inTasks } from "../platform/tasks.ts";
import { holdsSecret, secretsOf } from "@mrstreamer/mobile/accounts/login-in-text";

// Each source's last channel list, as the app names it (guide/part.ts `Listed`), in the app's cache
// folder, so a launch shows it at once while the provider is asked again. sources.ts decides when
// one shows, is saved or goes. Android backs the cache folder up nowhere and may empty it: a list
// that is missing, damaged or of another version is simply not there. Only channels and categories,
// never movies and series.
//
// A list belongs to one login as it was saved: its files are named by that login's mark
// (platform/credentials.ts), which changes with every login saved, the same one again included. No
// list of an earlier login can so be found under a later one, even if it couldn't be deleted. A
// file holds what the channel rows and the guide's channels need, and no address: logos and a
// playlist's streams, whose addresses can carry the login, are left out, and a list whose text may
// hold any part of the login (login-in-text.ts) isn't saved at all.
//
// The first line has the version, the categories and how many channels follow, and each line after
// it `LINE` channels, so that reading and writing take a short task each and a file cut short
// doesn't check out. Every save writes a file of its own, numbered one above the last, and deletes
// the older ones once it is whole; a launch takes the highest number that checks out. So the app
// can stop anywhere in between, and no clock counts.

/** Some of a list's channels, and which of them are for adults. */
export type Piece = Pick<Listed, "streams" | "adult">;

/** What takes a list as it is read: its categories first, then all its channels in their order. */
export type Begin = (categories: Listed["categories"]) => (piece: Piece) => void;

export interface SavedChannels {
  /**
   * Gives the list saved under `mark` to `begin`, over again for each file tried. Answers the
   * number of the one that checked out: null when none does or once `wanted` fails, and what was
   * given counts for nothing then.
   */
  read(mark: string, begin: Begin, wanted: () => boolean): Promise<number | null>;
  /** That list `number` whole, or null when it no longer checks out or once `wanted` fails. */
  list(mark: string, number: number, wanted: () => boolean): Promise<Listed | null>;
  /**
   * Whether `list` is that list `number`, and it the last one saved: no when an older one was read
   * as the last couldn't be, or once `wanted` fails.
   */
  same(mark: string, number: number, list: Listed, wanted: () => boolean): Promise<boolean>;
  /**
   * Saves `list` as that of `authority`, the login `mark` stands for, while `wanted` holds. A save
   * that fails says so in the log and leaves the list saved before.
   */
  save(mark: string, authority: Authority, list: Listed, wanted: () => boolean): Promise<void>;
  /**
   * Deletes the lists whose mark `which` picks, and is asked with null about a file that is no
   * list of this build.
   */
  drop(which: (mark: string | null) => boolean): Promise<void>;
}

const VERSION = 1;

/** How many channels a line has. */
const LINE = 100;

/** How many lines are written at once, a few hundred kilobytes at most. */
const LINES = 10;

/** How many bytes of the file are read at once to compare it. */
const PIECE = 64 * 1024;

const Head = lazy(() =>
  type({
    version: `${VERSION}`,
    channels: "number > 0",
    categories: type({
      id: "string",
      name: "string",
      group: "string | null",
      title: "string",
    }).array(),
  }),
);

/** A channel, in the order `channelOf` writes it: no names, as a file has one for each channel. */
const Channels = lazy(() =>
  type([
    "string > 0",
    "string",
    "number.integer | null",
    "string[]",
    "string | null",
    "string",
    "string[]",
    "string | null",
    "string | null",
    "string[]",
    "boolean",
    "boolean",
  ]).array(),
);

type SavedChannel = ReturnType<typeof Channels>["infer"][number];

const folder = () => new Directory(Paths.cache, "channels");
const fileOf = (mark: string, number: number) => new File(folder(), `${mark}.${number}`);

/** Every file there, with the mark and number its name has when it is a list's. */
const saved = () =>
  (folder().exists ? folder().list() : []).map((file) => {
    const [, mark = null, number = ""] = /^([^.]+)\.(\d+)$/.exec(file.name) ?? [];

    return { file, mark, number: Number(number) };
  });

/** The numbers of the files saved under `mark`, the last first. Throws when the folder won't say. */
const saves = (mark: string) =>
  saved()
    .flatMap((each) => (each.mark === mark ? [each.number] : []))
    .sort((a, b) => b - a);

const categoriesOf = ({ categories }: Listed) =>
  categories.map(({ id, name, group, title }) => ({ id, name, group, title }));

const channelOf = (stream: NormalizedStream, { adult }: Listed): SavedChannel => [
  stream.id,
  stream.name,
  stream.number,
  [...stream.categoryIds],
  stream.guideId,
  stream.title,
  [...stream.tags],
  stream.region,
  stream.language,
  [...stream.topics],
  stream.searchUncertain === true,
  adult.has(stream.id),
];

const headOf = (list: Listed) =>
  `${JSON.stringify({ version: VERSION, channels: list.streams.length, categories: categoriesOf(list) })}\n`;

/**
 * Gives the list in a file's `text` to `begin`, a line at a time, and answers whether it checked
 * out. A channel is for adults when it was as the list was saved, or is by the rule of this build.
 */
function* readSteps(text: string, begin: Begin): Steps<boolean> {
  let at = text.indexOf("\n") + 1;
  const head = Head()(JSON.parse(text.slice(0, at)));

  if (head instanceof type.errors) return false;
  const forAdults = adultIn(head.categories);
  const take = begin(head.categories);
  const ids = new Set<string>();
  let count = 0;

  while (at < text.length) {
    yield;
    const end = text.indexOf("\n", at) + 1;

    // Cut short within a line.
    if (!end) return false;
    const read: unknown = JSON.parse(text.slice(at, end));
    at = end;

    if (!Channels().allows(read)) return false;
    const adult = new Set<string>();

    const streams = read.map((channel): NormalizedStream => {
      const [
        id,
        name,
        number,
        categoryIds,
        guideId,
        title,
        tags,
        region,
        language,
        topics,
        unsure,
        marked,
      ] = channel;

      ids.add(id);

      if (forAdults({ adult: marked, categoryIds })) adult.add(id);

      return {
        id,
        name,
        number,
        logoUrl: null,
        categoryIds,
        guideId,
        catchupDays: null,
        title,
        tags,
        region,
        language,
        topics,
        ...defined({ searchUncertain: unsure || undefined }),
      };
    });

    count += streams.length;
    take({ streams, adult });
  }

  // Every row, key and favourite goes by its id, which no other channel may have.
  return count === head.channels && ids.size === count;
}

/**
 * Up to `LINES` lines of the file, from the channel at `from`. Or why not: `refused` is asked about
 * each line and its channels.
 */
function* linesOf(
  list: Listed,
  from: number,
  refused: (line: string, streams: readonly NormalizedStream[]) => string | undefined = () =>
    undefined,
): Steps<{ readonly text: string } | { readonly why: string }> {
  let text = "";

  for (let at = from; at < Math.min(from + LINE * LINES, list.streams.length); at += LINE) {
    yield;
    const streams = list.streams.slice(at, at + LINE);
    const line = `${JSON.stringify(streams.map((stream) => channelOf(stream, list)))}\n`;
    const why = refused(line, streams);

    if (why) return { why };
    text += line;
  }

  return { text };
}

/** Compares `file` with one text after another, never holding much more of it than that text. */
function comparer(file: ReturnType<File["open"]>) {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let ahead = "";

  return {
    /** Whether the file reads on with `text`. */
    async readsOn(text: string): Promise<boolean> {
      while (ahead.length < text.length) {
        const bytes = await file.readBytes(PIECE);

        if (!bytes.length) return false;
        ahead += decoder.decode(bytes, { stream: true });
      }

      const same = ahead.startsWith(text);
      ahead = ahead.slice(text.length);

      return same;
    },
    /** Whether nothing follows. */
    ended: () => ahead === "" && file.offset === file.size,
  };
}

const LOGIN = "its text may hold part of the login";

// What the log says, with nothing of a list, its login or an address.
const unsaved = (why: string) =>
  console.warn(`A channel list wasn't saved, as ${why}. A list saved before stays.`);

const unread = () => console.warn("A saved channel list couldn't be read now. It stays.");

/** The lists kept in the app's cache folder. */
export function savedChannels(): SavedChannels {
  /** Saves and deletions, one at a time. */
  let changing: Promise<void> = Promise.resolve();

  const inTurn = (change: () => Promise<void>) => {
    changing = changing.then(change).catch(() => {
      // It goes with a later save or launch, and shows for no other login until then.
      console.warn("A saved channel list that is no longer needed couldn't be deleted now.");
    });

    return changing;
  };

  /** Gives the list in `file` to `begin`. Answers whether it checked out; undefined if unread. */
  async function check(file: File, begin: Begin, wanted: () => boolean) {
    const text = await file.text().catch(unread);

    if (text === undefined) return undefined;

    return (await inTasks(readSteps(text, begin), wanted).catch(() => false)) === true;
  }

  async function read(mark: string, begin: Begin, wanted: () => boolean) {
    let numbers: readonly number[] = [];

    try {
      numbers = saves(mark);
    } catch {
      unread();
    }

    for (const number of numbers) {
      const file = fileOf(mark, number);
      const whole = await check(file, begin, wanted);

      if (whole) return number;

      if (!wanted()) return null;

      // An older one may still be read.
      if (whole === undefined) continue;

      // Cut short or damaged, which it stays: no later launch reads it again.
      try {
        file.delete();
      } catch {
        // Skipped again until it goes with the next save.
      }
    }

    return null;
  }

  return {
    read,

    async list(mark, number, wanted) {
      let categories: Listed["categories"] = [];
      const streams: NormalizedStream[] = [];
      const adult = new Set<string>();

      const whole = await check(
        fileOf(mark, number),
        (given) => {
          categories = given;

          return (piece) => {
            streams.push(...piece.streams);

            for (const id of piece.adult) adult.add(id);
          };
        },
        wanted,
      );

      return whole ? { categories, streams, adult } : null;
    },

    async same(mark, number, list, wanted) {
      try {
        if (saves(mark)[0] !== number) return false;
        const file = fileOf(mark, number).open(FileMode.ReadOnly);

        try {
          const { readsOn, ended } = comparer(file);

          if (!(await readsOn(headOf(list)))) return false;

          for (let at = 0; at < list.streams.length; at += LINE * LINES) {
            const lines = await inTasks(linesOf(list, at), wanted);

            if (!lines || !("text" in lines) || !(await readsOn(lines.text))) return false;
          }

          return ended();
        } finally {
          file.close();
        }
      } catch {
        unread();

        return false;
      }
    },

    save: (mark, authority, list, wanted) =>
      inTurn(async () => {
        const { length } = list.streams;

        // An empty answer is more often a provider's hiccup than its list.
        if (!length || !wanted()) return;
        const secrets = secretsOf(authority);
        const ids = new Set([""]);
        let own: File | null = null;
        let whole = false;

        const refused = (line: string, streams: readonly NormalizedStream[]) => {
          if (holdsSecret(line, secrets)) return LOGIN;

          for (const { id } of streams) {
            if (ids.has(id)) return "two of its channels have one id, or one has none";
            ids.add(id);
          }

          return undefined;
        };

        try {
          if (holdsSecret(headOf(list), secrets)) return unsaved(LOGIN);
          folder().create({ intermediates: true, idempotent: true });
          const file = fileOf(mark, (saves(mark)[0] ?? 0) + 1);
          // Refused when it is there after all: no list is ever written over.
          file.create();
          own = file;
          await file.write(headOf(list), { append: true });

          for (let at = 0; at < length; at += LINE * LINES) {
            const lines = await inTasks(linesOf(list, at, refused), wanted);

            if (!lines) return;

            if ("why" in lines) return unsaved(lines.why);
            await file.write(lines.text, { append: true });
          }

          whole = wanted();
        } catch {
          unsaved("the phone's storage refused it");
        } finally {
          // The others go only once this one is whole; when it isn't, or is no longer wanted, it goes.
          if (!whole) own?.delete();
          else
            for (const { file, mark: of } of saved())
              if (of === mark && file.name !== own?.name) file.delete();
        }
      }),

    drop: (which) =>
      inTurn(async () => {
        for (const { file, mark } of saved()) if (which(mark)) file.delete();
      }),
  };
}
