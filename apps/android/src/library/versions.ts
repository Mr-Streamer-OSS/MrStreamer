import { type } from "arktype";
import type { Json, JsonObject } from "@mrstreamer/contracts/json";
import type { Title, TitleVersion } from "@mrstreamer/contracts/ondemand";
import type { Decode, FileRead, FileWrite } from "@mrstreamer/contracts/persisted-file";
import { ownedKey } from "@mrstreamer/contracts/subscription";
import { store, type Store } from "../platform/store.ts";

const FILE = "library-versions.json";

type VersionMemoryError = "unreadable" | "save-failed";

type VersionMemoryState =
  | {
      readonly kind: "ready";
      readonly picks: Readonly<JsonObject>;
      readonly revisions: Readonly<Record<string, number>>;
    }
  | {
      readonly kind: "failed";
      readonly picks: Readonly<JsonObject>;
      readonly revisions: Readonly<Record<string, number>>;
    };

interface VersionMemoryStorage {
  readonly readJson: <A, E>(
    name: string,
    decode: Decode<A, E>,
    unreadable: (cause: unknown) => E,
  ) => FileRead<A, E>;
  readonly writeJson: (name: string, value: Json) => void;
}

const isPlainObject = (value: Json | undefined): value is JsonObject =>
  type.keywords.object.root.allows(value) && !Array.isArray(value);

/** Validates `library-versions.json`: must be a JSON object, preserving unknown entries. */
const decodeVersionPicks: Decode<JsonObject, "unreadable"> = (raw) => {
  if (!isPlainObject(raw)) return { kind: "unreadable", error: "unreadable" };

  return { kind: "read", value: Object.fromEntries(Object.entries(raw)) };
};

function samePicks(a: Readonly<JsonObject>, b: Readonly<JsonObject>): boolean {
  const keys = Object.keys(a);

  if (keys.length !== Object.keys(b).length) return false;

  return keys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(b, key) &&
      (Object.is(a[key], b[key]) || JSON.stringify(a[key]) === JSON.stringify(b[key])),
  );
}

/** A manual menu choice (including Automatic) wins, then an explicitly opened version, then saved. */
export function chosenVersion(
  title: Title,
  choices: {
    readonly manual?: string | null | undefined;
    readonly requested?: string | undefined;
    readonly remembered?: string | undefined;
  },
): TitleVersion {
  const listed = (key: string | undefined | null) =>
    title.versions.find((v) => ownedKey(v) === key);

  return (
    (choices.manual === null
      ? undefined
      : (listed(choices.manual) ?? listed(choices.requested) ?? listed(choices.remembered))) ??
    title.versions.find((v) => v.id === title.id && v.subscriptionId === title.subscriptionId) ??
    title.versions[0]!
  );
}

/**
 * Picks a readable version to pass as `requested` when the default or remembered version's
 * provider cannot open; returns undefined when the remembered or default choice is already readable.
 */
export function readableFallbackVersion(
  title: Title,
  readable: (sourceId: string) => boolean,
  rememberedKey?: string | undefined,
): TitleVersion | undefined {
  const remembered = rememberedKey
    ? title.versions.find((v) => ownedKey(v) === rememberedKey)
    : undefined;

  if (remembered && readable(remembered.subscriptionId)) return undefined;

  if (!remembered && readable(title.subscriptionId)) return undefined;

  return title.versions.find((v) => readable(v.subscriptionId));
}

export function versionMemory(storage: VersionMemoryStorage): {
  readonly state: Store<VersionMemoryState>;
  readonly read: () => FileRead<JsonObject, "unreadable">;
  readonly get: (key: string) => string | undefined;
  readonly set: (key: string, version: string | null) => FileWrite<VersionMemoryError>;
} {
  function readFile(): FileRead<JsonObject, "unreadable"> {
    try {
      return storage.readJson(FILE, decodeVersionPicks, () => "unreadable");
    } catch {
      return { kind: "unreadable", error: "unreadable" };
    }
  }

  const initial = readFile();

  const state = store<VersionMemoryState>(
    initial.kind === "read"
      ? { kind: "ready", picks: initial.value, revisions: {} }
      : initial.kind === "missing"
        ? { kind: "ready", picks: {}, revisions: {} }
        : { kind: "failed", picks: {}, revisions: {} },
  );

  function publishReady(next: Readonly<JsonObject>, writtenKey?: string) {
    const current = state.get();

    if (writtenKey !== undefined) {
      const revisions = {
        ...current.revisions,
        [writtenKey]: (current.revisions[writtenKey] ?? 0) + 1,
      };

      state.set({ kind: "ready", picks: next, revisions });

      return;
    }

    if (current.kind !== "ready" || !samePicks(current.picks, next))
      state.set({ kind: "ready", picks: next, revisions: current.revisions });
  }

  function publishFailed() {
    const current = state.get();

    if (current.kind !== "failed")
      state.set({ kind: "failed", picks: current.picks, revisions: current.revisions });
  }

  function read(): FileRead<JsonObject, "unreadable"> {
    const result = readFile();

    if (result.kind === "read" || result.kind === "missing")
      publishReady(result.kind === "read" ? result.value : {});
    else publishFailed();

    return result;
  }

  return {
    state,
    read,
    get(key: string) {
      const value = state.get().picks[key];

      return type.keywords.string.root.allows(value) ? value : undefined;
    },
    set(key: string, version: string | null): FileWrite<VersionMemoryError> {
      // Reread before saving: only missing or a valid object may be written; an unreadable
      // or corrupt file is never overwritten and remains retryable.
      const saved = readFile();

      if (saved.kind === "unreadable" || saved.kind === "newer") {
        publishFailed();

        return { kind: "refused", error: "unreadable" };
      }

      const diskPicks: JsonObject = saved.kind === "missing" ? {} : saved.value;
      const next: Record<string, Json | undefined> = { ...diskPicks };

      if (version === null) delete next[key];
      else next[key] = version;

      try {
        storage.writeJson(FILE, next);
      } catch {
        publishReady(diskPicks);

        return { kind: "refused", error: "save-failed" };
      }

      publishReady(next, key);

      return { kind: "written" };
    },
  };
}
