// mrstreamer.db, the one SQLite database: opened once and shared by what keeps its tables there,
// viewing, the watchlist, the viewing-profile registry, verified file tracks and downloaded
// subtitle cues. Each makes and reads only its own tables, and every change is one transaction.
// If the file can't open, they report failures and the rest of the app carries on.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Failed, failedWith } from "@mrstreamer/core/failure";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export type DatabaseOpen = { readonly db: DatabaseSync } | { readonly failure: string };

/** The open database, or why it can't open. */
export class Database extends Context.Service<
  Database,
  DatabaseOpen & { readonly reopen?: () => DatabaseOpen }
>()("mrstreamer/Database") {}

/** mrstreamer.db in `dataDir`, open until the runtime closes. */
export function databaseLayer(dataDir: string): Layer.Layer<Database> {
  return Layer.effect(
    Database,
    Effect.acquireRelease(
      Effect.sync(() => {
        const path = join(dataDir, "mrstreamer.db");

        const tryOpen = (): DatabaseOpen => {
          try {
            return { db: open(path) };
          } catch (cause) {
            return { failure: String(cause) };
          }
        };

        let current = tryOpen();

        const reopen = (): DatabaseOpen => {
          if ("db" in current) return current;
          current = tryOpen();

          return current;
        };

        const service: Database["Service"] =
          "db" in current ? { db: current.db } : { failure: current.failure, reopen };

        return {
          get current() {
            return current;
          },
          service,
        };
      }),
      (state) =>
        Effect.sync(() => {
          if ("db" in state.current) state.current.db.close();
        }),
    ).pipe(
      Effect.tap((state) =>
        "failure" in state.current
          ? Effect.logWarning("[storage] the database can't open", state.current.failure)
          : Effect.void,
      ),
      Effect.map((state) => state.service),
    ),
  );
}

function open(path: string): DatabaseSync {
  mkdirSync(join(path, ".."), { recursive: true });
  // A second copy of the app may hold the write lock for a moment.
  const db = new DatabaseSync(path, { timeout: 1000 });

  try {
    db.exec("pragma journal_mode = wal; pragma synchronous = normal;");

    return db;
  } catch (cause) {
    db.close();
    throw cause;
  }
}

/** Whether the database has the table `name`. */
export function hasTable(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(name);
}

/** Runs `run` as one transaction: all of what it writes is kept, or none of it when it throws. */
export function transaction<A>(db: DatabaseSync, run: () => A): A {
  db.exec("begin immediate");

  try {
    const result = run();
    db.exec("commit");

    return result;
  } catch (cause) {
    db.exec("rollback");
    throw cause;
  }
}

/**
 * `transaction` for a `run` that deletes for good: SQLite zeroes what it deletes, and once it is
 * kept, the checkpoint moves it out of the write-ahead log.
 */
export function erasing(db: DatabaseSync, run: () => void): void {
  db.exec("pragma secure_delete = on");

  try {
    transaction(db, run);
  } finally {
    db.exec("pragma secure_delete = off");
  }

  db.exec("pragma wal_checkpoint(truncate)");
}

/** A read or change of the database as an Effect, which fails with what the UI can show. */
export function attempt<A>(run: () => A): Effect.Effect<A, Failed> {
  return Effect.try({
    try: run,
    catch: failedWith,
  });
}

/** What every call of a store answers when its tables can't be had. */
export function unavailable(detail: string): Effect.Effect<never, Failed> {
  return Effect.fail(new Failed({ error: { kind: "unexpected", detail } }));
}
