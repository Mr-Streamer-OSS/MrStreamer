// Last-read track languages, per exact provider file. Listing hints never enter this store.
// Addresses, headers and secrets stay with playback; random session ids guard invalidation.
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { TitleRef } from "@mrstreamer/contracts/ondemand";
import { Failed } from "@mrstreamer/core/failure";
import { t } from "@mrstreamer/core/i18n";
import { type } from "arktype";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Database } from "./database.ts";
import { lazy, type Infer } from "@mrstreamer/contracts/lazy";

export const VERIFIED_FILES_TABLE = "verified_files";

/** Also made by the viewing store so account erasure works when that store runs alone. */
export function prepareVerifiedFiles(db: DatabaseSync): void {
  db.exec(`create table if not exists verified_files (
    account text not null,
    kind text not null,
    id text not null,
    source_stamp text not null,
    facts text not null,
    primary key (account, kind, id)
  )`);
}

const Facts = lazy(() =>
  type({
    kind: "'movie' | 'episode'",
    id: "string",
    "seriesId?": "string",
    fileKey: "string",
    listingKey: "string",
    audio: "(string | null)[]",
    subtitles: "(string | null)[]",
  }),
);

/** Tracks from one successful playback probe, never combined with another version's tracks. */
export type VerifiedFile = Infer<typeof Facts>;

export class VerifiedFiles extends Context.Service<
  VerifiedFiles,
  {
    readonly read: (
      account: string,
      sourceStamp: string,
    ) => Effect.Effect<readonly VerifiedFile[], Failed>;
    readonly remember: (
      account: string,
      sourceStamp: string,
      facts: VerifiedFile,
    ) => Effect.Effect<void, Failed>;
    /** An old session cannot invalidate a newer file's facts. */
    readonly forget: (
      account: string,
      title: TitleRef,
      fileKey: string,
    ) => Effect.Effect<void, Failed>;
  }
>()("mrstreamer/VerifiedFiles") {}

interface PreparedStatements {
  readonly read: StatementSync;
  readonly write: StatementSync;
  readonly remove: StatementSync;
}

const unreadable = () =>
  new Failed({ error: { kind: "unexpected", detail: t("Verified tracks couldn't be read.") } });

export const verifiedFilesLayer = Layer.effect(
  VerifiedFiles,
  Effect.gen(function* () {
    const opened = yield* Database;
    let activeDb: DatabaseSync | null = null;
    let initializedDb: DatabaseSync | null = null;
    let statements: PreparedStatements | null = null;

    const currentDb = (): DatabaseSync | null => {
      if ("db" in opened) return opened.db;
      const reopened = opened.reopen?.();

      return reopened && "db" in reopened ? reopened.db : null;
    };

    const prepare = (createTable: boolean): PreparedStatements => {
      const db = currentDb();

      if (!db) throw unreadable();

      if (statements && activeDb === db) return statements;

      // Create the table when writing or recovering from a cold startup failure; once a healthy
      // database was initialized, reads do not silently recreate a table dropped at runtime.
      if (createTable || initializedDb !== db) {
        prepareVerifiedFiles(db);
      }

      const read = db.prepare(
        "select facts from verified_files where account = ? and source_stamp = ?",
      );

      const write = db.prepare(`insert into verified_files (account, kind, id, source_stamp, facts)
        values (?, ?, ?, ?, ?) on conflict (account, kind, id) do update set
        source_stamp = excluded.source_stamp, facts = excluded.facts`);

      const remove = db.prepare(
        "delete from verified_files where account = ? and kind = ? and id = ? and json_extract(facts, '$.fileKey') = ?",
      );

      activeDb = db;
      initializedDb = db;
      statements = { read, write, remove };

      return statements;
    };

    // Prepare eagerly on healthy startup so the table exists for account erasure, while keeping
    // startup failures retryable in the same run.
    try {
      prepare(true);
    } catch {
      statements = null;
      activeDb = null;
    }

    const run = <A>(createTable: boolean, work: (prepared: PreparedStatements) => A) =>
      Effect.try({
        try: () => work(prepare(createTable)),
        catch: () => {
          statements = null;
          activeDb = null;

          return unreadable();
        },
      });

    return {
      read: (account: string, sourceStamp: string) =>
        run(false, ({ read }) =>
          read.all(account, sourceStamp).flatMap((row) => {
            try {
              const facts = Facts()(JSON.parse(String(row.facts)));

              return facts instanceof type.errors ? [] : [facts];
            } catch {
              return [];
            }
          }),
        ),
      remember: (account: string, sourceStamp: string, facts: VerifiedFile) =>
        run(true, ({ write }) => {
          write.run(
            account,
            facts.kind,
            facts.id,
            sourceStamp,
            JSON.stringify(Facts().assert(facts)),
          );
        }),
      forget: (account: string, title: TitleRef, fileKey: string) =>
        run(false, ({ remove }) => {
          remove.run(account, title.kind, title.id, fileKey);
        }),
    };
  }),
);
