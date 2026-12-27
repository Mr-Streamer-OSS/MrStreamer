import { isCallable } from "../../../packages/contracts/src/callable.ts";
import type { Json, JsonObject } from "@mrstreamer/contracts/json";
import { lazy } from "@mrstreamer/contracts/lazy";
import type { Decode, FileRead } from "@mrstreamer/contracts/persisted-file";
import { type } from "arktype";
import { File, Paths } from "expo-file-system";

// Whole JSON files in the app's Documents folder, which iOS deletes with the app. A write goes to
// a file beside it first, then takes its place, so a write cut short by the app being killed
// leaves the last whole file; one cut short before the move finishes leaves the new file there
// under the temporary name, which a read takes instead when the primary is absent.

const fileOf = (name: string) => new File(Paths.document, name);
const pendingOf = (name: string) => new File(Paths.document, `${name}.next`);

const NewerVersion = lazy(() => type("number.integer > 1"));

/** Why a strict store read refused to initialize from empty state. */
export type StorageFailure = "unreadable" | "newer";

/** Whether a persisted store read cleanly, or failed and is keeping disk data untouched. */
export type StorageStatus =
  { readonly kind: "ready" } | { readonly kind: "failed"; readonly reason: StorageFailure };

/** Whether `value` is a plain JSON object (not null, not an array, not callable). */
export const isJsonObject = (value: Json): value is JsonObject =>
  type.keywords.object.root.allows(value) && !isCallable(value) && !Array.isArray(value);

/** Whether a parsed object carries an integer `version` newer than 1. */
export const isNewerVersion = (value: JsonObject): boolean =>
  NewerVersion().allows(value["version"]);

/**
 * Reads `name` from Documents with explicit `read`, `missing`, `unreadable` and `newer` outcomes.
 * Lists Documents so an inaccessible folder or non-file/hidden entry never reads as absent.
 * Never falls back to `${name}.next` while `name` exists; reads `${name}.next` only when `name`
 * is confirmed absent (as when Expo's delete-then-rename `moveSync` was interrupted).
 */
export function readJsonResult<A, E>(
  name: string,
  decode: Decode<A, E>,
  unreadable: (cause: unknown) => E,
): FileRead<A, E> {
  try {
    const file = fileOf(name);

    if (file.exists) {
      const value: Json = JSON.parse(file.textSync());

      return decode(value);
    }

    const names = new Set(Paths.document.list().map((entry) => entry.name));

    if (names.has(name)) {
      const value: Json = JSON.parse(file.textSync());

      return decode(value);
    }

    const pending = pendingOf(name);

    if (names.has(`${name}.next`) || pending.exists) {
      const value: Json = JSON.parse(pending.textSync());

      return decode(value);
    }

    return { kind: "missing" };
  } catch (cause) {
    return { kind: "unreadable", error: unreadable(cause) };
  }
}

/** The file's contents, or null when there is none or it doesn't read as JSON. */
export function readJson(name: string): Json {
  return read(name, false);
}

/**
 * As `readJson`, but throws when a file there can't be read now, rather than answering none: for
 * a caller that mustn't write over what it couldn't read. Text that isn't JSON still reads as none.
 */
export function readJsonStrictly(name: string): Json {
  return read(name, true);
}

function read(name: string, strict: boolean): Json {
  for (const file of [fileOf(name), pendingOf(name)]) {
    if (!file.exists) continue;
    let text: string;

    try {
      text = file.textSync();
    } catch (cause) {
      if (strict) throw cause;
      continue;
    }

    try {
      return JSON.parse(text);
    } catch {
      // Not JSON: try the other, then start again.
    }
  }

  return null;
}

/** Replaces the file with `value`, whole. Throws when the folder won't take it. */
export function writeJson(name: string, value: Json): void {
  const pending = pendingOf(name);

  if (!pending.exists) pending.create();
  pending.writeSync(JSON.stringify(value));
  pending.moveSync(fileOf(name), { overwrite: true });
}

/** Removes the file, and any write of it left halfway. */
export function removeJson(name: string): void {
  for (const file of [fileOf(name), pendingOf(name)]) {
    if (file.exists) file.delete();
  }
}
