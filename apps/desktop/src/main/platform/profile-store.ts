// The viewing-profile registry, in mrstreamer.db (database.ts): the profiles this installation
// has, and which one is active with its revision. Binding the existing personal state to Default
// moves and copies nothing: viewing, the Watchlist, channel lists and preferences.json stay where
// every earlier release keeps them, and they are Default's because the registry says Default is
// the profile they belong to. Builds from before profiles never look at these tables.
//
// The first start writes the registry in one transaction, so it is either all there or not at
// all. One that can't (the database is locked or can't be written) answers no profile, and the
// next read or start tries again; a database that can't open answers none until a restart. Once
// read, the active profile is kept in memory for the runtime's life. Rows already there are never
// replaced. ProfileSessions resolves named active profiles and supplies the runtime owner. Each
// row may also keep a bundled picture's id and a personal PIN as a salted scrypt hash, which no
// read here returns: `list` says only whether a PIN is set.
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  DEFAULT_PROFILE_ID,
  isProfilePicture,
  type ActiveProfile,
  type LocalProfile,
  type ProfilePicture,
} from "@mrstreamer/contracts/profiles";
import { Failed } from "@mrstreamer/core/failure";
import { defined } from "@mrstreamer/core/defined";
import { lazy } from "@mrstreamer/contracts/lazy";
import { type } from "arktype";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { attempt, Database, transaction, unavailable } from "./database.ts";

const SCHEMA = `
  create table if not exists profiles (
    id text primary key,
    created_at integer not null
  );
  create table if not exists active_profile (
    slot integer primary key check (slot = 1),
    profile_id text not null references profiles (id),
    revision integer not null check (revision >= 1)
  );
`;

const ActiveRow = lazy(() => type({ profile_id: "string", revision: "number.integer >= 1" }));

const PinRow = lazy(() =>
  type({ pin: "null", pin_salt: "null" }).or({ pin: "string > 0", pin_salt: "string > 0" }),
);

export class Profiles extends Context.Service<
  Profiles,
  {
    /**
     * The durably selected profile and revision. Fails while the registry cannot be read
     * or initialized; callers never substitute another owner.
     */
    readonly active: Effect.Effect<ActiveProfile, Failed>;
  }
>()("mrstreamer/Profiles") {}

/** A personal PIN as stored: its scrypt hash and the salt made for it, both hex. */
export interface PersonalPin {
  readonly hash: string;
  readonly salt: string;
}

/** Default keeps its legacy paths; other owners never share personal files or SQL receipts. */
export function profileDirectory(dataDir: string, profileId: string): string {
  if (!profileId) throw new Error("A personal store needs an admitted profile owner.");

  return profileId === DEFAULT_PROFILE_ID
    ? dataDir
    : join(dataDir, "profiles", createHash("sha256").update(profileId).digest("hex"));
}

/** Private persistence port for the profile service; never changes household tables. */
export const profileStorage = Effect.gen(function* () {
  const opened = yield* Database;

  if ("failure" in opened) return yield* unavailable(opened.failure);
  const { db } = opened;

  yield* attempt(() =>
    transaction(db, () => {
      db.exec(SCHEMA);
      const columns = db.prepare("pragma table_info(profiles)").all();

      if (!columns.some((row) => row["name"] === "name"))
        db.exec("alter table profiles add column name text not null default ''");

      if (!columns.some((row) => row["name"] === "deleting"))
        db.exec("alter table profiles add column deleting integer not null default 0");

      // Pictures and personal PINs: additive, so every earlier row reads as no picture and no PIN.
      if (!columns.some((row) => row["name"] === "picture"))
        db.exec("alter table profiles add column picture text");

      if (!columns.some((row) => row["name"] === "pin"))
        db.exec("alter table profiles add column pin text");

      if (!columns.some((row) => row["name"] === "pin_salt"))
        db.exec("alter table profiles add column pin_salt text");

      if (!columns.some((row) => row["name"] === "require_pin"))
        db.exec("alter table profiles add column require_pin integer not null default 0");
      db.prepare("insert or ignore into profiles (id, created_at) values (?, ?)").run(
        DEFAULT_PROFILE_ID,
        Date.now(),
      );
      db.prepare(
        "insert or ignore into active_profile (slot, profile_id, revision) values (1, ?, 1)",
      ).run(DEFAULT_PROFILE_ID);
    }),
  );

  // A PIN or its salt never leaves this module except through `secret`, for the PIN check.
  const rows = (): LocalProfile[] =>
    db
      .prepare(
        "select id, name, deleting, picture, pin is not null as pin, pin_salt is not null as salted, require_pin from profiles order by created_at, rowid",
      )
      .all()
      .map((row) => {
        const required = row["require_pin"];

        // An incomplete PIN must never open the profile or allow a household PIN in its place.
        if (
          row["pin"] !== row["salted"] ||
          (required !== 0 && required !== 1) ||
          (required === 1 && row["pin"] !== 1)
        )
          throw new Failed({
            error: {
              kind: "unexpected",
              detail: "The viewing profile PIN settings could not be read.",
            },
          });

        return {
          id: String(row["id"]),
          name: String(row["name"]) || "Default",
          deleting: row["deleting"] === 1,
          // A picture this build doesn't ship shows the initial.
          ...defined({ picture: isProfilePicture(row["picture"]) ? row["picture"] : undefined }),
          pin: row["pin"] === 1,
          requirePin: required === 1,
        };
      });

  const active = (): ActiveProfile => {
    const row = ActiveRow().assert(
      db.prepare("select profile_id, revision from active_profile where slot = 1").get(),
    );

    const profile = db
      .prepare("select name, deleting from profiles where id = ?")
      .get(row.profile_id);

    if (
      !profile ||
      profile["deleting"] === 1 ||
      (row.profile_id !== DEFAULT_PROFILE_ID && !profile["name"])
    )
      throw new Failed({
        error: {
          kind: "unexpected",
          detail: "The active viewing profile cannot be read by this build.",
        },
      });

    return { id: row.profile_id, revision: row.revision };
  };

  const existing = (id: string) => {
    const found = rows().find((row) => row.id === id);

    if (!found)
      throw new Failed({ error: { kind: "invalid-input", detail: "Unknown viewing profile." } });

    return found;
  };

  return {
    list: attempt(rows),
    active: attempt(active),
    /** A profile's personal PIN hash and salt, for comparison only; null without a PIN. */
    secret: (id: string) =>
      attempt((): PersonalPin | null => {
        existing(id);

        // A PIN without its salt can't be checked, so it fails rather than reading as none.
        const row = PinRow().assert(
          db.prepare("select pin, pin_salt from profiles where id = ?").get(id),
        );

        return row.pin === null ? null : { hash: row.pin, salt: row.pin_salt };
      }),
    /**
     * Adds a profile. `alongside` runs in the same transaction, so a kids profile's policy row
     * commits with it or neither does.
     */
    create: (
      id: string,
      name: string,
      options: { readonly picture?: ProfilePicture; readonly alongside?: () => void } = {},
    ) =>
      attempt(() =>
        transaction(db, () => {
          db.prepare(
            "insert into profiles (id, name, created_at, picture) values (?, ?, ?, ?)",
          ).run(id, name, Date.now(), options.picture ?? null);
          options.alongside?.();

          return existing(id);
        }),
      ),
    /**
     * Saves one profile's picture and personal PIN settings together. Absent fields stay as
     * they are; `pin: null` removes the PIN and with it `requirePin`. Restrictions, ids and
     * names never change here.
     */
    edit: (
      id: string,
      change: {
        readonly picture?: ProfilePicture | null;
        readonly pin?: PersonalPin | null;
        readonly requirePin?: boolean;
      },
    ) =>
      attempt(() =>
        transaction(db, () => {
          if (existing(id).deleting) throw new Error("This viewing profile is being deleted.");

          if (change.picture !== undefined)
            db.prepare("update profiles set picture = ? where id = ?").run(change.picture, id);

          if (change.pin !== undefined)
            db.prepare(
              "update profiles set pin = ?, pin_salt = ?, require_pin = case when ? is null then 0 else require_pin end where id = ?",
            ).run(change.pin?.hash ?? null, change.pin?.salt ?? null, change.pin?.hash ?? null, id);

          if (change.requirePin !== undefined)
            db.prepare("update profiles set require_pin = ? where id = ?").run(
              change.requirePin ? 1 : 0,
              id,
            );

          return existing(id);
        }),
      ),
    select: (id: string) =>
      attempt(() =>
        transaction(db, () => {
          if (existing(id).deleting) throw new Error("This viewing profile is being deleted.");

          if (active().id !== id)
            db.prepare(
              "update active_profile set profile_id = ?, revision = revision + 1 where slot = 1",
            ).run(id);

          return active();
        }),
      ),
    deleting: (id: string) =>
      attempt(() =>
        transaction(db, () => {
          existing(id);

          if (id === DEFAULT_PROFILE_ID || active().id === id)
            throw new Error("Switch away before deleting a non-Default profile.");
          db.prepare("update profiles set deleting = 1 where id = ?").run(id);
        }),
      ),
    removed: (id: string) =>
      attempt(() =>
        transaction(db, () => {
          if (!existing(id).deleting || id === DEFAULT_PROFILE_ID || active().id === id)
            throw new Error("The viewing profile is not ready for deletion.");

          if (
            db
              .prepare(
                "select 1 from sqlite_master where type = 'table' and name = 'profile_copy_progress'",
              )
              .get()
          )
            db.prepare("delete from profile_copy_progress where profile_id = ?").run(id);

          if (
            db
              .prepare(
                "select 1 from sqlite_master where type = 'table' and name = 'profile_subtitle_choices'",
              )
              .get()
          )
            db.prepare("delete from profile_subtitle_choices where profile_id = ?").run(id);
          db.prepare("delete from profiles where id = ?").run(id);
        }),
      ),
  };
});
