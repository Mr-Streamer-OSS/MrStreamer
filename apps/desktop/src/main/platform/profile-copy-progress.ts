// Personal resume positions for household copies. Inventory documents retain their legacy
// positions for older builds, but only an explicit playback write changes this table.
import { AdmittedSettings } from "../services/preferences.ts";
import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_PROFILE_ID, type ActiveProfile } from "@mrstreamer/contracts/profiles";
import { type } from "arktype";
import { Failed } from "@mrstreamer/core/failure";
import * as Effect from "effect/Effect";
import { attempt, Database, transaction, unavailable } from "./database.ts";
import { Profiles } from "./profile-store.ts";

const Position = type({ position: "number >= 0", duration: "number > 0" });

// Recordings may retain a position without claiming a final media length.
const RecordingPosition = type({ position: "number >= 0", duration: "number >= 0" });

type Position = typeof Position.infer;

type CopyKind = "download" | "recording";

/** A copy whose position is read, with the one its inventory document kept, if any. */
interface AskedCopy {
  readonly id: string;
  readonly legacy: Position | null;
}

const SCHEMA = `create table if not exists profile_copy_progress (
  profile_id text not null,
  kind text not null,
  copy_id text not null,
  position real,
  duration real,
  watched_at real,
  primary key (profile_id, kind, copy_id)
)`;

/** Standalone ports may omit the registry; deleted owners cannot save progress. */
function ownerAvailable(db: DatabaseSync, owner: string): boolean {
  if (!db.prepare("select 1 from sqlite_master where type = 'table' and name = 'profiles'").get())
    return true;

  const registered = db.prepare("select * from profiles where id = ?").get(owner);

  return !!registered && registered["deleting"] !== 1;
}

/** Captures a viewing owner before a copy opens; retained callbacks never read active again. */
export const copyProgress = Effect.gen(function* () {
  const opened = yield* Database;
  const profiles = yield* Profiles;
  let initialized = false;

  const access = <A>(owner: ActiveProfile, run: (db: DatabaseSync, owner: string) => A) =>
    Effect.gen(function* () {
      if ("failure" in opened) return yield* unavailable(opened.failure);

      return yield* attempt(() => {
        // A deleted/tombstoned owner must never recreate progress through a retained callback.
        if (!ownerAvailable(opened.db, owner.id))
          throw new Failed({
            error: {
              kind: "unexpected",
              detail: "This viewing profile is unavailable or being deleted.",
            },
          });

        if (!initialized) {
          opened.db.exec(SCHEMA);

          if (
            !opened.db
              .prepare("pragma table_info(profile_copy_progress)")
              .all()
              .some((column) => column.name === "watched_at")
          )
            opened.db.exec("alter table profile_copy_progress add column watched_at real");
          initialized = true;
        }

        return run(opened.db, owner.id);
      });
    });

  /**
   * The positions of `copies`, read in one query. The downloads list asks for all of them a few
   * times a second: a statement for each leaves tens of thousands to free at once, which stops the
   * app for a quarter of a second. A copy without a row is seeded once, including absence and zero.
   * A failed migration leaves the legacy data intact.
   */
  const readAll = (owner: ActiveProfile, kind: CopyKind, copies: readonly AskedCopy[]) =>
    copies.length === 0
      ? Effect.succeed<ReadonlyMap<string, Position | null>>(new Map())
      : access(owner, (db, owner): ReadonlyMap<string, Position | null> => {
          const accepted = kind === "recording" ? RecordingPosition : Position;
          const ids = JSON.stringify(copies.map((copy) => copy.id));

          // Only the copies asked for: rows of deleted copies stay in the table. The cross join
          // makes SQLite look each one up by its key.
          const select = () =>
            new Map(
              db
                .prepare(
                  `select copy_id, position, duration from json_each(?) as asked
                  cross join profile_copy_progress
                  where profile_id = ? and kind = ? and copy_id = asked.value`,
                )
                .all(ids, owner, kind)
                .map(({ copy_id, ...row }) => [copy_id, row]),
            );

          let rows = select();
          const unseeded = copies.filter((copy) => !rows.has(copy.id));

          if (unseeded.length > 0)
            rows = transaction(db, () => {
              const insert = db.prepare(
                `insert or ignore into profile_copy_progress
                (profile_id, kind, copy_id, position, duration) values (?, ?, ?, ?, ?)`,
              );

              for (const { id, legacy } of unseeded) {
                const seed = owner === DEFAULT_PROFILE_ID ? legacy : null;

                if (seed) accepted.assert(seed);
                insert.run(owner, kind, id, seed?.position ?? null, seed?.duration ?? null);
              }

              return select();
            });

          return new Map(
            copies.map(({ id }) => {
              const row = rows.get(id);

              // A seeded absence keeps both columns null.
              return [id, row?.position === null ? null : accepted.assert(row)];
            }),
          );
        });

  const of = (owner: ActiveProfile) => ({
    owner,
    /** False only when the registry definitively lacks or tombstones the owner; never writes. */
    available:
      "failure" in opened
        ? unavailable(opened.failure)
        : attempt(() => ownerAvailable(opened.db, owner.id)),
    /** One copy's position; see `readAll`. */
    read: (kind: CopyKind, id: string, legacy: Position | null) =>
      Effect.map(readAll(owner, kind, [{ id, legacy }]), (kept) => kept.get(id) ?? null),
    /** Every asked copy's position, by its id. */
    readAll: (kind: CopyKind, copies: readonly AskedCopy[]) => readAll(owner, kind, copies),
    /** Explicit recording writes have a captured user time; seeds and downloads do not. */
    recordings: access(owner, (db, owner) =>
      db
        .prepare(
          `select copy_id, position, duration, watched_at from profile_copy_progress
        where profile_id = ? and kind = 'recording' and position is not null
        order by watched_at desc, copy_id asc`,
        )
        .all(owner)
        .map((row) => ({
          id: type("string").assert(row.copy_id),
          ...RecordingPosition.assert(row),
          at: type("number | null").assert(row.watched_at),
        })),
    ),
    write: (kind: CopyKind, id: string, position: number, duration: number, watchedAt?: number) =>
      access(owner, (db, owner) => {
        (kind === "recording" ? RecordingPosition : Position).assert({ position, duration });

        db.prepare(
          `insert into profile_copy_progress
          (profile_id, kind, copy_id, position, duration, watched_at) values (?, ?, ?, ?, ?, ?)
          on conflict (profile_id, kind, copy_id) do update
          set position = excluded.position, duration = excluded.duration, watched_at = excluded.watched_at`,
        ).run(
          owner,
          kind,
          id,
          duration === 0 ? position : Math.min(position, duration),
          duration,
          watchedAt ?? null,
        );
      }),
  });

  const admit = Effect.flatMap(Effect.serviceOption(AdmittedSettings), (admitted) =>
    admitted._tag === "Some"
      ? Effect.succeed(of(admitted.value.owner))
      : Effect.map(profiles.active, of),
  );

  return {
    admit,
    of,
    // Existing callers retain their request-time semantics until their session contract carries
    // its admitted owner. Copy-open paths retain `admit` across asynchronous file checks.
    read: (kind: CopyKind, id: string, legacy: Position | null) =>
      Effect.flatMap(admit, (owner) => owner.read(kind, id, legacy)),
    write: (kind: CopyKind, id: string, position: number, duration: number) =>
      Effect.flatMap(admit, (owner) => owner.write(kind, id, position, duration)),
  };
});
