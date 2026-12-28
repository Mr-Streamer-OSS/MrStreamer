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
 * Checks the primary file first, then lists Documents when absent so an inaccessible folder or
 * hidden/non-file entry never reads as absent. Never falls back to `${name}.next` while `name`
 * exists; reads `${name}.next` only when `name` is confirmed absent (as when Expo's delete-then-
 * rename `moveSync` was interrupted). A `${name}.next` that fails `JSON.parse` with a `SyntaxError`
 * while `name` is absent is treated as a cut-short first save (`missing`), whereas I/O read errors,
 * wrong shapes and newer versions still fail closed.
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
      const text = pending.textSync();
      let value: Json;

      try {
        value = JSON.parse(text);
      } catch (cause) {
        if (cause instanceof SyntaxError) return { kind: "missing" };
        throw cause;
      }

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

/** Removes a file no longer wanted, or leaves it when the disk refuses. */
function discard(file: File) {
  try {
    if (file.exists) file.delete();
  } catch {
    // Leave whatever the disk kept.
  }
}

/** Replaces the file with `value`, whole. Throws when the folder won't take it. */
export function writeJson(name: string, value: Json): void {
  const file = fileOf(name);
  const existingPending = pendingOf(name);

  // If the primary is absent and a valid `.next` is the sole surviving copy (e.g. an earlier
  // `moveSync` failed after deleting `file`), promote it to `file` before overwriting `.next`.
  // Rethrow non-SyntaxError read failures so an unreadable sole `.next` is never overwritten.
  if (!file.exists && existingPending.exists) {
    const text = existingPending.textSync();
    let validPending = false;

    try {
      JSON.parse(text);
      validPending = true;
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
      // Cut-short first-save `.next`: not a valid surviving copy to promote.
    }

    if (validPending) {
      existingPending.moveSync(file, { overwrite: false });
    }
  }

  const hadPrimary = file.exists;
  const pending = pendingOf(name);

  try {
    if (!pending.exists) pending.create();
    pending.writeSync(JSON.stringify(value));
  } catch (cause) {
    discard(pending);
    throw cause;
  }

  try {
    pending.moveSync(file, { overwrite: true });
  } catch (cause) {
    // If no primary existed before this write, remove `.next` so a failed first save never reads
    // back as committed state. When a primary already existed, keep `.next` in place so staged
    // updates (such as analytics opt-out recovery) and move-after-delete survivors stay intact.
    if (!hadPrimary && !file.exists) discard(pendingOf(name));
    throw cause;
  }
}

/** Thrown for a saved file whose contents aren't what was saved: `text` is all that was read. */
export class DamagedJson extends Error {
  readonly text: string;
  constructor(text: string) {
    super("The saved file is damaged.");
    this.text = text;
  }
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/** For the text of a damaged file alone: it reads a byte that isn't text as "\ufffd". */
const looseUtf8 = new TextDecoder("utf-8");

/** The JSON `bytes` are, or null when they aren't UTF-8 or JSON, or hold nothing. */
function parsed(bytes: Uint8Array): Json {
  try {
    return JSON.parse(strictUtf8.decode(bytes));
  } catch {
    return null;
  }
}

/** Where a damaged `name` waits while an empty one takes its place, and where that one is written. */
const asideOf = (name: string) => new File(Paths.document, `${name}.damaged`);
const resetOf = (name: string) => new File(Paths.document, `${name}.reset`);

/** What `name` is saved as: its value and the file holding it, or that it is damaged. */
type Saved =
  | { readonly kind: "none" }
  | { readonly kind: "whole"; readonly value: Json; readonly file: File }
  | { readonly kind: "damaged"; readonly text: string };

function findSaved(name: string, accepts: (value: Json) => boolean): Saved {
  // A file there but not reachable answers `exists` false: the folder's list still names it.
  const names = new Set(Paths.document.list().map((entry) => entry.name));
  const damaged: string[] = [];
  let newer = false;

  // The file set aside comes last: one left there after its replacement was saved is out of date.
  for (const file of [fileOf(name), pendingOf(name), asideOf(name)]) {
    if (!file.exists && !names.has(file.name)) continue;
    // Not `textSync`, which throws alike for bytes that aren't text and a failed read.
    const bytes = file.bytesSync();
    const value = parsed(bytes);

    // A later build's file isn't given up for an older one beside it.
    if (!newer && accepts(value)) return { kind: "whole", value, file };
    newer ||= isJsonObject(value) && isNewerVersion(value);
    damaged.push(looseUtf8.decode(bytes));
  }

  return damaged.length ? { kind: "damaged", text: damaged.join("\n") } : { kind: "none" };
}

/**
 * The JSON saved as `name`, or null when nothing is: the first `accepts` takes of the file and
 * `${name}.next`, which stands in for one that is gone or damaged, as after a crash halfway through
 * a write, but not for one a later version wrote. Throws `DamagedJson` with the text of both, and of
 * a file `replaceDamaged` set aside, when it takes none, and any other error when one can't be read
 * now, which says nothing about what it holds.
 */
export function readSavedJson(name: string, accepts: (value: Json) => boolean): Json {
  const saved = findSaved(name, accepts);

  if (saved.kind === "damaged") throw new DamagedJson(saved.text);

  return saved.kind === "whole" ? saved.value : null;
}

/**
 * As `writeJson`, for a file `readSavedJson` reads. When that took another file, the only whole
 * copy, it takes the file's place first, so a write that fails leaves it there; what an interrupted
 * `replaceDamaged` left goes. Damaged files are replaced, or kept as they are when that fails.
 */
export function writeSavedJson(name: string, value: Json, accepts: (value: Json) => boolean): void {
  const saved = findSaved(name, accepts);

  if (saved.kind === "damaged") return replaceDamaged(name, value);

  if (saved.kind === "whole" && saved.file.name !== name)
    saved.file.moveSync(fileOf(name), { overwrite: true });
  discard(asideOf(name));
  discard(resetOf(name));
  writeJson(name, value);
}

/**
 * Puts `value` in the place of a damaged `name`. It is written under a name no read looks at, and
 * the damaged file is moved aside rather than deleted, where a read still finds it damaged: failing
 * or stopping at any step, what was saved is still there and never reads as `value`.
 */
function replaceDamaged(name: string, value: Json): void {
  const had = fileOf(name).exists;
  let aside = false;

  try {
    const reset = resetOf(name);

    if (!reset.exists) reset.create();
    reset.writeSync(JSON.stringify(value));

    if (had) {
      fileOf(name).moveSync(asideOf(name), { overwrite: true });
      aside = true;
    }

    reset.moveSync(fileOf(name));
  } catch (cause) {
    try {
      if (aside) asideOf(name).moveSync(fileOf(name), { overwrite: true });
      // A move that failed may have left its copy.
      else if (!had) discard(fileOf(name));
    } catch {
      // It stays aside, where it still reads as damaged.
    }

    discard(resetOf(name));
    throw cause;
  }

  discard(pendingOf(name));
  discard(asideOf(name));
}

/** Removes the file, and any write of it left halfway. */
export function removeJson(name: string): void {
  for (const file of [fileOf(name), pendingOf(name)]) {
    if (file.exists) file.delete();
  }
}
