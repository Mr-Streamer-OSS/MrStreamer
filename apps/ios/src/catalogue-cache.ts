import type { Json } from "@mrstreamer/contracts/json";
import type { Type } from "arktype";
import { lazy } from "@mrstreamer/contracts/lazy";
import type {
  LiveCatalogue,
  OnDemandCatalogue,
  ProviderCategory,
  ProviderChannel,
  ProviderTitle,
} from "@mrstreamer/core/provider";
import { pacer, type Steps } from "@mrstreamer/core/steps";
import { type } from "arktype";
import { Directory, File, Paths } from "expo-file-system";
import { encoded, MaybeFinite, queued, Url } from "./cache-file.ts";
import { inTasks } from "./library.ts";
import {
  holdsSecret,
  safeUrl,
  secretsFrom,
  type Secrets,
  type SourceLogin,
} from "./login-safety.ts";
import { defined } from "@mrstreamer/core/defined";

// Each subscription's last channel list and movie and series lists, as its provider gave them,
// kept in Caches/catalogues so a launch can show them before, or instead of, asking again.
// account.ts alone calls this module and decides when a copy shows, when one is saved and when
// one goes; this module only keeps the files. Caches is left out of backups, and iOS may empty
// it: a copy that is missing, unreadable or doubtful is simply not there, and the lists load as
// they would without one. Reading, saving and tidying never throw: a failure is a missing copy.
// Deleting a subscription's copies, which a new password waits on, answers whether they are gone,
// as a copy left behind would show again at the next launch. Nothing is logged.
//
// What is written is a copy of the fields the app reads, nothing else. An artwork address that
// could carry the login is written as none, while this session's lists keep it; a list with the
// password in any other text the provider sent isn't written at all. A read checks every row
// before anything shows.
// Each subscription's lists are read, written and deleted one operation at a time, per list, so a
// deletion waits for a write under way and a write never recreates what was deleted after it.
// A read checks the rows, and a write copies them, a few slices per task (library.ts `inTasks`),
// so taps go through meanwhile; one whose login is replaced or removed in between stops there,
// shows and writes nothing, and leaves the file to the deletion that follows it in the queue.
// Copying goes last, pausing while any list is read or worked out to show; a list that is still on
// its way, or never comes, holds no copy back.
// A write goes to a file beside the copy, then takes its place; on iOS that move deletes the copy
// first, so an app stopped in between leaves only the new file, which a read takes once it checks.
// A playlist's lists depend on its mapping of groups: each copy names the mapping it was made
// under (`mapping`), and a read under another doesn't check out, so a copy from before a change
// never shows after it, wherever the change stopped. A copy made under none names none, as copies
// before playlists did.

/** One subscription's list, with when its provider gave it, epoch milliseconds. */
export type Saved =
  | { readonly kind: "live"; readonly catalogue: LiveCatalogue; readonly fetchedAt: number }
  | { readonly kind: "titles"; readonly catalogue: OnDemandCatalogue; readonly fetchedAt: number };

type SavedKind = Saved["kind"];

const VERSION = 2;
const LEGACY_VERSION = 1;

/** A file larger than this isn't read or kept. */
const FILE_BYTES = 64 * 1024 * 1024;

/** Rows a list may have: categories, channels, movies or series. */
const ROWS = 250_000;

/** What every file together may take; the oldest go first past it. */
const TOTAL_BYTES = 256 * 1024 * 1024;

/** A copy older than this, or from further ahead than the clock may drift, isn't shown. */
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;
const MAX_AHEAD = 10 * 60 * 1000;

const folder = () => new Directory(Paths.cache, "catalogues");

const nameOf = (id: string, kind: SavedKind) => `${encoded(id)}.${kind}.json`;

const fileOf = (id: string, kind: SavedKind) => new File(folder(), nameOf(id, kind));
const pendingOf = (id: string, kind: SavedKind) => new File(folder(), `${nameOf(id, kind)}.next`);

const Category = lazy(() => type({ "+": "reject", id: "string", name: "string" }));

const Channel = lazy(() =>
  type({
    "+": "reject",
    id: "string",
    name: "string",
    number: MaybeFinite(),
    logoUrl: Url(),
    categoryIds: "string[]",
    guideId: "string | null",
    "adult?": "boolean",
    catchupDays: MaybeFinite(),
  }),
);

const Title = lazy(() =>
  type({
    "+": "reject",
    id: "string",
    name: "string",
    posterUrl: Url(),
    backdropUrl: Url(),
    rating: MaybeFinite(),
    addedAt: MaybeFinite(),
    releaseDate: "string | null",
    categoryIds: "string[]",
    adult: "boolean",
    container: "string | null",
    "tmdbId?": "string | null",
    "metadata?": "'lazy'",
    "episodeFiles?": "string[]",
  }),
);

const Head = {
  "+": "reject",
  version: `${LEGACY_VERSION} | ${VERSION}`,
  subscriptionId: "string",
  fetchedAt: "number",
  "mapping?": "string",
} as const;

/** A list as the envelope checks it: an array within the row bound. `rows` checks each row. */
const List = lazy(() => type("unknown[]").atMostLength(ROWS));

/** Each file's envelope and its lists; the rows are checked a slice at a time, each by its own schema. */
const Envelopes = lazy(() => ({
  live: type({
    ...Head,
    kind: "'live'",
    catalogue: type({ "+": "reject", categories: List(), channels: List() }),
  }),
  titles: type({
    ...Head,
    kind: "'titles'",
    catalogue: type({
      "+": "reject",
      movieCategories: List(),
      movies: List(),
      seriesCategories: List(),
      series: List(),
    }),
  }),
}));

/** Each of `list` as `row` checks it and `safe` admits it, a slice at a time; null at the first that fails. */
function* rows<R>(
  list: readonly unknown[],
  row: Type<R>,
  safe?: (value: Type<R>["infer"]) => boolean,
): Steps<Type<R>["infer"][] | null> {
  const due = pacer();
  const checked: Type<R>["infer"][] = [];

  for (const each of list) {
    if (due()) yield;
    const result = row(each);

    if (result instanceof type.errors || (safe && !safe(result))) return null;
    checked.push(result);
  }

  return checked;
}

/**
 * `head` as `id`'s saved `kind` made under `mapping`, or "invalid": its envelope, its age, then
 * every row of every list. Copies written under `LEGACY_VERSION` are checked against `secrets`
 * too before they are trusted. Nothing of it is answered until all have checked.
 */
function* checked(
  head:
    ReturnType<typeof Envelopes>["live"]["infer"] | ReturnType<typeof Envelopes>["titles"]["infer"],
  id: string,
  kind: SavedKind,
  secrets: Secrets,
  mapping: string | null,
): Steps<{ readonly saved: Saved; readonly legacy: boolean } | "invalid"> {
  const stands = (head: { subscriptionId: string; fetchedAt: number; mapping?: string }) => {
    const age = Date.now() - head.fetchedAt;

    return (
      head.subscriptionId === id &&
      (head.mapping ?? null) === mapping &&
      age <= MAX_AGE &&
      age >= -MAX_AHEAD
    );
  };

  if (!stands(head)) return "invalid";
  const legacy = head.version === LEGACY_VERSION;
  const safeCategory = legacy ? (row: ProviderCategory) => !holdsCategory(row, secrets) : undefined;

  if (head.kind === "live") {
    const categories = yield* rows(head.catalogue.categories, Category(), safeCategory);

    if (!categories) return "invalid";

    const safeChannel = legacy
      ? (row: ProviderChannel) =>
          (row.logoUrl === null || safeUrl(row.logoUrl, secrets) === row.logoUrl) &&
          !holdsChannel(row, secrets)
      : undefined;

    const channels = yield* rows(head.catalogue.channels, Channel(), safeChannel);

    if (!channels) return "invalid";

    return {
      saved: { kind: "live", catalogue: { categories, channels }, fetchedAt: head.fetchedAt },
      legacy,
    };
  }

  const safeTitle = legacy
    ? (row: ProviderTitle) =>
        (row.posterUrl === null || safeUrl(row.posterUrl, secrets) === row.posterUrl) &&
        (row.backdropUrl === null || safeUrl(row.backdropUrl, secrets) === row.backdropUrl) &&
        !holdsTitle(row, secrets)
    : undefined;

  const movieCategories = yield* rows(head.catalogue.movieCategories, Category(), safeCategory);

  if (!movieCategories) return "invalid";
  const movies = yield* rows(head.catalogue.movies, Title(), safeTitle);

  if (!movies) return "invalid";
  const seriesCategories = yield* rows(head.catalogue.seriesCategories, Category(), safeCategory);

  if (!seriesCategories) return "invalid";
  const series = yield* rows(head.catalogue.series, Title(), safeTitle);

  if (!series) return "invalid";
  const catalogue = { movieCategories, movies, seriesCategories, series };

  return {
    saved: { kind: "titles", catalogue, fetchedAt: head.fetchedAt },
    legacy,
  };
}

/** Deletes the file if it is there, whatever stops it. */
function discard(file: File) {
  try {
    if (file.exists) file.delete();
  } catch {
    // Left for the next launch's tidying.
  }
}

/**
 * The file's list if it reads whole and checks out as `id`'s `kind` under `mapping`; "none" when
 * there is none or it doesn't, which deletes it. "stopped" when `wanted` failed while its rows
 * were checked: the file is left as it is, for the deletion queued behind.
 */
async function load(
  file: File,
  id: string,
  kind: SavedKind,
  secrets: Secrets,
  mapping: string | null,
  wanted: () => boolean,
): Promise<{ readonly saved: Saved; readonly legacy: boolean } | "none" | "stopped"> {
  if (!file.exists) return "none";

  try {
    if (file.size > FILE_BYTES) throw new RangeError("Too large");

    const json: unknown = JSON.parse(await file.text());
    const head = Envelopes()[kind === "live" ? "live" : "titles"](json);

    if (head instanceof type.errors) throw new TypeError();
    const result = await inTasks(checked(head, id, kind, secrets, mapping), wanted);

    if (result === null) return "stopped";

    if (result === "invalid") throw new TypeError();

    return result;
  } catch {
    discard(file);

    return "none";
  }
}

/** Writes a verified legacy copy back under `VERSION` so later launches don't re-scan every row. */
async function upgradeLegacy(
  id: string,
  saved: Saved,
  mapping: string | null,
  stands: () => boolean,
  fresh: () => boolean,
): Promise<void> {
  const { kind } = saved;
  const file = fileOf(id, kind);

  if (!stands() || !fresh() || !file.exists) return;
  const pending = pendingOf(id, kind);

  try {
    const text = JSON.stringify({
      version: VERSION,
      subscriptionId: id,
      fetchedAt: saved.fetchedAt,
      mapping: mapping ?? undefined,
      kind,
      catalogue: saved.catalogue,
    });

    pending.create({ overwrite: true });
    await pending.write(text);

    if (!stands() || !fresh() || !file.exists || pending.size > FILE_BYTES) return discard(pending);
    await pending.move(file, { overwrite: true });

    if (!stands()) return discard(file);
    shed(nameOf(id, kind), false);
  } catch {
    discard(pending);
  }
}

/** Rises with each queued write or drop per list so a legacy upgrade never overwrites a newer save. */
const generations = new Map<string, number>();

const bump = (key: string) => generations.set(key, (generations.get(key) ?? 0) + 1);

/**
 * `id`'s saved `kind` made under `mapping` and free of `login`, or null when there is none that
 * checks out. A write left halfway takes the copy's place while `stands` holds, as the app was
 * stopped before it could; every other file of the list that doesn't check out is deleted. Null
 * too, leaving the files, once `stands` fails while the rows are checked.
 */
export function readList(
  id: string,
  kind: SavedKind,
  login: SourceLogin,
  mapping: string | null,
  stands: () => boolean,
) {
  const secrets = secretsFrom(login);
  const key = nameOf(id, kind);
  const gen = generations.get(key) ?? 0;
  const fresh = () => (generations.get(key) ?? 0) === gen;

  return queued(key, null, async () => {
    const pending = pendingOf(id, kind);
    const kept = await load(fileOf(id, kind), id, kind, secrets, mapping, stands);

    if (kept === "stopped") return null;

    if (kept !== "none") {
      discard(pending);

      if (!stands()) return null;

      if (kept.legacy) {
        void queued(key, undefined, () => upgradeLegacy(id, kept.saved, mapping, stands, fresh));
      }

      return kept.saved;
    }

    const left = await load(pending, id, kind, secrets, mapping, stands);

    if (left === "stopped") return null;

    if (left === "none" || !stands()) {
      discard(pending);

      return null;
    }

    await pending.move(fileOf(id, kind), { overwrite: true });

    if (!stands()) {
      discard(fileOf(id, kind));

      return null;
    }

    if (left.legacy) {
      void queued(key, undefined, () => upgradeLegacy(id, left.saved, mapping, stands, fresh));
    }

    return left.saved;
  });
}

/**
 * Saves `saved` as `id`'s copy of its list made under `mapping`, while `stands` holds: checked
 * between the slices that copy its rows, before the write, while it waits on the disk, and once the
 * copy is in place, which goes again when it no longer holds.
 * `login` is what signs the subscription in, kept out of the copy. Never rejects.
 */
export function writeList(
  id: string,
  saved: Saved,
  login: SourceLogin,
  mapping: string | null,
  stands: () => boolean,
): Promise<void> {
  const { kind } = saved;
  const key = nameOf(id, kind);
  bump(key);

  return queued(key, undefined, async () => {
    if (!stands()) return;
    // Stopped once `stands` fails, or not kept when the password is in the provider's text. It goes
    // last, so channels and titles show before their copies are made.
    const text = await inTasks(textOf(id, saved, login, mapping), stands, true);

    if (text === null || text === false) return;
    folder().create({ intermediates: true, idempotent: true });
    const pending = pendingOf(id, kind);

    try {
      pending.create({ overwrite: true });
      await pending.write(text);

      if (!stands() || pending.size > FILE_BYTES) return discard(pending);
      await pending.move(fileOf(id, kind), { overwrite: true });
    } catch {
      return discard(pendingOf(id, kind));
    }

    if (!stands()) return discard(fileOf(id, kind));
    shed(nameOf(id, kind), false);
  });
}

/**
 * Deletes `id`'s copies once whatever reads or writes them has finished. Answers whether none is
 * left of either list, the copy or a write left halfway: false when the disk refuses a deletion.
 * Never rejects.
 */
export async function dropLists(id: string): Promise<boolean> {
  const gone = await Promise.all(
    (["live", "titles"] as const).map((kind) => {
      const key = nameOf(id, kind);
      bump(key);

      return queued(key, false, async () => {
        const files = [fileOf(id, kind), pendingOf(id, kind)];

        for (const file of files) if (file.exists) file.delete();

        return files.every((file) => !file.exists);
      });
    }),
  );

  return gone.every(Boolean);
}

/**
 * At launch, before any list is read: deletes every file but the copies of `ids`, the saved
 * subscriptions, and keeps them all within the folder's budget.
 */
export function pruneLists(ids: readonly string[]): void {
  try {
    const at = folder();

    if (!at.exists) return;

    const kept = new Set(
      ids.flatMap((id) =>
        (["live", "titles"] as const).flatMap((kind) => [
          nameOf(id, kind),
          `${nameOf(id, kind)}.next`,
        ]),
      ),
    );

    for (const entry of at.list()) {
      if (!kept.has(entry.name)) entry.delete();
    }

    shed(null, true);
  } catch {
    // Tried again at the next launch.
  }
}

/**
 * While the files take more than the budget, deletes copies, the movie and series lists before
 * the channel lists, each the least recently written first, but never `keep`. With `pending`,
 * which only launch passes before any list is read or written, writes left halfway go as copies
 * do; later, one may be a write under way, and stays.
 */
function shed(keep: string | null, pending: boolean) {
  const files = folder()
    .list()
    .filter((entry) => entry instanceof File);

  let total = files.reduce((sum, file) => sum + file.size, 0);

  if (total <= TOTAL_BYTES) return;
  const order = (file: File) => (file.name.includes(".titles.json") ? 0 : 1);

  const copies = files
    .filter(
      (file) =>
        (file.name.endsWith(".json") || (pending && file.name.endsWith(".json.next"))) &&
        file.name !== keep,
    )
    .toSorted(
      (a, b) => order(a) - order(b) || (a.modificationTime ?? 0) - (b.modificationTime ?? 0),
    );

  for (const file of copies) {
    if (total <= TOTAL_BYTES) return;
    total -= file.size;
    discard(file);
  }
}

/**
 * The file's text for `saved`, a slice of rows at a time: its rows with the fields the app reads,
 * artwork addresses that may carry the login as none. False when any other text of a row holds
 * the password or an uncertain value whole, as nothing then says what else of the login a row
 * carries; their numbers and field names aren't text.
 */
function* textOf(
  id: string,
  saved: Saved,
  login: SourceLogin,
  mapping: string | null,
): Steps<string | false> {
  const known = secretsFrom(login);
  const art = (url: string | null) => safeUrl(url, known);
  let catalogue: LiveCatalogue | OnDemandCatalogue;

  if (saved.kind === "live") {
    const categories = yield* copies(saved.catalogue.categories, categoryCopy, (row) =>
      holdsCategory(row, known),
    );

    if (!categories) return false;

    const channels = yield* copies(
      saved.catalogue.channels,
      (each) => channelCopy(each, art),
      (row) => holdsChannel(row, known),
    );

    if (!channels) return false;
    catalogue = { categories, channels } satisfies LiveCatalogue;
  } else {
    const { movieCategories, movies, seriesCategories, series } = saved.catalogue;
    const titleOf = (each: ProviderTitle) => titleCopy(each, art);
    const checkCategory = (row: ProviderCategory) => holdsCategory(row, known);
    const checkTitle = (row: ProviderTitle) => holdsTitle(row, known);
    const movieCopies = yield* copies(movieCategories, categoryCopy, checkCategory);

    if (!movieCopies) return false;
    const movieRows = yield* copies(movies, titleOf, checkTitle);

    if (!movieRows) return false;
    const seriesCopies = yield* copies(seriesCategories, categoryCopy, checkCategory);

    if (!seriesCopies) return false;
    const seriesRows = yield* copies(series, titleOf, checkTitle);

    if (!seriesRows) return false;
    catalogue = {
      movieCategories: movieCopies,
      movies: movieRows,
      seriesCategories: seriesCopies,
      series: seriesRows,
    } satisfies OnDemandCatalogue;
  }

  return JSON.stringify({
    version: VERSION,
    subscriptionId: id,
    fetchedAt: saved.fetchedAt,
    mapping: mapping ?? undefined,
    kind: saved.kind,
    catalogue,
  });
}

/** `list` copied by `copy`, a slice at a time; false at the first copy for which `unsafe` holds. */
function* copies<A, B extends Json>(
  list: readonly A[],
  copy: (each: A) => B,
  unsafe: (row: B) => boolean,
): Steps<B[] | false> {
  const due = pacer();
  const copied: B[] = [];

  for (const each of list) {
    if (due()) yield;
    const row = copy(each);

    if (unsafe(row)) return false;
    copied.push(row);
  }

  return copied;
}

const holdsCategory = (row: ProviderCategory, secrets: Secrets) =>
  holdsSecret(row.id, secrets) || holdsSecret(row.name, secrets);

const holdsChannel = (row: ProviderChannel, secrets: Secrets) =>
  holdsSecret(row.id, secrets) ||
  holdsSecret(row.name, secrets) ||
  (row.guideId !== null && holdsSecret(row.guideId, secrets)) ||
  row.categoryIds.some((id) => holdsSecret(id, secrets));

const holdsTitle = (row: ProviderTitle, secrets: Secrets) =>
  holdsSecret(row.id, secrets) ||
  holdsSecret(row.name, secrets) ||
  (row.releaseDate !== null && holdsSecret(row.releaseDate, secrets)) ||
  (row.container !== null && holdsSecret(row.container, secrets)) ||
  (row.tmdbId !== undefined && row.tmdbId !== null && holdsSecret(row.tmdbId, secrets)) ||
  (row.metadata !== undefined && holdsSecret(row.metadata, secrets)) ||
  row.categoryIds.some((id) => holdsSecret(id, secrets)) ||
  (row.episodeFiles !== undefined && row.episodeFiles.some((file) => holdsSecret(file, secrets)));

type Art = (url: string | null) => string | null;

const categoryCopy = ({ id, name }: ProviderCategory) => ({ id, name }) satisfies ProviderCategory;

const channelCopy = (channel: ProviderChannel, art: Art) =>
  ({
    id: channel.id,
    name: channel.name,
    number: channel.number,
    logoUrl: art(channel.logoUrl),
    categoryIds: [...channel.categoryIds],
    guideId: channel.guideId,
    ...defined({ adult: channel.adult }),
    catchupDays: channel.catchupDays,
  }) satisfies ProviderChannel;

const titleCopy = (title: ProviderTitle, art: Art) =>
  ({
    id: title.id,
    name: title.name,
    posterUrl: art(title.posterUrl),
    backdropUrl: art(title.backdropUrl),
    rating: title.rating,
    addedAt: title.addedAt,
    releaseDate: title.releaseDate,
    categoryIds: [...title.categoryIds],
    adult: title.adult,
    container: title.container,
    ...defined({
      tmdbId: title.tmdbId,
      metadata: title.metadata,
      episodeFiles: title.episodeFiles === undefined ? undefined : [...title.episodeFiles],
    }),
  }) satisfies ProviderTitle;
