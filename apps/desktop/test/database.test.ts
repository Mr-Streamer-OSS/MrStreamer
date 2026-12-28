import { statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AppFailure } from "@mrstreamer/contracts/errors";
import { Failed } from "@mrstreamer/core/failure";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { expect, it } from "vitest";
import { attempt, erasing } from "../src/main/platform/database.ts";
import { tempDir } from "./support.ts";

it("keeps structured advice from a synthetic AppFailure thrown through attempt", () => {
  const result = Effect.runSync(
    Effect.result(
      attempt(() => {
        throw new AppFailure({ kind: "invalid-input", detail: "Choose an existing profile." });
      }),
    ),
  );

  expect(Result.isFailure(result)).toBe(true);

  if (!Result.isFailure(result)) throw new Error("Expected attempt to fail.");

  expect(result.failure.error).toStrictEqual({
    kind: "invalid-input",
    detail: "Choose an existing profile.",
  });
});

it("uses only the message of a synthetic Error as unexpected detail", () => {
  const result = Effect.runSync(
    Effect.result(
      attempt(() => {
        throw new Error("This viewing profile is being deleted.");
      }),
    ),
  );

  expect(Result.isFailure(result)).toBe(true);

  if (!Result.isFailure(result)) throw new Error("Expected attempt to fail.");

  expect(result.failure.error).toStrictEqual({
    kind: "unexpected",
    detail: "This viewing profile is being deleted.",
  });
});

it.each([
  { cause: "Read refused", detail: "Read refused" },
  { cause: 42, detail: "42" },
  { cause: null, detail: "null" },
  { cause: undefined, detail: "undefined" },
])("keeps the string fallback for synthetic primitive $cause", ({ cause, detail }) => {
  const result = Effect.runSync(
    Effect.result(
      attempt(() => {
        throw cause;
      }),
    ),
  );

  expect(Result.isFailure(result)).toBe(true);

  if (!Result.isFailure(result)) throw new Error("Expected attempt to fail.");

  expect(result.failure.error).toStrictEqual({ kind: "unexpected", detail });
});

it("preserves the identity and advice of a synthetic Failed", () => {
  const failure = new Failed({
    error: { kind: "invalid-input", detail: "Unknown viewing profile." },
  });

  const result = Effect.runSync(
    Effect.result(
      attempt(() => {
        throw failure;
      }),
    ),
  );

  expect(Result.isFailure(result)).toBe(true);

  if (!Result.isFailure(result)) throw new Error("Expected attempt to fail.");

  expect(result.failure).toBe(failure);
  expect(result.failure.error).toBe(failure.error);
  expect(result.failure.error).toStrictEqual({
    kind: "invalid-input",
    detail: "Unknown viewing profile.",
  });
});

/** A database with one row in its write-ahead log, and what an erase leaves of both. */
async function withRow() {
  const path = join(await tempDir(), "erasing.db");
  const db = new DatabaseSync(path);
  db.exec("pragma journal_mode = wal; create table kept (name text)");
  db.exec("insert into kept values ('private')");

  return {
    db,
    secure: () => db.prepare("pragma secure_delete").get()?.["secure_delete"],
    rows: () => db.prepare("select name from kept").all(),
    log: () => statSync(`${path}-wal`).size,
  };
}

it("erases with secure delete on, then turns it off and empties the write-ahead log", async () => {
  const { db, secure, rows, log } = await withRow();

  try {
    let during: unknown;
    expect(log()).toBeGreaterThan(0);

    erasing(db, () => {
      during = secure();
      db.exec("delete from kept");
    });

    expect({ during, after: secure(), rows: rows(), log: log() }).toEqual({
      during: 1,
      after: 0,
      rows: [],
      log: 0,
    });
  } finally {
    db.close();
  }
});

it("turns secure delete off, keeps every row and leaves the log when an erase throws", async () => {
  const { db, secure, rows, log } = await withRow();

  try {
    const cause = new Error("disk full");

    expect(() =>
      erasing(db, () => {
        db.exec("delete from kept");
        throw cause;
      }),
    ).toThrow(cause);

    expect({ after: secure(), rows: rows() }).toEqual({ after: 0, rows: [{ name: "private" }] });
    expect(log()).toBeGreaterThan(0);
  } finally {
    db.close();
  }
});
