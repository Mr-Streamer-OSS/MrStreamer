import { AppFailure } from "@mrstreamer/contracts/errors";
import type { Json } from "@mrstreamer/contracts/json";
import { lazy, type Infer } from "@mrstreamer/contracts/lazy";
import type { Title } from "@mrstreamer/contracts/ondemand";
import type { FileRead } from "@mrstreamer/contracts/persisted-file";
import { ownedId, sameOwned, type OwnedId } from "@mrstreamer/contracts/subscription";
import { type } from "arktype";
import {
  isJsonObject,
  isNewerVersion,
  readJsonResult,
  writeJson,
  type StorageFailure,
  type StorageStatus,
} from "./files.ts";
import { store, useStore } from "./store.ts";

// What the app keeps between launches, apart from secrets and the saved subscriptions
// (subscriptions.ts): one JSON file in the app's Documents folder, which iOS deletes with the app.
// Its absence, with no subscriptions.json either, therefore also says this is the first launch
// since installing, when the Keychain may still hold an earlier install's secrets (see secrets.ts).
// An unreadable, malformed or newer state.json is kept untouched on disk, refuses writes, surfaces
// a retryable status, and reloads cleanly once readable again.

const State = lazy(() =>
  type({
    /**
     * The subscription private beta 2 knew, the first added: kept for an older build to show,
     * cleared when it is removed. subscriptions.json lists every one.
     */
    subscription: type({ id: "string", server: "string", username: "string" }).or("null"),
    /** Beta 2's recent channels, by its subscription's channel ids: read once into the next. */
    recent: "string[]",
    /** Channels watched lately, by `ownedKey`, the latest first. */
    "recentChannels?": "string[]",
    /**
     * The region or category group last chosen in Live, which Home's On now shows until channels
     * are watched. Live itself opens on every country.
     */
    region: "string | null",
  }),
);

const TitleVersions = lazy(() => type({ "[string]": { "[string]": "string" } }));

type TitleVersions = Infer<typeof TitleVersions>;

export type SavedState = Infer<typeof State> & {
  /**
   * The version picked for a title in its details, as the desktop keeps them: by subscription,
   * then `kind:tmdbId`, the id of that subscription's version. Read through `TitleVersions`,
   * so a shape this build doesn't know counts as no pick and never loses the rest of the file.
   */
  titleVersions?: Json;
};

export type SavedSubscription = NonNullable<SavedState["subscription"]>;

const EMPTY: SavedState = { subscription: null, recent: [], region: null };
const RECENT = 12;

const FILE = "state.json";

type Loaded =
  | { readonly kind: "ready"; readonly state: SavedState }
  | { readonly kind: "failed"; readonly reason: StorageFailure };

/** The file's state, read once on first look, then kept as written or retried after a failure. */
const cached = store<Loaded | null>(null);

/** Set when launch's beta 2 migration couldn't run yet due to a read or write failure. */
let pendingRecentMigration = false;

const READY: StorageStatus = { kind: "ready" };

function migratedRecent(state: SavedState): SavedState {
  if (state.recentChannels) return state;

  return {
    ...state,
    recentChannels: state.subscription
      ? state.recent.map((id) => `${state.subscription!.id}:${id}`)
      : [],
  };
}

function decodeState(
  raw: Json,
): Exclude<FileRead<SavedState, StorageFailure>, { readonly kind: "missing" }> {
  if (!isJsonObject(raw)) return { kind: "unreadable", error: "unreadable" };

  if (isNewerVersion(raw)) return { kind: "newer", error: "newer" };
  const parsed = State()(raw);

  if (parsed instanceof type.errors) return { kind: "unreadable", error: "unreadable" };

  return { kind: "read", value: { ...raw, ...parsed } };
}

function loadFromDisk(): Loaded {
  const result = readJsonResult(FILE, decodeState, () => "unreadable" as const);

  const next: Loaded =
    result.kind === "read"
      ? { kind: "ready", state: result.value }
      : result.kind === "missing"
        ? { kind: "ready", state: EMPTY }
        : { kind: "failed", reason: result.kind };

  cached.set(next);

  return next;
}

function ensureLoaded(): Loaded {
  return cached.get() ?? loadFromDisk();
}

const stateUnavailable = (reason: StorageFailure) =>
  new AppFailure({
    kind: "unexpected",
    detail:
      reason === "newer"
        ? "Your app state was saved by a newer version of Mr. Streamer. Nothing was changed."
        : "Your saved state couldn't be read. Nothing was changed.",
  });

/** The saved state; an unreadable or newer file stays untouched and reads as empty until retried. */
export function readState(): SavedState {
  const known = ensureLoaded();

  return known.kind === "ready" ? known.state : EMPTY;
}

/** Whether state.json read cleanly or failed and is holding writes back. */
export function stateStatus(): StorageStatus {
  const known = ensureLoaded();

  return known.kind === "ready" ? READY : { kind: "failed", reason: known.reason };
}

/** Retries reading state.json after a read failure; loads the saved state once readable. */
export function retryState(): boolean {
  const known = cached.get();

  if (known?.kind === "ready") return true;
  const next = loadFromDisk();

  if (next.kind !== "ready") return false;

  if (!next.state.recentChannels) {
    try {
      migrateRecentChannels();
    } catch {
      pendingRecentMigration = true;
    }
  }

  return true;
}

/** The saved state, once launch read it (see account.ts `restore`). */
export function useSavedState(): SavedState {
  const known = useStore(cached);

  return known?.kind === "ready" ? known.state : EMPTY;
}

/** Whether state.json failed to read, re-rendering when retried or recovered. */
export function useStateStatus(): StorageStatus {
  const known = useStore(cached);

  return known?.kind === "failed" ? { kind: "failed", reason: known.reason } : READY;
}

export function writeState(change: (state: SavedState) => SavedState): SavedState {
  let known = ensureLoaded();
  const recovered = known.kind !== "ready";

  if (recovered) known = loadFromDisk();

  if (known.kind !== "ready") throw stateUnavailable(known.reason);
  const base = recovered || pendingRecentMigration ? migratedRecent(known.state) : known.state;
  const next = change(base);
  writeJson(FILE, next);

  if (next.recentChannels !== undefined) pendingRecentMigration = false;
  cached.set({ kind: "ready", state: next });

  return next;
}

/** Puts the channel `key` (`ownedKey`) first among the recently watched. */
export function rememberChannel(key: string): void {
  try {
    writeState((state) => ({
      ...state,
      recentChannels: [key, ...(state.recentChannels ?? []).filter((each) => each !== key)].slice(
        0,
        RECENT,
      ),
    }));
  } catch {
    // Keep playback working while state.json is unreadable or disk refuses writes.
  }
}

/**
 * Beta 2's recent channels as the channels of its subscription, once: a launch after that finds
 * `recentChannels` and changes nothing. `recent` stays as it was, for an older build. Never
 * writes over an unreadable or newer state.json.
 */
export function migrateRecentChannels(): void {
  const known = ensureLoaded();

  if (known.kind !== "ready") {
    pendingRecentMigration = true;

    return;
  }

  if (known.state.recentChannels) {
    pendingRecentMigration = false;

    return;
  }

  writeState(migratedRecent);
}

/** The picks as saved, or none when they don't check out. */
function versionsOf(state: SavedState): TitleVersions {
  const parsed = TitleVersions()(state.titleVersions ?? {});

  return parsed instanceof type.errors ? {} : parsed;
}

/** What a title's pick is kept by: only titles with a TMDB id gather several versions. */
const pickKey = (title: Title) => (title.tmdbId ? `${title.kind}:${title.tmdbId}` : null);

/**
 * The version picked for `title` in its details, while a subscription that lists it still lists
 * that version; null otherwise, the pick staying saved for when it is listed again.
 */
export function pickedVersion(title: Title, state: SavedState): OwnedId | null {
  const key = pickKey(title);

  if (!key) return null;
  const picks = versionsOf(state);

  const found = title.versions.find(
    ({ subscriptionId, id }) => picks[subscriptionId]?.[key] === id,
  );

  return found ? ownedId(found) : null;
}

/**
 * Remembers `version` as `title`'s pick, or none for Automatic: kept under the version's own
 * subscription and out of every other, so a title has one pick at most. A title without a TMDB
 * id keeps none. A write that fails leaves the pick as it was; the choice still shows.
 */
export function pickVersion(title: Title, version: OwnedId | null): void {
  const key = pickKey(title);

  if (!key || (version && !title.versions.some((each) => sameOwned(each, version)))) return;

  try {
    writeState((state) => {
      const titleVersions: Record<string, Record<string, string>> = {};

      for (const [subscriptionId, picks] of Object.entries(versionsOf(state))) {
        const { [key]: _old, ...others } = picks;

        if (Object.keys(others).length > 0) titleVersions[subscriptionId] = others;
      }

      if (version) {
        titleVersions[version.subscriptionId] = {
          ...titleVersions[version.subscriptionId],
          [key]: version.id,
        };
      }

      return { ...state, titleVersions };
    });
  } catch {
    // Chosen for this screen only.
  }
}

/**
 * `state` without the picks of subscription `id`: its history erased with it. Picks in a shape
 * this build doesn't know stay as they are.
 */
export function withoutVersions(state: SavedState, id: string): SavedState {
  const picks = TitleVersions()(state.titleVersions ?? {});

  if (picks instanceof type.errors || !(id in picks)) return state;
  const { [id]: _gone, ...others } = picks;

  return { ...state, titleVersions: others };
}
