// The downloads on disk, in the SQLite database the viewing record and the watchlist share
// (database.ts): one row per download in a table of its own, which builds before downloads never
// read or erase. A row is the download's whole record as one document: the exact provider file it
// was made from, what was kept of its details, how far its transfer got and how far the copy was
// watched here. Its bytes and artwork live in its managed folder (services/downloads.ts).
// Erasing an account's viewing data leaves these rows: a copy is the viewer's until they delete it.
// A row this build can't read, as one a later build wrote, is left as it is, and so are its files.
// A key a record doesn't declare is read and written back with it: what a pause and a place in
// the queue add (`pausedAt`, `order`) are optional keys of that kind, so a build before them reads
// such a record, ignores both and keeps them through its own writes. So is an episode's series
// (`series`): a build before it keeps it and queues episodes without one.
import type { DatabaseSync } from "node:sqlite";
import type { DownloadFailure } from "@mrstreamer/contracts/downloads";
import { RawTitleRef } from "@mrstreamer/contracts/ondemand";
import type { Failed } from "@mrstreamer/core/failure";
import { type } from "arktype";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { t } from "@mrstreamer/core/i18n";
import { attempt, Database, transaction, unavailable } from "./database.ts";
import { lazy, type Infer } from "@mrstreamer/contracts/lazy";
import { defined } from "@mrstreamer/core/defined";

/** What was kept of a title's details for its copy, shown without asking anyone. */
const About = lazy(() =>
  type({
    name: "string",
    episodeName: "string | null",
    year: "number | null",
    duration: "number | null",
    originalLanguage: "string | null",
    /** The content type of each kept picture, or null without one. */
    poster: "string | null",
    wide: "string | null",
  }),
);

export type About = Infer<typeof About>;

/**
 * Which file the partial bytes are of, as the provider's answers said: the address they came
 * from after redirects, by its fingerprint (`resourceKey`), its strong mark, and the whole file's
 * size. A transfer goes on from them only for an answer that says the same.
 */
const PartIdentity = lazy(() =>
  type({ resource: "string", mark: "string", size: "number.integer >= 0" }),
);

export type PartIdentity = Infer<typeof PartIdentity>;

/**
 * What an episode's series version said as the episode was queued: its TMDB id, which tells a
 * series the provider gave its id to apart from the one before, and its seasons in its order
 * (`DownloadSeries`), which its copies are placed and played on by.
 */
const SeriesKept = lazy(() =>
  type({
    tmdb: "string | null",
    seasons: type({
      number: "number.integer >= 0",
      episodes: "(number.integer >= 0)[]",
    }).array(),
    sourceOrder: "boolean",
  }),
);

export type SeriesKept = Infer<typeof SeriesKept>;

const Stored = lazy(() =>
  type({
    id: "string",
    /**
     * The account the file is of: what a removed subscription's unfinished downloads are found
     * by.
     */
    account: "string",
    /** The subscription it was asked of; another one of the same account asks after a re-add. */
    subscriptionId: "string",
    title: RawTitleRef(),
    /** The listing the file was resolved from, and the login it was read under. */
    listingKey: "string",
    sourceStamp: "string",
    container: "string",
    /** Parent of this copy's UUID folder; absent for the default app-relative folder. */
    "directory?": "string",
    /** Identity marker stored in `.mrstreamer-storage` inside a chosen folder. */
    "directoryMark?": "string",
    /** Incomplete destination owned by a move; directory stays authoritative until commit. */
    "moveTo?": "string",
    /** UUID folder for a moved copy; older copies use their record ID. */
    "folderId?": "string",
    /** UUID reserved before creating an incomplete move target. */
    "moveId?": "string",
    /** Device and inode of the selected destination when the move was admitted. */
    "moveDevice?": "string",
    /** Old folder to clean only after the new location is durably committed. */
    "moveFrom?": "string",
    "moveToken?": "string",
    "sourceToken?": "string",
    about: About(),
    state: "'queued' | 'failed' | 'complete'",
    /** Why it failed, as `DownloadFailure` says; only while failed. */
    "failure?": "object",
    /** When the viewer paused it, while queued: it waits until resumed. */
    "pausedAt?": "number",
    /**
     * Its place among the unfinished downloads; one without sorts by `addedAt`, as an older build
     * added it.
     */
    "order?": "number",
    /**
     * An episode's series, as `SeriesKept` says; one this build can't read counts as none, so its
     * copy still shows and plays, alone.
     */
    "series?": "object",
    /** The whole file's size, once known. */
    size: "number.integer >= 0 | null",
    /** Bytes in the partial file, or of the copy once complete. */
    received: "number.integer >= 0",
    identity: PartIdentity().or("null"),
    /** Its transfer started again from the start, as when the file changed. */
    restarted: "boolean",
    addedAt: "number",
    completedAt: "number | null",
    progress: type({ position: "number >= 0", duration: "number > 0", at: "number" }).or("null"),
  }),
);

type Stored = Infer<typeof Stored>;

/** A download's record as the service keeps it. */
export type StoredDownload = Omit<Stored, "failure" | "series"> & {
  readonly failure?: DownloadFailure;
  readonly series?: SeriesKept;
};

const FAILURES: ReadonlySet<string> = new Set(["disk-full", "folder", "stream", "app"]);

/** Every row of the downloads table: the records read, and the ids of those that couldn't be. */
export interface Inventory {
  readonly records: readonly StoredDownload[];
  readonly unreadable: ReadonlySet<string>;
}

const StoredText = type("string");

const Cleanup = type({
  path: "string > 0",
  "token?": "string",
  "mark?": "string",
  "device?": "string",
});

export type PendingCleanup = typeof Cleanup.infer;

export class DownloadStore extends Context.Service<
  DownloadStore,
  {
    /**
     * Every download this build can read, in the order they were added, and the ids of rows it
     * can't: what is kept for those isn't another download's to clean up.
     */
    readonly list: Effect.Effect<Inventory, Failed>;
    readonly folder: Effect.Effect<string | null, Failed>;
    setFolder(path: string): Effect.Effect<void, Failed>;
    /** Stores a download's record, new or changed. */
    put(download: StoredDownload, durable?: boolean): Effect.Effect<void, Failed>;
    /** Stores several records in one transaction: all of them, or none when it fails. */
    putMany(downloads: readonly StoredDownload[]): Effect.Effect<void, Failed>;
    readonly cleanups: Effect.Effect<readonly PendingCleanup[], Failed>;
    deferCleanup(
      download: StoredDownload,
      pending: readonly PendingCleanup[],
    ): Effect.Effect<void, Failed>;
    forgetCleanup(path: string): Effect.Effect<void, Failed>;
    removeWithCleanup(id: string, pending: readonly PendingCleanup[]): Effect.Effect<void, Failed>;
    remove(id: string): Effect.Effect<void, Failed>;
  }
>()("mrstreamer/DownloadStore") {}

function prepareDownloads(db: DatabaseSync): void {
  db.exec(
    `create table if not exists download_folder (id integer primary key, path text not null)`,
  );
  db.exec(
    "create table if not exists download_cleanup (path text primary key, record text not null)",
  );
  db.exec(`create table if not exists downloads (
    id text primary key,
    added_at integer not null,
    record text not null
  )`);
}

export const downloadStoreLayer = Layer.effect(
  DownloadStore,
  Effect.gen(function* () {
    const opened = yield* Database;

    if ("failure" in opened) return closed(() => opened.failure);

    return yield* attempt(() => {
      const { db } = opened;
      prepareDownloads(db);
      const all = db.prepare("select id, record from downloads order by added_at, rowid");

      const write = db.prepare(`insert into downloads (id, added_at, record) values (?, ?, ?)
        on conflict (id) do update set record = excluded.record`);

      const remove = db.prepare("delete from downloads where id = ?");
      const allCleanups = db.prepare("select path, record from download_cleanup");

      const insertCleanup = db.prepare(
        "insert or replace into download_cleanup (path, record) values (?, ?)",
      );

      const deleteCleanup = db.prepare("delete from download_cleanup where path = ?");

      // Restore the connection's actual policy, including on a failed durable write.
      const durable = (run: () => void) => {
        const previous = Number(db.prepare("pragma synchronous").get()?.synchronous);
        db.exec("pragma synchronous = full");

        try {
          run();
        } finally {
          db.exec(`pragma synchronous = ${previous}`);
        }
      };

      const save = (download: StoredDownload) => {
        write.run(download.id, download.addedAt, JSON.stringify(Stored().assert(download)));
      };

      return {
        cleanups: attempt(() => allCleanups.all()).pipe(
          Effect.flatMap((rows) => {
            const pending: PendingCleanup[] = [];

            for (const row of rows) {
              const parsed = readCleanup(row.record);

              if (parsed === null || parsed.path !== row.path) {
                return unavailable(t("Downloads can't be opened."));
              }

              pending.push(parsed);
            }

            return Effect.succeed(pending);
          }),
        ),
        deferCleanup: (download: StoredDownload, pending: readonly PendingCleanup[]) =>
          attempt(() =>
            durable(() =>
              transaction(db, () => {
                for (const item of pending) insertCleanup.run(item.path, JSON.stringify(item));
                save(download);
              }),
            ),
          ),
        forgetCleanup: (path: string) =>
          attempt(() =>
            durable(() => {
              deleteCleanup.run(path);
            }),
          ),
        removeWithCleanup: (id: string, pending: readonly PendingCleanup[]) =>
          attempt(() =>
            durable(() =>
              transaction(db, () => {
                for (const item of pending) insertCleanup.run(item.path, JSON.stringify(item));
                remove.run(id);
              }),
            ),
          ),
        folder: attempt(() => {
          const row = db.prepare("select path from download_folder where id = 1").get();

          return row ? String(row.path) : null;
        }),
        setFolder: (path: string) =>
          attempt(() => {
            db.prepare(
              "insert into download_folder (id, path) values (1, ?) on conflict(id) do update set path = excluded.path",
            ).run(path);
          }),
        list: attempt((): Inventory => {
          const records: StoredDownload[] = [];
          const unreadable = new Set<string>();

          for (const row of all.all()) {
            const parsed = readRecord(row.record);

            if (parsed !== null && parsed.id === row.id) records.push(parsed);
            else unreadable.add(String(row.id));
          }

          return { records, unreadable };
        }),
        put: (download: StoredDownload, flush = false) =>
          attempt(() => {
            if (flush) durable(() => save(download));
            else save(download);
          }),
        putMany: (downloads: readonly StoredDownload[]) =>
          attempt(() =>
            transaction(db, () => {
              for (const download of downloads) {
                write.run(download.id, download.addedAt, JSON.stringify(Stored().assert(download)));
              }
            }),
          ),
        remove: (id: string) =>
          attempt(() => {
            remove.run(id);
          }),
      };
    }).pipe(Effect.catch(() => Effect.succeed(closed(() => t("Downloads can't be opened.")))));
  }),
);

/** A pending cleanup row as this build knows them, or null. */
function readCleanup(
  record: import("node:sqlite").SQLOutputValue | undefined,
): PendingCleanup | null {
  const text = StoredText(record);

  if (text instanceof type.errors) return null;

  try {
    const parsed = Cleanup(JSON.parse(text));

    return parsed instanceof type.errors ? null : parsed;
  } catch {
    return null;
  }
}

/** A row's record as this build knows them, or null. */
function readRecord(
  record: import("node:sqlite").SQLOutputValue | undefined,
): StoredDownload | null {
  try {
    const parsed = Stored()(JSON.parse(String(record)));

    if (parsed instanceof type.errors) return null;
    const { failure, series, ...rest } = parsed;
    const kept = series === undefined ? null : SeriesKept()(series);

    return {
      ...rest,
      ...defined({
        failure: failure ? failureOf(failure) : undefined,
        series: kept && !(kept instanceof type.errors) ? kept : undefined,
      }),
    };
  } catch {
    return null;
  }
}

/** A stored failure as this build knows them; one it doesn't is an unexpected one. */
function failureOf(stored: NonNullable<Stored["failure"]>): DownloadFailure {
  return "kind" in stored &&
    type.keywords.string.root.allows(stored.kind) &&
    FAILURES.has(stored.kind)
    ? (stored as DownloadFailure)
    : { kind: "app", error: { kind: "unexpected", detail: t("This download stopped.") } };
}

/**
 * A store whose every call fails with `detail`, made when it fails so it says so in the interface
 * language of the moment.
 */
function closed(detail: () => string): DownloadStore["Service"] {
  const fail = Effect.suspend(() => unavailable(detail()));

  return {
    cleanups: fail,
    deferCleanup: () => fail,
    forgetCleanup: () => fail,
    removeWithCleanup: () => fail,
    folder: fail,
    setFolder: () => fail,
    list: fail,
    put: () => fail,
    putMany: () => fail,
    remove: () => fail,
  };
}
