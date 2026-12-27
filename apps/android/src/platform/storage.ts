import type { Json } from "@mrstreamer/contracts/json";
import type { Decode, FileRead } from "@mrstreamer/contracts/persisted-file";
import { Directory, File, Paths } from "expo-file-system";

// Whole JSON files in the app's private files folder, which Android deletes with the app and,
// with backups off (app.json), never restores elsewhere. A write goes to a file beside it first,
// then takes its place, so a write cut short by the app being killed leaves the last whole file.
// Legacy `readJson` falls back to the temporary file and treats unreadable JSON as null; stores
// that guard user data use `readJsonResult`, which only accepts the committed file and never
// mistakes an unreadable, newer or uncommitted temporary file for an absent one. Secrets never go
// here: see credentials.ts.

const fileOf = (name: string) => new File(Paths.document, name);
const pendingOf = (name: string) => new File(Paths.document, `${name}.next`);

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

function removePending(pending: File) {
  try {
    if (pending.exists) pending.delete();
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
    if (!onlyCopy) removePending(pending);
    throw cause;
  }

  try {
    pending.moveSync(target, { overwrite: true });
  } catch (cause) {
    if (!onlyCopy && (!hadTarget || target.exists)) removePending(pending);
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
