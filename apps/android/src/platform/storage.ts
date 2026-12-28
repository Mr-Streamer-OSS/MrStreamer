import type { Json } from "@mrstreamer/contracts/json";
import { lazy } from "@mrstreamer/contracts/lazy";
import type { Decode, FileRead } from "@mrstreamer/contracts/persisted-file";
import { type } from "arktype";
import { Directory, File, Paths } from "expo-file-system";

// Whole JSON files in the app's private files folder, which Android deletes with the app and,
// with backups off (app.json), never restores elsewhere. A write goes to a file beside it first,
// then takes its place, so a write cut short by the app being killed leaves the last whole file.
// Legacy `readJson` falls back to the temporary file and treats unreadable JSON as null; stores
// that guard user data use `readJsonResult`, which only accepts the committed file and never
// mistakes an unreadable, newer or uncommitted temporary file for an absent one. `readSavedJson`
// recovers a whole temporary file and tells a damaged file from one that can't be read now. Secrets
// never go here: see credentials.ts.

const fileOf = (name: string) => new File(Paths.document, name);
const pendingOf = (name: string) => new File(Paths.document, `${name}.next`);

const NewerVersion = lazy(() => type({ version: "number.integer > 1" }));

/** The file's contents, or null when there is none or it doesn't read as JSON. */
export function readJson(name: string): Json {
  for (const file of [fileOf(name), pendingOf(name)]) {
    if (!file.exists) continue;

    try {
      return JSON.parse(file.textSync());
    } catch {
      // Unreadable or not JSON: try the other, then start again.
    }
  }

  return null;
}

/**
 * Reads only the committed file with explicit missing, unreadable and newer outcomes. Never falls
 * back to an uncommitted `.next` temporary file, and treats an orphaned `.next` without its
 * committed sibling as unreadable rather than missing.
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

    if (pendingOf(name).exists)
      return { kind: "unreadable", error: unreadable(new Error("Uncommitted temporary file")) };

    const entries = new Directory(Paths.document).list();

    if (entries.some((entry) => entry.name === name || entry.name === `${name}.next`))
      return { kind: "unreadable", error: unreadable(new Error("Unexpected registry entry")) };

    return { kind: "missing" };
  } catch (cause) {
    return { kind: "unreadable", error: unreadable(cause) };
  }
}

function discard(file: File) {
  try {
    if (file.exists) file.delete();
  } catch {
    // Cleanup is best-effort; the original write error must still be thrown.
  }
}

/** Replaces the file with `value`, whole. Throws when the folder won't take it. */
export function writeJson(name: string, value: Json): void {
  const target = fileOf(name);
  const hadTarget = target.exists;
  const pending = pendingOf(name);
  const onlyCopy = !hadTarget && pending.exists;
  const serialized = JSON.stringify(value);

  try {
    if (!pending.exists) pending.create();
    pending.writeSync(serialized);
  } catch (cause) {
    if (!onlyCopy) discard(pending);
    throw cause;
  }

  try {
    pending.moveSync(target, { overwrite: true });
  } catch (cause) {
    if (!onlyCopy && (!hadTarget || target.exists)) discard(pending);
    throw cause;
  }
}

/** Preferences distinguish a missing file from a failed read and never reset one on failure. */
export function readJsonStrict(name: string): Json {
  const file = fileOf(name);

  if (file.exists) return JSON.parse(file.textSync());
  const pending = pendingOf(name);

  return pending.exists ? JSON.parse(pending.textSync()) : null;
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
  const names = new Set(new Directory(Paths.document).list().map((entry) => entry.name));
  const damaged: string[] = [];
  let newer = false;

  // The file set aside comes last: one left there after its replacement was saved is out of date.
  for (const file of [fileOf(name), pendingOf(name), asideOf(name)]) {
    if (!file.exists && !names.has(file.name)) continue;
    // Not `textSync`, which reads bytes that aren't text as if they were.
    const bytes = file.bytesSync();
    const value = parsed(bytes);

    // A later build's file isn't given up for an older one beside it.
    if (!newer && accepts(value)) return { kind: "whole", value, file };
    newer ||= NewerVersion().allows(value);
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
