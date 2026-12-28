import type { ProviderCategory, ProviderChannel, ProviderTitle } from "@mrstreamer/core/provider";
import { AppFailure, type AppError } from "@mrstreamer/contracts/errors";
import type { LoginInput } from "@mrstreamer/contracts/ipc";
import type {
  PlaylistGroup,
  PlaylistImportStatus,
  PlaylistMode,
  PlaylistOmission,
} from "@mrstreamer/contracts/playlist";
import { ownedKey, type AccountStatus } from "@mrstreamer/contracts/subscription";
import type { Quality } from "@mrstreamer/contracts/library";
import type { Programme } from "@mrstreamer/contracts/guide";
import type { ArchiveWindow } from "@mrstreamer/contracts/playback";
import { chosenVariant, streamsToPlay } from "@mrstreamer/core/catalogue/variants";
import { archiveVariants } from "@mrstreamer/core/catchup";
import { adultIn } from "@mrstreamer/core/adult";
import { mapPlaylistGroup, playlistGroupId, safeName } from "@mrstreamer/core/playlist/import";
import type {
  LiveCatalogue,
  LiveStream,
  OnDemandCatalogue,
  Provider,
} from "@mrstreamer/core/provider";
import { sha256Hex } from "@mrstreamer/core/sha256";
import { NO_SECRETS, secretsOf } from "@mrstreamer/mobile/accounts/login-in-text";
import { parseLogin, xtreamProvider, type ParsedLogin } from "@mrstreamer/core/xtream";
import Constants from "expo-constants";
import { dropLists, pruneLists, readList, writeList, type Saved } from "./catalogue-cache.ts";
import { eraseListMembers } from "./custom-lists-file.ts";
import { dropTitles, pruneDetails } from "./details-cache.ts";
import { DEMO_ID, demoEntry, demoProvider, type DemoEntry } from "./demo.ts";
import { transfers } from "./download-task.ts";
import type { Erased } from "./downloads.ts";
import { appError, hostOf, NOT_A_PLAYLIST } from "./errors.ts";
import { guide } from "./guide.ts";
import { guides } from "./guide-sources.ts";
import {
  combine,
  combineSteps,
  inTasks,
  partSteps,
  sameSteps,
  type Channel,
  type Labelled,
  type Library,
  type LiveSource,
  type Part,
} from "./library.ts";
import {
  liveStream,
  play,
  playbackState,
  progressSettled,
  request,
  recheckPlayback,
  stop,
  type LiveStart,
  type Plan,
} from "./playback.ts";
import {
  channelPicks,
  forgetChannelPicks,
  getMediaPreferences,
  updateChannelPick,
} from "./media-preferences.ts";
import {
  playlistProvider,
  playlistSecrets,
  playlistUncertain,
  type PlaylistAccount,
} from "./playlist.ts";
import { keychainSecrets } from "./secrets.ts";
import {
  beginLoad,
  currentSource,
  dropSource,
  loginOf,
  setSource,
  signedIn,
  sourceOf,
  type Source,
} from "./sources.ts";
import {
  migrateRecentChannels,
  rememberChannel,
  withoutVersions,
  writeState,
  type SavedState,
} from "./storage.ts";
import { store, useStore } from "./store.ts";
import {
  EMPTY_REGISTRY,
  demoConflict,
  loadRegistry,
  migrated,
  newSubscriptionId,
  playlistKey,
  sameAccount,
  withoutPending,
  withoutSubscription,
  withPending,
  writeRegistry,
  type Registry,
  type RegistryFailure,
  type RegistryFile,
  type PlaylistEntry,
  type SubscriptionEntry,
} from "./subscriptions.ts";
import { eraseSubtitles } from "./downloaded-subtitles.ts";
import { noteAction } from "./telemetry/index.ts";
import {
  eraseViewing,
  setViewingChannels,
  setViewingOwners,
  viewingChangesSettled,
  viewingHolds,
} from "./viewing.ts";
import { eraseWatchlist, setWatchlistOwners } from "./watchlist.ts";
import { defined } from "@mrstreamer/core/defined";

// The saved subscriptions, each signed in on its own, and their lists. Everything from all of them
// shows together: there is no subscription to switch to. Each has its own login, lists, loads and
// failures, so one that fails, reloads or is removed leaves the others as they are, and the one
// player plays from any of them.
//
// This module alone changes the registry (subscriptions.ts), the Keychain items of subscriptions
// and the roster screens read; one change at a time, so an add, an edit and a removal never
// interleave their writes. Logins stay in sources.ts, never in a store. Each subscription's
// channels load at once; its movie and series lists (titles.ts indexes them together) once its
// login has been checked. Its viewing record (viewing.ts) and watchlist (watchlist.ts) are kept
// under its id, which an account added again after a removal takes back.
//
// A list a provider gives is saved on the phone too (catalogue-cache.ts), and a launch shows it
// while each subscription signs in again. One saved less than 12 hours ago shows as loaded, and
// the provider isn't asked for it, though the login is still checked; an older one shows while
// its list loads again, and stays when that fails. Reload, Try again and an add always ask the
// provider. A new password, for an account added again or edited, or an account added again
// under a removed one's id, is given to the Keychain only once its saved lists are gone; when
// they can't be deleted, the change fails and the login stays as it was. A removal deletes them
// as it can, leaving the rest to the next launch or the next add. No list of an earlier login is
// saved after a deletion, and a write under way can't bring them back. When the change fails after
// that deletion, as when the Keychain refuses the password, the subscription signs in again with
// whichever password the Keychain holds then, or asks for one (`recoverLogin`). The details of titles
// opened from it (details-cache.ts, which titles.ts saves while `savable` holds) go with its lists.
// A playlist's copies name the mapping of groups they were made under, and a launch reads only
// those of its mapping now, so a new mapping is saved before its copies go. A provider's answer
// the same as the copy a launch shows keeps that copy, so nothing is worked out of it again.
// Which saved lists a launch is still reading is kept apart from the lists (`readingSaved`): a list
// stays idle while its copy is read, and after it when there is none, until its provider is asked.
//
// Each login's download authority is a native generation (download-task.ts) bound to its exact
// Source here, never on the Source itself: binding changes no Source, revision or sign-in
// notification, so lists, Live and artwork never wait on it, and a failed binding holds back
// downloads alone. downloads.ts asks for each binding once launch's password reads settled
// (`launchSignIns`). Before a password changes or a subscription goes, its downloads are fenced
// durably (`fenceDownloads`); when they can't be, the change is refused and nothing of the login
// is touched. Every native command awaited in a change refuses within five seconds.

/** A list one subscription loads; a failed or repeated load keeps the last one it had. */
export type Loadable<A> =
  | { readonly kind: "idle" }
  | { readonly kind: "loading"; readonly last: A | null }
  | {
      readonly kind: "ready";
      readonly value: A;
      /** Asked of the provider, or the copy saved on the phone at launch. */
      readonly from: "provider" | "cache";
      /** When the provider gave it, epoch milliseconds. */
      readonly fetchedAt: number;
      /** Milliseconds the provider took; null for a saved copy, and for one a start read. */
      readonly took: number | null;
    }
  | {
      readonly kind: "failed";
      readonly error: AppError;
      readonly last: A | null;
      /** When it failed, epoch milliseconds. */
      readonly since: number;
    };

/** A provider in the roster, personal or Demo, as the screens see it: no login. */
export interface Member {
  readonly entry: SubscriptionEntry | DemoEntry;
  /** What lists call it: its name, else its server's host, numbered where two read the same. */
  readonly label: string;
  /** What the provider said at the last sign-in, null while it is asked, or why it couldn't say. */
  readonly account: AccountStatus | AppError | null;
  /** The Keychain no longer gives its password back: it asks for it again. */
  readonly needsSecret: boolean;
  readonly live: Loadable<LiveCatalogue>;
  readonly titles: Loadable<OnDemandCatalogue>;
}

/** Registry known, independently of Keychain readiness. Ready with none: Connect shows. */
export type Roster =
  | { readonly kind: "restoring" }
  | { readonly kind: "ready"; readonly members: readonly Member[] }
  | { readonly kind: "failed"; readonly reason: RegistryFailure; readonly retrying: boolean };

/** Every subscription's channels together. */
export type Catalogue =
  | { readonly kind: "loading" }
  | {
      readonly kind: "ready";
      readonly library: Library;
      /** Subscriptions whose channels didn't load; what they had before still shows. */
      readonly failing: readonly Member[];
    }
  /** No channels to show: the first subscription's failure. */
  | { readonly kind: "failed"; readonly error: AppError; readonly member: Member };

const roster = store<Roster>({ kind: "restoring" });
const catalogue = store<Catalogue>({ kind: "loading" });

/**
 * Saved lists a launch is still establishing, by `kind|id`: null reserves a possible read while
 * its password is pending; a Source means that login's saved list is being read. All reservations
 * are registered before any password can publish. One ends when its list shows or is absent,
 * its password is missing/refused, its login is replaced, or its subscription is removed.
 */
const reading = store<ReadonlyMap<string, Source | null>>(new Map());

export const useRoster = () => useStore(roster);
export const useCatalogue = () => useStore(catalogue);

/** Every subscription's channels as they stand, for owners outside React. */
export const currentCatalogue = () => catalogue.get();

/** Calls `listener` whenever every subscription's channels change. */
export const onCatalogue = (listener: () => void) => catalogue.subscribe(listener);

/** Whether launch still establishes a saved list, including its password: by `kind`/`id` if given. */
export const readingSaved = (kind?: Kind, id?: string) =>
  [...reading.get().keys()].some((key) => {
    const at = key.indexOf("|");

    return (!kind || key.slice(0, at) === kind) && (!id || key.slice(at + 1) === id);
  });

/** Calls `listener` when launch password/list reservations or reads change. */
export const onReadingSaved = (listener: () => void) => reading.subscribe(listener);

/** The saved subscriptions as they stand, for owners outside React. */
export const members = (): readonly Member[] => {
  const now = roster.get();

  return now.kind === "ready" ? now.members : [];
};

/** The roster as it stands: whether launch has read the registry yet, for owners outside React. */
export const currentRoster = () => roster.get();

/** Calls `listener` whenever a subscription or its lists change. */
export const onRoster = (listener: () => void) => roster.subscribe(listener);

const USER_AGENT = `MrStreamer/${Constants.expoConfig?.version ?? "0.0.0"} (iOS)`;

/**
 * Asks iOS's URL cache to store none of the provider's answers. It would otherwise keep each on
 * disk under its address, which carries the login, and could answer a later sign-in or reload
 * with an earlier failure, as a panel that lets its answers be cached would have it. Answers
 * earlier betas let it store are dropped at launch by `modules/forget-cached-logins`.
 */
const uncached: typeof fetch = (input, init) => {
  const headers = new Headers(init?.headers);
  headers.set("Cache-Control", "no-store");

  return fetch(input, { ...init, headers });
};

type ProviderAccount = ParsedLogin["account"] | ({ readonly kind: "m3u" } & PlaylistAccount);

const providerFor = (account: ProviderAccount): Provider =>
  account.kind === "xtream"
    ? xtreamProvider(account, { userAgent: USER_AGENT, live: "hls", fetch: uncached, inTasks })
    : playlistProvider(account, { userAgent: USER_AGENT, fetch: uncached });

/** A saved subscription's account with its password or link: what signs it in. */
const accountOf = (entry: SubscriptionEntry, secret: string): ProviderAccount =>
  entry.kind === "xtream"
    ? { kind: "xtream", server: entry.server, username: entry.username, password: secret }
    : { kind: "m3u", link: secret, ...defined({ mapping: entry.mapping }) };

/**
 * The login's parts as `[username, ...passwords]`, which failures and saved copies keep out: an
 * account's username and password, or a playlist link's (`playlistSecrets`) with the link itself.
 */
const loginFor = (entry: SubscriptionEntry, secret: string): readonly string[] =>
  entry.kind === "xtream" ? [entry.username, secret] : [...playlistSecrets(secret), secret];

/** The registry as last written. */
let registry: Registry = EMPTY_REGISTRY;
let file: RegistryFile = { registry, demo: { kind: "absent" }, opaque: {} };

/** Whether launch has authoritatively read or initialized the registry. */
let registryLoaded = false;

/** Active restore or retry attempt, so overlapping calls share one run. */
let restoring: Promise<void> | null = null;

const registryUnavailable = () =>
  new AppFailure({
    kind: "unexpected",
    detail: "Your saved providers couldn't be read. Nothing was changed.",
  });

/** Personal cleanup must not turn a launch-time reserved id into demo authority mid-launch. */
let demoReservedAtLaunch = false;
const demoReserved = () => demoReservedAtLaunch || demoConflict(registry);

/** The personal entries and, when enabled and unreserved, the labelled demo. */
const entriesOf = () => [
  ...registry.subscriptions,
  ...(file.demo.kind === "active" && !demoReserved() ? [demoEntry] : []),
];

let revisions = 0;

/** By id: the revision when its saved lists were last deleted; no list of an older login is saved. */
const dropped = new Map<string, number>();

/** Told after each change to `dropped` and as Demo starts erasing (`onSavable`). */
const fences = new Set<() => void>();

/** A saved list younger than this shows as loaded at launch, and isn't asked for again. */
const FRESH_FOR = 12 * 60 * 60 * 1000;

/** The last change to the registry or the Keychain, settled or not; a failed one counts as done. */
let changing: Promise<unknown> = Promise.resolve();

/** Each exact signed-in Source's download generation, once bound. */
const bindings = new WeakMap<Source, string>();

/** Rises whenever bindings are invalidated: a binding begun before writes nothing. */
let bindingEpoch = 0;
let launchSettled = () => {};
const launched = new Promise<void>((resolve) => (launchSettled = resolve));

/** Runs `change` once every change begun before it has finished. */
function serially<A>(change: () => Promise<A>): Promise<A> {
  const run = changing.then(change);
  changing = run.catch(() => undefined);

  return run;
}

/**
 * Resolves once every change to the subscriptions begun before has finished, failed or not: what
 * a read whose login stopped standing (`savable`) during a new password waits for, to see which
 * login stands after it.
 */
export const accountChanges = (): Promise<void> => changing.then(() => undefined);

/**
 * Resolves once launch's password reads settled or were superseded (`restore`), failed or not:
 * not provider sign-in, saved lists or the catalogue.
 */
export const launchSignIns = (): Promise<void> => launched;

/** The download generation bound to exactly `source`, or null until it is. */
export const downloadGeneration = (source: Source): string | null => bindings.get(source) ?? null;

/**
 * Binds `captured`, `id`'s login when asked, to its native download generation: the one it has
 * when enabled, else a fresh one. Runs as one account change, each native command refused within
 * five seconds, and writes only while `captured` is still the login and no invalidation came
 * since. A failure leaves it unbound, which holds back its downloads and nothing else.
 */
export function bindDownloadSource(id: string, captured: Source): Promise<void> {
  const epoch = bindingEpoch;
  const current = () => currentSource(id) === captured && bindingEpoch === epoch;

  return serially(async () => {
    if (!current() || bindings.has(captured) || !transfers.available()) return;

    try {
      const observed = await transfers.sourceState(id);

      if (!current()) return;

      const generation =
        observed.state === "enabled" && observed.generation !== null
          ? observed.generation
          : await transfers.enableSource(id, observed);

      if (current()) bindings.set(captured, generation);
    } catch {
      if (current()) bindings.delete(captured);
    }
  });
}

/**
 * Forgets the download bindings of `source`, or of every login after a queue reset: each is
 * bound again when asked, and a binding begun before writes nothing.
 */
export function unbindDownloads(source?: Source): void {
  bindingEpoch++;

  for (const each of source ? [source] : signedIn()) bindings.delete(each);
}

/**
 * Fences `id`'s downloads before its login changes or goes: its native generation is revoked
 * durably, without waiting for a transfer to end. Throws, so the change is refused with nothing
 * of the login touched, when no durable fence could be made.
 */
async function fenceDownloads(id: string): Promise<void> {
  // A build without the native owner holds no download authority to fence.
  if (!transfers.available()) return;

  try {
    const observed = await transfers.sourceState(id);

    if (observed.state === "missing" || observed.state === "revoked") return;
    await transfers.revokeSource(id, observed);
  } catch {
    throw new AppFailure({
      kind: "unexpected",
      detail: "Downloads couldn't let go of this subscription yet. Try again.",
    });
  }
}

function commit(next: Registry) {
  commitFile({ ...file, registry: next });
}

function commitFile(next: RegistryFile) {
  if (!registryLoaded) throw registryUnavailable();
  writeRegistry(next);
  file = next;
  registry = next.registry;
}

/** Names by id: a subscription's own, else its host; two that read the same are numbered. */
function labelsOf(entries: readonly Member["entry"][]): ReadonlyMap<string, string> {
  const seen = new Map<string, number>();

  return new Map(
    entries.map((entry) => {
      const label = entry.name ?? hostOf(entry.server);
      const count = (seen.get(label) ?? 0) + 1;
      seen.set(label, count);

      return [entry.id, count === 1 ? label : `${label} ${count}`];
    }),
  );
}

const IDLE = { kind: "idle" } as const;

/** The roster in the registry's order, each member keeping its standing and lists. */
function syncRoster() {
  const entries = entriesOf();
  const labels = labelsOf(entries);
  const known = new Map(members().map((member) => [member.entry.id, member]));

  const next = entries.map((entry): Member => {
    const label = labels.get(entry.id) ?? entry.server;
    const member = known.get(entry.id);

    if (!member) {
      return { entry, label, account: null, needsSecret: false, live: IDLE, titles: IDLE };
    }

    return member.entry === entry && member.label === label ? member : { ...member, entry, label };
  });

  roster.set({ kind: "ready", members: next });
  const ids = next.map((member) => member.entry.id);

  // After the roster, so what waits on a removed subscription's read sees it gone with it.
  for (const key of reading.get().keys()) {
    const id = key.slice(key.indexOf("|") + 1);

    if (!ids.includes(id)) stopReading(id);
  }

  setViewingOwners(ids);
  setWatchlistOwners(ids);
}

/**
 * Ends the reads at launch of `id`'s saved lists: with `kind` and `source`, that one alone, while
 * it is still read for that login; null ends only a pending password reservation.
 */
function stopReading(id: string, kind?: Kind, source?: Source | null) {
  const now = reading.get();

  const keys = (kind ? [kind] : (["live", "titles"] as const))
    .map((each) => `${each}|${id}`)
    .filter((key) => now.has(key) && (source === undefined || now.get(key) === source));

  if (keys.length === 0) return;
  const next = new Map(now);

  for (const key of keys) next.delete(key);
  reading.set(next);
}

function setMember(id: string, change: (member: Member) => Member) {
  roster.set((current) =>
    current.kind === "ready"
      ? {
          ...current,
          members: current.members.map((member) =>
            member.entry.id === id ? change(member) : member,
          ),
        }
      : current,
  );
}

/** Shown lists: the last that loaded, while a new load runs or after it failed. */
export const shownOf = <A>(loadable: Loadable<A>): A | null =>
  loadable.kind === "ready" ? loadable.value : loadable.kind === "idle" ? null : loadable.last;

type Kind = Saved["kind"];

/**
 * Whether lists or details of `source` may still be saved or shown as `id`'s: its login, saved
 * and not replaced. A login counts as replaced once its saved lists start to be deleted for a new
 * password, though `source` stays the current one until the new password signs in.
 */
export const savable = (id: string, source: Source) =>
  currentSource(id) === source &&
  source.revision > (dropped.get(id) ?? 0) &&
  entriesOf().some((entry) => entry.id === id);

/**
 * Calls `listener` whenever `savable` may answer otherwise for a login that stays the current
 * one: as its saved lists start to be deleted, when a failed deletion lets them be saved again,
 * and as Demo starts erasing. A login signed in or dropped is told by sources.ts, and a removal
 * by the roster. For titles.ts, whose file facts count only while `savable` holds. Answers how to stop.
 */
export function onSavable(listener: () => void): () => void {
  fences.add(listener);

  return () => void fences.delete(listener);
}

const savableChanged = () => {
  for (const listener of fences) listener();
};

/** The login each saved copy shown at launch was read for, whose answer alone may keep it. */
const savedUnder = new WeakMap<object, Source>();

/** Saves a list `source` gave, in a later task: a write that fails leaves the list as it shows. */
function save(id: string, source: Source, saved: Saved) {
  setTimeout(
    () => void writeList(id, saved, source, mappingOf(source), () => savable(id, source)),
    0,
  );
}

/**
 * Deletes `id`'s saved lists and details once what reads or writes them has finished; from now on
 * none of a login signed in before is saved again. Answers whether they are all gone.
 */
async function dropSaved(id: string, guideGone = guide.forget(id)): Promise<boolean> {
  dropped.set(id, revisions);
  savableChanged();
  const gone = await Promise.all([guideGone, dropLists(id), dropTitles(id)]);

  return gone.every(Boolean);
}

/**
 * Deletes `id`'s saved lists and details before a new password or account takes its id, or throws
 * when some are left, which the next launch would show for the new login. The login then stays as
 * it was, and its lists may be saved again.
 */
async function clearSaved(id: string, guideGone?: Promise<boolean>): Promise<void> {
  const before = dropped.get(id);

  if (await dropSaved(id, guideGone)) return;

  if (before === undefined) dropped.delete(id);
  else dropped.set(id, before);
  savableChanged();
  throw new AppFailure({
    kind: "unexpected",
    detail: "The lists this iPhone saved couldn't be deleted. Try again.",
  });
}

/**
 * After a change that cleared `id`'s saved lists for a new password failed before that password
 * signed in, `before` is no longer savable, though it may still be the login: signs the
 * subscription in again with the password the Keychain holds now, whichever that is, under a new
 * revision, so it answers again while nothing saved of `before` comes back. With no password to
 * read back, it asks for one (`needsSecret`): loads begun for `before` stop, and a list still
 * loading fails for want of the password, what it showed last staying. Nothing when the new
 * password already signed in.
 */
async function recoverLogin(id: string, before: Source | undefined): Promise<void> {
  if (currentSource(id) !== before) return;
  const password = await keychainSecrets.read(id).catch(() => null);
  const entry = registry.subscriptions.find((each) => each.id === id);

  if (!entry || currentSource(id) !== before) return;

  if (password) return signIn(entry, password, "again");
  dropSource(id);
  stopReading(id);
  const error: AppError = { kind: "needs-secret", subscriptionId: id };

  const settled = <A>(now: Loadable<A>): Loadable<A> =>
    now.kind === "loading" ? { kind: "failed", error, last: now.last, since: Date.now() } : now;

  setMember(id, (member) => ({
    ...member,
    needsSecret: true,
    live: settled(member.live),
    titles: settled(member.titles),
  }));
}

/**
 * At launch: shows `kind`'s saved list while it is still idle for `source`, as loaded when it is
 * fresh, else as the last one while it loads again. Answers whether to ask the provider for it.
 * The read ends (`readingSaved`) once the list shows, or once there is none to show.
 */
async function fromSaved(id: string, kind: Kind, source: Source): Promise<boolean> {
  const saved = await readList(id, kind, source, mappingOf(source), () => savable(id, source));

  try {
    const member = members().find((each) => each.entry.id === id);

    if (currentSource(id) !== source || member?.[kind].kind !== "idle") return false;

    if (!saved) return true;
    savedUnder.set(saved.catalogue, source);
    const fresh = Date.now() - saved.fetchedAt < FRESH_FOR;

    const shown = <A>(value: A): Loadable<A> =>
      fresh
        ? { kind: "ready", value, from: "cache", fetchedAt: saved.fetchedAt, took: null }
        : { kind: "loading", last: value };

    setMember(id, (now) =>
      saved.kind === "live"
        ? { ...now, live: shown(saved.catalogue) }
        : { ...now, titles: shown(saved.catalogue) },
    );

    return !fresh;
  } finally {
    // After the list shows, so what waits for every read sees it in the roster.
    stopReading(id, kind, source);
  }
}

/**
 * Loads one of a subscription's lists, dropping a load of it still under way. An answer for a
 * login replaced or removed since is dropped; a failure keeps what loaded before. An answer that
 * holds the same as the saved copy that shows (`shown`), read for the same login, keeps that copy,
 * as loaded now (`sameSteps`). `landed` has the answer, the login that gave it and when.
 */
function follow<
  A extends Record<keyof A, readonly (ProviderCategory | ProviderChannel | ProviderTitle)[]>,
>(
  id: string,
  kind: Kind,
  read: (provider: Provider, signal: AbortSignal) => Promise<A>,
  shown: () => Loadable<A> | undefined,
  set: (change: (now: Loadable<A>) => Loadable<A>) => void,
  landed: (value: A, source: Source, fetchedAt: number) => void,
) {
  const load = beginLoad(id, kind);

  if (!load) return;
  const { login: source, signal, stands } = load;
  set((now) => ({ kind: "loading", last: shownOf(now) }));
  const started = Date.now();
  read(source.provider, signal).then(
    async (answer) => {
      if (!stands()) return;
      const fetchedAt = Date.now();
      const before = shown();
      const last = before ? shownOf(before) : null;

      const same =
        last !== null &&
        savedUnder.get(last) === source &&
        (await inTasks(sameSteps(answer, last), stands));

      if (!stands()) return;
      const value = same && shown() === before ? last : answer;
      set(() => ({ kind: "ready", value, from: "provider", fetchedAt, took: fetchedAt - started }));
      landed(value, source, fetchedAt);
    },
    (cause: unknown) => {
      if (!stands()) return;
      const error = appError(cause);
      set((now) => ({ kind: "failed", error, last: shownOf(now), since: Date.now() }));
    },
  );
}

/** Reads a subscription's channel list again. */
export function reloadChannels(id: string) {
  follow(
    id,
    "live",
    (provider, signal) => provider.liveCatalogue(signal),
    () => members().find((member) => member.entry.id === id)?.live,
    (change) => setMember(id, (member) => ({ ...member, live: change(member.live) })),
    (catalogue, source, fetchedAt) => {
      if (id !== DEMO_ID || demoReserved()) noteAction("playlist_refreshed");
      save(id, source, { kind: "live", catalogue, fetchedAt });
    },
  );
}

/** Shows and saves the channels a start just read from `source`, ending an older load of them. */
function showChannels(id: string, source: Source, catalogue: LiveCatalogue) {
  if (currentSource(id) !== source) return;
  beginLoad(id, "live");
  const fetchedAt = Date.now();
  setMember(id, (member) => ({
    ...member,
    live: { kind: "ready", value: catalogue, from: "provider", fetchedAt, took: null },
  }));
  save(id, source, { kind: "live", catalogue, fetchedAt });
}

/** Reads a subscription's movie and series lists again. */
export function reloadTitles(id: string) {
  follow(
    id,
    "titles",
    (provider, signal) => provider.onDemandCatalogue(signal),
    () => members().find((member) => member.entry.id === id)?.titles,
    (change) => setMember(id, (member) => ({ ...member, titles: change(member.titles) })),
    (catalogue, source, fetchedAt) => save(id, source, { kind: "titles", catalogue, fetchedAt }),
  );
}

/** Reads every subscription's channel list again. */
export function reloadAllChannels() {
  for (const member of members()) reloadChannels(member.entry.id);
}

/** Tries the channels of every subscription whose channels didn't load again. */
export function retryChannels() {
  for (const member of members()) {
    if (member.live.kind === "failed") reloadChannels(member.entry.id);
  }
}

/** Tries the movie and series lists of every subscription whose lists didn't load again. */
export function retryTitles() {
  for (const member of members()) {
    if (member.titles.kind === "failed") reloadTitles(member.entry.id);
  }
}

/**
 * Checks the login again, then loads the movie and series lists unless `load` answers no. They
 * wait until the check answers, fails or runs out of time, so on a slow link they don't hold its
 * answer back.
 */
function check(id: string, source: Source, load: Promise<boolean> = Promise.resolve(true)) {
  void source.provider
    .authenticate()
    .catch((cause: unknown) => appError(cause))
    .then(async (account) => {
      if (currentSource(id) !== source) return;
      setMember(id, (member) => ({ ...member, account }));

      if ((await load) && currentSource(id) === source) reloadTitles(id);
    });
}

/**
 * Signs a saved subscription in with `password` and loads its lists: channels at once, movies
 * and series once the login is known to be good (`checked`). At launch, with `checked` null, the
 * login is checked again, and each list shows its saved copy, which may stand for the provider's.
 * "again", after a change that failed (`recoverLogin`): the login is checked again and both lists
 * asked of the provider, as Retry does, those last loaded showing meanwhile; loads begun for the
 * login before are dropped, and its copies are gone.
 */
function signIn(entry: SubscriptionEntry, secret: string, checked: AccountStatus | null | "again") {
  const source: Source = {
    revision: ++revisions,
    provider: providerFor(accountOf(entry, secret)),
    login: loginFor(entry, secret),
    uncertain: entry.kind === "xtream" ? [] : playlistUncertain(secret),
    secrets: secretsOf(
      entry.kind === "xtream"
        ? { kind: "xtream", username: entry.username, password: secret }
        : { kind: "m3u", link: secret },
    ),
  };

  secrets.set(source, secret);

  if (entry.kind === "m3u" && entry.mapping)
    mappings.set(source, sha256Hex(JSON.stringify(entry.mapping)));
  signedSource(entry, source, checked);
}

/** Each signed-in Source's password or link, for a playlist's mapping to sign it in again. */
const secrets = new WeakMap<Source, string>();

/** What a mapped playlist's Source makes its lists under, as its saved copies name it. */
const mappings = new WeakMap<Source, string>();
const mappingOf = (source: Source) => mappings.get(source) ?? null;

/** Every demo incarnation has its own Source, with no Keychain item or login values. */
function signInDemo(checked: null | "again") {
  signedSource(
    demoEntry,
    { revision: ++revisions, provider: demoProvider(), login: [], secrets: NO_SECRETS },
    checked,
  );
}

function signedSource(
  entry: Member["entry"],
  source: Source,
  checked: AccountStatus | null | "again",
) {
  const { id } = entry;
  setSource(id, source);
  void guide.attach(id);

  if (checked === null) {
    // Replace password reservations without briefly releasing the titles' launch batch.
    reading.set((now) => new Map([...now, [`live|${id}`, source], [`titles|${id}`, source]]));
  } else {
    // A replaced login's launch reads end: this one's lists come from its provider.
    stopReading(id);
  }

  setMember(id, (member) => ({
    ...member,
    needsSecret: false,
    account: checked === "again" ? null : checked,
  }));

  if (checked === "again") {
    reloadChannels(id);
    check(id, source);

    return;
  }

  if (checked) {
    reloadChannels(id);
    reloadTitles(id);

    return;
  }

  void fromSaved(id, "live", source).then((load) => {
    if (load && currentSource(id) === source) reloadChannels(id);
  });
  check(id, source, fromSaved(id, "titles", source));
}

/** Checks a subscription's login and reads all its lists again: its Retry. */
export function retry(id: string) {
  const source = currentSource(id);

  if (!source) return;
  setMember(id, (member) => ({ ...member, account: null }));
  reloadChannels(id);
  check(id, source);
}

/** Removes the Keychain item an add or a removal left, unless its subscription is saved. */
async function settleSecret(id: string) {
  if (!registry.subscriptions.some((entry) => entry.id === id)) {
    await keychainSecrets.remove(id);
  }

  commit({ ...registry, pendingSecrets: withoutPending(registry.pendingSecrets, id) });
}

/**
 * Reads one launch password without holding up mutations or another subscription. A late answer
 * only signs in the same account, if no removal or password change has superseded this read.
 * A name-only edit still takes effect. Until the answer, no Source or saved list is authorized.
 */
async function restorePassword(entry: SubscriptionEntry): Promise<void> {
  const { id } = entry;
  const before = currentSource(id);
  const deleted = dropped.get(id);
  const password = await keychainSecrets.read(id).catch(() => null);
  await serially(async () => {
    const now = registry.subscriptions.find((each) => each.id === id);

    if (
      !now ||
      !sameAccount(now, entry) ||
      currentSource(id) !== before ||
      dropped.get(id) !== deleted
    ) {
      stopReading(id, undefined, null);

      return;
    }

    if (password) signIn(keyedBy(now, password), password, null);
    else {
      setMember(id, (member) => ({ ...member, needsSecret: true }));
      stopReading(id, undefined, null);
    }
  });
}

/**
 * `entry` as the link the Keychain holds names it. An app stopped while a playlist's new link was
 * saved can leave the Keychain with that link and the registry with the old one's origin and
 * fingerprint: the registry takes the link's. Unchanged when they agree, when another saved
 * playlist goes by that link, or when the registry refuses the write.
 */
function keyedBy(entry: SubscriptionEntry, link: string): SubscriptionEntry {
  if (entry.kind !== "m3u") return entry;
  const key = playlistKey(link);
  const server = URL.parse(link)?.origin;

  if (
    key === entry.key ||
    !server ||
    registry.subscriptions.some(
      (each) => each.id !== entry.id && sameAccount(each, { kind: "m3u", key }),
    )
  )
    return entry;
  const next = { ...entry, server, key };

  try {
    commit({
      ...registry,
      subscriptions: registry.subscriptions.map((each) => (each === entry ? next : each)),
    });
  } catch {
    return entry;
  }

  syncRoster();

  return next;
}

function runRestore(): Promise<void> {
  const attempt = serially(async () => {
    if (registryLoaded) return null;
    const loaded = loadRegistry();

    if (loaded.kind === "failed") {
      roster.set({ kind: "failed", reason: loaded.reason, retrying: false });

      return null;
    }

    file =
      loaded.kind === "present"
        ? loaded.file
        : {
            registry: loaded.legacyState ? migrated(loaded.legacyState) : EMPTY_REGISTRY,
            demo: { kind: "absent" },
            opaque: {},
          };
    registry = file.registry;
    registryLoaded = true;
    demoReservedAtLaunch ||= demoConflict(registry);
    reading.set(
      new Map(
        entriesOf().flatMap(({ id }) => [
          [`live|${id}`, null],
          [`titles|${id}`, null],
        ]),
      ),
    );
    // Registry readiness chooses the real routes. It never grants credentials or cache access.
    syncRoster();

    if (loaded.kind === "absent" && !loaded.legacyState) {
      await keychainSecrets.clear().catch(() => undefined);

      try {
        writeState((state) => state);
      } catch {
        // Shown from memory for now.
      }
    }

    // A write that fails leaves the old files as they were, and the next launch tries again.
    try {
      if (loaded.kind === "absent") writeRegistry(file);
      migrateRecentChannels();
    } catch {
      // Shown from memory for now.
    }

    // Before erasing histories, which take their channels' guide mappings.
    const external = guides.load();

    for (const id of registry.pendingSecrets) await settleSecret(id).catch(() => undefined);

    for (const id of registry.erasing) await eraseHistory(id).catch(() => undefined);
    const ids = entriesOf().map((entry) => entry.id);
    await guide.restore([...ids, ...external.ids], external.kept);
    void guides.restore();
    pruneLists(ids);
    pruneDetails(ids);

    if (entriesOf().some((entry) => entry.kind === "demo")) signInDemo(null);

    return registry.subscriptions;
  }).then((entries) => {
    if (entries === null) return;

    return new Promise<void>((resolve, reject) => {
      // A superseded Keychain request may never answer. Its reservation, not that obsolete
      // promise, decides whether launch is still waiting for a password.
      const settle = () => {
        if ([...reading.get().values()].some((source) => source === null)) return;
        stop();
        resolve();
      };

      const stop = reading.subscribe(settle);
      void Promise.all(entries.map(restorePassword)).then(settle, (cause: unknown) => {
        stop();
        reject(cause);
      });
      settle();
    });
  });

  const settled = attempt.finally(() => {
    if (restoring === settled) restoring = null;

    if (registryLoaded) {
      launchSettled();
      retryDemoAfterLaunch();
    }
  });

  restoring = settled;

  return settled;
}

/**
 * At launch: publishes the saved registry before waiting on Keychain or cleanup, then restores
 * each password independently. Resolves once those reads finish or are superseded, not provider
 * authentication or saved lists. When the registry cannot be read, refuses without writing files
 * or clearing Keychain so `retryRestore` can recover it. Only confirmed absence clears prior-install
 * secrets or migrates beta 2's state. Cleanup stays serialized with edits.
 */
export function restore(): Promise<void> {
  if (registryLoaded) return launched;

  return restoring ?? runRestore();
}

/** Retries reading the saved provider registry after a launch read failure. */
export function retryRestore(): Promise<void> {
  if (registryLoaded) return launched;

  if (restoring) return restoring;
  const now = roster.get();

  if (now.kind === "failed") roster.set({ ...now, retrying: true });

  return runRestore();
}

export type DemoPending = "downloads" | "history" | "saved-data" | "registry";

export type DemoRefusal =
  | "reserved-id"
  | "unreadable-demo"
  | "registry-refused"
  | "marker-not-absent"
  | "downloads-refused";

export type DemoErase =
  | { readonly kind: "erased"; readonly files: "deleted" | "deferred" }
  | { readonly kind: "incomplete"; readonly pending: readonly DemoPending[] }
  | { readonly kind: "refused"; readonly reason: DemoRefusal };

export type DemoStart =
  { readonly kind: "started" } | Exclude<DemoErase, { readonly kind: "erased" }>;

interface DemoDownloads {
  readonly erase: (id: string, reason: "demo-reset") => Promise<Erased>;
  readonly ready: Promise<void>;
}

let demoDownloads: DemoDownloads | undefined;
let connectedDownloads = (_port: DemoDownloads) => {};
const downloadsConnected = new Promise<DemoDownloads>((resolve) => (connectedDownloads = resolve));

/** Downloads registers once after loading its document. An absent owner is never trusted empty. */
export function connectDemoDownloads(port: DemoDownloads): void {
  if (demoDownloads) return;
  demoDownloads = port;
  connectedDownloads(port);
}

/** Whole demo operations are ordered; personal account changes can still run between stages. */
let demoChain: Promise<unknown> = Promise.resolve();

function demoOperation<A>(run: () => Promise<A>): Promise<A> {
  const next = demoChain.then(run);
  demoChain = next.catch(() => undefined);

  return next;
}

/** Exit removes demo data. Deferred file cleanup remains owned by Downloads. */
export const endDemo = (): Promise<DemoErase> => demoOperation(eraseDemo);

/** Reset is one chain entry, including activation, so an older erase cannot clear a new demo. */
export const resetDemo = (): Promise<DemoStart> =>
  demoOperation(async () => {
    const erased = await eraseDemo();

    return erased.kind === "erased" ? activateDemo() : erased;
  });

function activateDemo(): Promise<DemoStart> {
  return serially(async () => {
    if (!registryLoaded) return { kind: "refused", reason: "registry-refused" };

    if (demoReserved()) return { kind: "refused", reason: "reserved-id" };

    if (file.demo.kind !== "absent") return { kind: "refused", reason: "marker-not-absent" };

    try {
      commitFile({ ...file, demo: { kind: "active" } });
    } catch {
      return { kind: "refused", reason: "registry-refused" };
    }

    syncRoster();
    signInDemo("again");

    return { kind: "started" };
  });
}

let launchRetryAsked = false;

function retryDemoAfterLaunch() {
  if (launchRetryAsked || file.demo.kind !== "erasing" || demoReserved()) return;
  launchRetryAsked = true;

  const retry = () =>
    demoOperation(() =>
      file.demo.kind === "erasing" && !demoReserved() ? eraseDemo() : Promise.resolve(null),
    );

  void retry()
    .then((result) => {
      if (result?.kind !== "incomplete" || !result.pending.includes("downloads")) return;
      void downloadsConnected
        .then((port) => port.ready)
        .then(retry)
        .catch(() => undefined);
    })
    .catch(() => undefined);
}

/** A deadline only refuses settlement. Late work cannot erase history or clear the marker. */
async function demoSettlement(run: () => Promise<boolean>): Promise<boolean | "unsettled"> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      run().catch(() => "unsettled" as const),
      new Promise<"unsettled">((resolve) => {
        timer = setTimeout(() => resolve("unsettled"), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function eraseDemo(): Promise<DemoErase> {
  const staged = await serially(async () => {
    if (!registryLoaded) return { kind: "refused", reason: "registry-refused" } as const;

    if (demoReserved()) return { kind: "refused", reason: "reserved-id" } as const;

    if (file.demo.kind === "unreadable")
      return { kind: "refused", reason: "unreadable-demo" } as const;
    const leaving = file.demo.kind === "active";

    // Source revocation is finite, distinct from each record's explicit removal fence below.
    try {
      await fenceDownloads(DEMO_ID);
    } catch {
      return { kind: "refused", reason: "downloads-refused" } as const;
    }

    if (file.demo.kind !== "erasing") {
      try {
        commitFile({ ...file, demo: { kind: "erasing" } });
      } catch {
        return { kind: "refused", reason: "registry-refused" } as const;
      }

      savableChanged();
    }

    // Intents and their finite domain removals precede Source/roster changes, even on refusal.
    const removal = await demoDownloads?.erase(DEMO_ID, "demo-reset").catch(() => undefined);
    let filesDeleted = false;
    void removal?.cleanup.then(
      (result) => {
        filesDeleted = result === "closed";
      },
      () => undefined,
    );

    // Observe an early save failure while the remaining serial work runs.
    const saved =
      removal?.saved.then(
        () => true,
        () => false,
      ) ?? Promise.resolve(true);

    dropSource(DEMO_ID);
    const savedGone = dropSaved(DEMO_ID).catch(() => false);

    if (leaving) {
      const { phase } = playbackState.get();
      const from = phase.kind === "idle" ? undefined : phase.item.subscriptionId;

      if (from === DEMO_ID || (entriesOf().length === 0 && from !== null)) void stop();
      else request();
    }

    syncRoster();

    return { kind: "staged", removal, saved, savedGone, filesDeleted: () => filesDeleted } as const;
  });

  if (staged.kind !== "staged") return staged;

  // Never hold the account writer while waiting for progress, viewing or cache work.
  const settled = await demoSettlement(async () => {
    if (!(await staged.saved)) throw new Error("Demo progress did not settle");
    await progressSettled();
    await viewingChangesSettled();

    return staged.savedGone;
  });

  return serially(async () => {
    const pending: DemoPending[] = [];

    if (!staged.removal?.trusted || staged.removal.kept !== 0) pending.push("downloads");

    if (settled === "unsettled") pending.push("history");
    else if (!settled) pending.push("saved-data");

    if (pending.length === 0) {
      try {
        writeState((state) => forgotten(state, DEMO_ID, true));
        eraseWatchlist(DEMO_ID);
        eraseListMembers(DEMO_ID);
        eraseSubtitles(DEMO_ID);

        if (viewingHolds(DEMO_ID)) await eraseViewing(DEMO_ID);
      } catch {
        pending.push("history");
      }
    }

    if (pending.length > 0) return { kind: "incomplete", pending };

    try {
      commitFile({ ...file, demo: { kind: "absent" } });
    } catch {
      return { kind: "incomplete", pending: ["registry"] };
    }

    return { kind: "erased", files: staged.filesDeleted() ? "deleted" : "deferred" };
  });
}

const alreadySaved = () =>
  new AppFailure({
    kind: "incomplete-login",
    detail: "Another provider already uses this playlist link.",
  });

/**
 * The playlist link typed to replace a saved one, made whole as a typed address is. A link that
 * carries a login is an Xtream panel's: another kind of subscription, which is added as one.
 */
function playlistLink(typed: string): string {
  const { account } = parseLogin({ server: typed, username: "", password: "" });

  if (account.kind === "m3u") return account.link;
  throw new AppFailure({ kind: "incomplete-login", detail: "Enter the playlist's M3U link." });
}

/** A playlist's import as Settings shows it: what it holds, its groups, and what stays out. */
export interface PlaylistReport {
  readonly status: PlaylistImportStatus;
  /** In the playlist's order; "Ungrouped" for entries without a group. */
  readonly groups: readonly PlaylistGroup[];
  readonly omissions: readonly PlaylistOmission[];
}

/** The signed-in playlist `id`, or why it has none. */
function signedPlaylist(id: string) {
  const entry = registry.subscriptions.find((each) => each.id === id);

  if (entry?.kind !== "m3u") throw new AppFailure({ kind: "no-subscription" });
  const source = sourceOf(id);
  const link = secrets.get(source);
  const inspect = source.provider.playlistImport;

  if (!link || !inspect) throw new AppFailure({ kind: "needs-secret", subscriptionId: id });

  return { entry, source, link, inspect };
}

/**
 * The playlist's groups and what stays out of its lists, from its last read, which the provider
 * makes when it has none yet. Names and reasons only: no address.
 */
export async function playlistReport(id: string, signal?: AbortSignal): Promise<PlaylistReport> {
  const { entry, inspect } = signedPlaylist(id);
  const imported = await inspect(signal);
  const modes = new Map(entry.mapping?.groups.map(({ group, mode }) => [group, mode]));

  return {
    status: imported.status,
    groups: [...imported.groups].map(([group, samples]) => ({
      group: playlistGroupId(group),
      name: safeName(group || "Ungrouped"),
      // Until a first pick every group is Live; after it, a new group waits for one.
      mode: imported.status.explicit ? (modes.get(playlistGroupId(group)) ?? null) : "live",
      entries: samples.length,
      samples: samples.slice(0, 5),
    })),
    omissions: imported.omissions,
  };
}

/**
 * Imports one of a playlist's groups as `mode` from now on. The first pick keeps every other
 * group the playlist has now as Live; a group added later waits for a pick of its own. Saved, the
 * playlist signs in again and both its lists are read afresh, those shown before staying until
 * they land; its saved lists and details, made under the mapping before, then go. Rejects with
 * nothing changed when the group is gone, the playlist changed meanwhile, or the mapping can't be
 * written, its saved copies kept for a launch offline. Saved copies name their mapping
 * (catalogue-cache.ts), so one whose deletion the disk refuses never shows under the new one.
 */
export async function mapPlaylist(id: string, group: string, mode: PlaylistMode): Promise<void> {
  const { source, inspect } = signedPlaylist(id);
  const imported = await inspect();
  const groups = [...imported.groups.keys()].map(playlistGroupId);

  if (!groups.includes(group))
    throw new AppFailure({ kind: "unexpected", detail: "This playlist group is gone. Reload it." });
  await serially(async () => {
    const now = signedPlaylist(id);

    if (now.source !== source)
      throw new AppFailure({ kind: "unexpected", detail: "The playlist changed. Try again." });
    const mapping = mapPlaylistGroup(now.entry.mapping, groups, group, mode);

    // The file holds no more: one with more couldn't be read back.
    if (mapping.groups.length > 10_000)
      throw new AppFailure({
        kind: "unexpected",
        detail: "This playlist has more than 10,000 groups to map.",
      });
    const next: PlaylistEntry = { ...now.entry, mapping };
    commit({
      ...registry,
      subscriptions: registry.subscriptions.map((each) => (each === now.entry ? next : each)),
    });
    // Before the new login, which its own lists may then be saved under. The guide stays: it
    // names channels, which a mapping doesn't rename.
    const gone = dropSaved(id, Promise.resolve(true));

    try {
      syncRoster();
      signIn(next, now.link, "again");
    } catch (cause) {
      await recoverLogin(id, source).catch(() => undefined);
      throw cause;
    } finally {
      await gone;
    }
  });
}

/** A name as typed: none when empty, unchanged when not given. */
const nameOf = (name: string | undefined) =>
  name === undefined ? undefined : name.trim() === "" ? null : name.trim();

const authenticate = (account: ProviderAccount, signal?: AbortSignal) =>
  providerFor(account).authenticate(
    AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(20_000)]),
  );

/**
 * Adds a subscription with what the viewer typed, once its provider accepted the login; nothing
 * is saved when it doesn't, and the promise rejects with why. The same account added again updates
 * the one saved: its password and, when given, its name. An account removed with its history kept
 * takes its id back, and its history with it. Answers the subscription's id, or null when aborted.
 *
 * A new subscription is saved when the registry lists it: aborting `signal` before then, its
 * password's write included, leaves everything as it was. For an account already saved, the
 * change is made once its password starts to be written, as `update` makes one. Lists saved for
 * the id that the phone won't delete leave everything as it was too, and the promise rejects.
 */
export async function add(input: LoginInput, signal?: AbortSignal): Promise<string | null> {
  if (roster.get().kind === "failed") throw registryUnavailable();
  const { account } = parseLogin(input);
  const status = await authenticate(account, signal);
  const secret = account.kind === "xtream" ? account.password : account.link;

  const identity =
    account.kind === "xtream"
      ? account
      : {
          kind: account.kind,
          server: new URL(account.link).origin,
          key: playlistKey(account.link),
        };

  return serially(async () => {
    if (!registryLoaded) throw registryUnavailable();

    if (signal?.aborted) return null;
    const name = nameOf(input.name);
    const known = registry.subscriptions.find((entry) => sameAccount(entry, identity));

    if (known) {
      const before = currentSource(known.id);
      await fenceDownloads(known.id);
      await clearSaved(known.id);

      try {
        await keychainSecrets.write(known.id, secret);
        const entry = name === undefined || name === known.name ? known : { ...known, name };

        if (entry !== known) {
          commit({
            ...registry,
            subscriptions: registry.subscriptions.map((each) => (each === known ? entry : each)),
          });
        }

        // The roster follows the registry, whatever an earlier change left of it.
        syncRoster();
        signIn(entry, secret, status);

        return entry.id;
      } catch (cause) {
        // Best effort: the change still fails with its own error.
        await recoverLogin(known.id, before).catch(() => undefined);
        throw cause;
      }
    }

    const retired = registry.retired.find((each) => sameAccount(each, identity));
    const id = retired?.id ?? newSubscriptionId(registry, Date.now(), account.kind);
    // Should the app stop before the registry lists it, the next launch removes its password.
    commit({ ...registry, pendingSecrets: withPending(registry.pendingSecrets, id) });

    const entry: SubscriptionEntry =
      identity.kind === "xtream"
        ? {
            id,
            kind: "xtream",
            server: identity.server,
            username: identity.username,
            name: name ?? null,
          }
        : {
            ...identity,
            id,
            name: name ?? null,
            ...defined({
              mapping: retired?.kind === "m3u" && retired.mapping ? retired.mapping : undefined,
            }),
          };

    const first = registry.subscriptions.length === 0;

    try {
      // A retired id's lists and downloads went with its removal, unless refused then.
      await fenceDownloads(id);
      await clearSaved(id);
      await keychainSecrets.write(id, secret);

      // Left while the password was written: it goes again, and nothing is saved.
      if (signal?.aborted) {
        await settleSecret(id).catch(() => undefined);

        return null;
      }

      commit({
        ...registry,
        subscriptions: [...registry.subscriptions, entry],
        retired: registry.retired.filter((each) => each.id !== id),
        pendingSecrets: withoutPending(registry.pendingSecrets, id),
      });
    } catch (cause) {
      await settleSecret(id).catch(() => undefined);
      throw cause;
    }

    // Saved: from here on it shows and signs in, whatever fails after.
    syncRoster();
    signIn(entry, secret, status);
    noteAction("playlist_added");

    // An older build shows the subscription it knew; with none left, it shows this one. Only an
    // older build reads it: when it can't be written, that build shows Connect instead. Older
    // builds know no playlists.
    if (first && entry.kind === "xtream") {
      try {
        writeState((state) => ({
          ...state,
          subscription: state.subscription ?? {
            id,
            server: entry.server,
            username: entry.username,
          },
        }));
      } catch {
        // This build has the subscription saved.
      }
    }

    return id;
  });
}

/**
 * Changes a saved subscription's name, and its password or playlist link when `password` is given:
 * the provider checks the new one first, and nothing changes when it refuses. A playlist stays
 * the account it was with a new link, keeping its id, history and mapping. Aborting `signal` while the
 * provider checks it, or while another change runs, leaves it as it was. The change is made from
 * the moment it starts being saved, as the Keychain may hold the new password from then: aborting
 * after that changes nothing, and the change completes. A new password waits for the lists saved
 * for the old one to be deleted; when the phone won't delete them, nothing changes and the promise
 * rejects.
 */
export async function update(
  id: string,
  change: { readonly name?: string; readonly password?: string },
  signal?: AbortSignal,
): Promise<void> {
  if (roster.get().kind === "failed") throw registryUnavailable();
  const entry = registry.subscriptions.find((each) => each.id === id);

  if (!entry) throw new AppFailure({ kind: "no-subscription" });

  const password =
    change.password && entry.kind === "m3u" ? playlistLink(change.password) : change.password;

  // A playlist goes by its new link from now on: adding that link again finds this one.
  const key = password && entry.kind === "m3u" ? playlistKey(password) : null;

  const taken = () =>
    registry.subscriptions.some(
      (each) => each.id !== id && key !== null && sameAccount(each, { kind: "m3u", key }),
    );

  if (taken()) throw alreadySaved();
  const status = password ? await authenticate(accountOf(entry, password), signal) : null;
  await serially(async () => {
    if (!registryLoaded) throw registryUnavailable();

    if (signal?.aborted) return;
    const now = registry.subscriptions.find((each) => each.id === id);

    if (!now) throw new AppFailure({ kind: "no-subscription" });

    if (taken()) throw alreadySaved();
    const before = currentSource(id);
    // A playlist's link and its fingerprint change together: should the registry refuse the new
    // fingerprint, the link it had goes back to the Keychain. Once the registry has it, the new
    // link stays, whatever fails after.
    const previous = now.kind === "m3u" && before ? secrets.get(before) : undefined;
    let written = false;
    let committed = false;

    if (password) {
      await fenceDownloads(id);
      await clearSaved(id);
    }

    try {
      if (password) {
        await keychainSecrets.write(id, password);
        written = true;
      }

      const name = nameOf(change.name);
      const named = name === undefined || name === now.name ? now : { ...now, name };

      const next =
        password && named.kind === "m3u" && key !== null
          ? { ...named, server: new URL(password).origin, key }
          : named;

      if (next !== now) {
        commit({
          ...registry,
          subscriptions: registry.subscriptions.map((each) => (each === now ? next : each)),
        });
        committed = true;
        syncRoster();
      }

      if (password && status) signIn(next, password, status);
    } catch (cause) {
      if (written && !committed && previous)
        await keychainSecrets.write(id, previous).catch(() => undefined);

      if (password) await recoverLogin(id, before).catch(() => undefined);
      throw cause;
    }
  });
}

/**
 * Removes a subscription: what plays from it stops, and its login and lists go. What plays from
 * another, or a downloaded copy, plays on. Its favourites, watchlist, history and progress stay
 * for when the account is added again, unless `keepHistory` is false. Removing the last personal
 * provider returns to Connect only when Demo is not listed either.
 *
 * Its downloads are fenced first, then the registry is written, with the history to delete when
 * it goes too; a refused fence or write rejects with nothing changed, and the subscription stays
 * in the roster. From then on the removal stands, whatever fails after. A history not all deleted rejects the promise, and each
 * launch deletes the rest until it is gone. A password the Keychain didn't remove is removed at
 * the next launch.
 */
export function remove(id: string, { keepHistory }: { keepHistory: boolean }): Promise<void> {
  return serially(async () => {
    if (!registryLoaded) throw registryUnavailable();
    const entry = registry.subscriptions.find((each) => each.id === id);

    if (!entry) return;
    await fenceDownloads(id);
    commit(withoutSubscription(registry, entry, keepHistory));
    dropSource(id);
    // After any write of them under way. What the disk refuses goes at the next launch, or before
    // the account added again takes the id back.
    const forgetting = guide.forget(id);
    void dropSaved(id, forgetting);
    // A request waiting to play, such as a series' resume, lapses; with none left, so does Watch,
    // unless it shows a downloaded copy, which needs no subscription.
    const { phase } = playbackState.get();
    const from = phase.kind === "idle" ? undefined : phase.item.subscriptionId;

    if (from === id || (entriesOf().length === 0 && from !== null)) stop();
    else request();
    // The roster without it ends its unfinished downloads (downloads.ts); finished copies stay.
    syncRoster();
    noteAction("playlist_removed");
    // The committed removal stands on failure. Re-add cannot reuse its cache until erase works.
    await forgetting;
    await keychainSecrets
      .remove(id)
      .then(() =>
        commit({ ...registry, pendingSecrets: withoutPending(registry.pendingSecrets, id) }),
      )
      .catch(() => undefined);

    if (!keepHistory) return eraseHistory(id);

    try {
      writeState((state) => forgotten(state, id, false));
    } catch {
      // Only an older build reads which subscription it was.
    }
  });
}

/**
 * state.json without `id`: no longer an older build's subscription; with `erase`, its channels
 * and version picks gone with it.
 */
function forgotten(state: SavedState, id: string, erase: boolean): SavedState {
  const original = state.subscription?.id === id;

  return {
    ...(erase ? withoutVersions(state, id) : state),
    subscription: original ? null : state.subscription,
    ...defined({
      recent: erase ? (original ? [] : state.recent) : undefined,
      recentChannels: erase
        ? (state.recentChannels ?? []).filter((key) => !key.startsWith(`${id}:`))
        : undefined,
    }),
  };
}

/**
 * Deletes the history of a subscription removed with it: its recent channels, watchlist, channels
 * of custom lists, downloaded subtitles, guide mappings, viewing record and quality picks, each
 * whatever another fails, then clears `erasing`.
 * Rejects when one isn't deleted, leaving it there for the next launch to try again.
 */
async function eraseHistory(id: string): Promise<void> {
  const erased = await Promise.allSettled([
    Promise.resolve().then(() => writeState((state) => forgotten(state, id, true))),
    Promise.resolve().then(() => eraseWatchlist(id)),
    Promise.resolve().then(() => eraseListMembers(id)),
    Promise.resolve().then(() => eraseSubtitles(id)),
    guides.erase(id),
    eraseViewing(id),
    Promise.resolve().then(() => {
      if (!forgetChannelPicks(id)) throw new Error("Channel picks kept.");
    }),
  ]);

  const failed = erased.find((each) => each.status === "rejected");

  if (failed) throw failed.reason;
  commit({ ...registry, erasing: withoutPending(registry.erasing, id) });
}

/** The last channel chosen to watch while a channel played: another one changes the channel. */
let chosen: string | null = null;

/** How long a start that went out early reads its playlist before it uses the loaded address. */
const REREAD_MS = 10_000;

/**
 * Whether a playlist's host gave no answer, or one that passes: a server's error, or asked too
 * often (429). Any other status says something of the playlist, or of who asks for it.
 */
const unanswered = (cause: unknown) =>
  cause instanceof AppFailure &&
  ((cause.error.kind === "provider-error" &&
    (cause.error.status >= 500 || cause.error.status === 429)) ||
    (cause.error.kind === "unreachable" && cause.error.detail !== NOT_A_PLAYLIST));

/**
 * A live channel's stream. A playlist's is its loaded list's while that address didn't fail; then
 * the playlist is read again, at most once in a `start`, however many streams it goes through. One
 * that may have failed only for going out early has its one more try at the loaded address when
 * that read got no answer; what it did answer stands. The channels it then has show in place of
 * those before, so a channel that is for adults by now is refused as any other. `next` are the
 * streams the start would go on to after this one.
 */
async function liveStreamOf(
  subscriptionId: string,
  id: string,
  next: readonly string[],
  start: LiveStart,
  signal: AbortSignal,
): Promise<LiveStream> {
  const source = sourceOf(subscriptionId);
  const { provider } = source;

  if (!provider.currentLiveStream) return provider.liveStream(id, signal);

  if (start.list === "unused" || start.list === "listed") {
    const listed = provider.currentLiveStream(id);

    if (listed) {
      start.list = "listed";

      return listed;
    }
  }

  if (start.list !== "read" && start.list !== "reread") {
    const limit = start.list === "failed" && start.early ? AbortSignal.timeout(REREAD_MS) : null;

    start.list = start.list === "failed" ? "reread" : "read";

    try {
      showChannels(
        subscriptionId,
        source,
        await provider.liveCatalogue(limit ? AbortSignal.any([signal, limit]) : signal),
      );
    } catch (cause) {
      // With no address left to go on with, the start ends saying why the playlist can't be read.
      if (!next.some((each) => provider.currentLiveStream?.(each))) start.list = "read";
      const listed = limit && !signal.aborted ? provider.currentLiveStream(id) : undefined;

      if (!listed || !(limit?.aborted || unanswered(cause))) throw cause;

      // Out of time says nothing to end with: then the stream's own failure stands.
      if (cause instanceof AppFailure) start.unread = cause.error;

      return listed;
    }
  }

  const stream = provider.currentLiveStream(id);

  // Refused since the start read it, or no longer listed.
  if (!stream)
    throw (
      provider.currentLiveRefusal?.() ??
      new AppFailure({ kind: "channel-not-found", channelId: id })
    );

  return stream;
}

/**
 * Core chooses up to three streams for Automatic, or only the explicit or accepted pick. With
 * `past`, the streams are the channel's whose catch-up keeps that window, each asked for its
 * recording; one that no longer keeps it when it opens, or a channel with none, fails with
 * `catch-up`, saying why, and never plays the channel live instead.
 */
function livePlan(channel: Channel, asked?: string, past?: ArchiveWindow): Plan | null {
  const permittedIn = (list: LiveCatalogue | null | undefined) => {
    if (channel.adult) return false;

    if (!list) return true;
    const adult = adultIn(list.categories);

    return !list.channels.some(
      (row) => adult(row) && channel.variants.some((variant) => variant.id === row.id),
    );
  };

  const shown = () => {
    const member = members().find((each) => each.entry.id === channel.subscriptionId);

    return member && shownOf(member.live);
  };

  // The list that shows and the one the addresses come from, which reading a playlist's movies
  // and series can make newer.
  const permitted = () =>
    [
      ...new Set([
        shown(),
        currentSource(channel.subscriptionId)?.provider.currentLiveCatalogue?.(),
      ]),
    ].every(permittedIn);

  if (!permittedIn(shown())) return null;
  const picks = channelPicks(channel.subscriptionId);
  const { liveQuality } = getMediaPreferences();
  let kept: Channel = channel;

  if (past) {
    try {
      kept = { ...channel, variants: archiveVariants(channel, past, Date.now()) };
    } catch (cause) {
      const refused = async () => {
        throw cause;
      };

      return {
        kind: "live",
        candidates: [{ variantId: channel.id, open: refused }],
        explicit: true,
      };
    }
  }

  // The accepted pick is kept under the channel's id, so it is found among all its streams, and
  // plays where it keeps the window too.
  const accepted = chosenVariant(channel, picks);
  const pick = asked ?? (accepted && kept.variants.includes(accepted) ? accepted.id : undefined);

  const [first, ...rest] = streamsToPlay(kept, { liveQuality, channelVariants: picks }, pick).map(
    (variant, at, all) => ({
      variantId: variant.id,
      quality: variant.quality,
      atHand: () => {
        const provider = currentSource(channel.subscriptionId)?.provider;

        return (
          !past &&
          provider !== undefined &&
          (!provider.currentLiveStream || provider.currentLiveStream(variant.id) !== undefined)
        );
      },
      open: async (signal: AbortSignal, start: LiveStart) => {
        if (!permitted())
          throw new AppFailure({ kind: "channel-not-found", channelId: channel.id });
        const { provider } = sourceOf(channel.subscriptionId);

        // Still kept as it opens, or a failure that says why not.
        if (past) archiveVariants({ ...channel, variants: [variant] }, past, Date.now());

        const stream = past
          ? await provider.archiveStream(variant.id, past, signal)
          : {
              ...(await liveStreamOf(
                channel.subscriptionId,
                variant.id,
                all.slice(at + 1).map(({ id }) => id),
                start,
                signal,
              )),
              start: undefined,
            };

        if (!permitted())
          throw new AppFailure({ kind: "channel-not-found", channelId: channel.id });

        return {
          admit: () => {
            if (!permitted())
              throw new AppFailure({ kind: "channel-not-found", channelId: channel.id });
          },
          url: stream.url,
          container: stream.format === "hls" ? "m3u8" : "ts",
          ...defined({ headers: stream.headers, start: stream.start }),
        };
      },
    }),
  );

  return first
    ? {
        kind: "live",
        candidates: [first, ...rest],
        explicit: pick !== undefined,
      }
    : null;
}

/**
 * Plays one channel from its own provider, using the accepted global quality and channel pick:
 * live, or with `programme`, that programme from its start out of the channel's catch-up, a
 * recording with a length that is never live.
 */
export function playChannel(
  channel: Channel,
  place: string,
  options: {
    watch: boolean;
    variantId?: string;
    programme?: Pick<Programme, "start" | "stop" | "title">;
  },
) {
  const { programme, ...rest } = options;
  const past = programme && { start: programme.start, end: programme.stop };
  const plan = livePlan(channel, options.variantId, past);

  if (!plan) return;
  const { subscriptionId } = channel;

  if (programme) {
    void play(
      {
        id: channel.key,
        subscriptionId,
        title: programme.title,
        place: channel.title,
        live: false,
        past: { start: programme.start, stop: programme.stop },
        next: false,
        versions: false,
      },
      plan,
      { ...rest, login: loginOf(subscriptionId) },
    );

    return;
  }

  if (options.watch) {
    const { phase } = playbackState.get();
    const watching = phase.kind !== "idle" && phase.item.live;

    if (watching && chosen !== null && chosen !== channel.key) noteAction("channel_changed");
    chosen = channel.key;
  }

  rememberChannel(
    channel.key,
    channel.variants.map((variant) => ownedKey({ subscriptionId, id: variant.id })),
  );
  void play(
    {
      id: channel.key,
      subscriptionId,
      title: channel.title,
      place,
      live: true,
      next: false,
      versions: false,
    },
    plan,
    { ...options, login: loginOf(subscriptionId) },
  );
}

export interface QualityChoice {
  readonly variantId: string | null;
  readonly quality: Quality | null;
  readonly name: string;
  readonly saved: boolean;
  readonly playing: boolean;
}

/** A menu snapshot: accepted checkmark and actually playing row are separate facts. */
export function channelQuality(channel: Channel): readonly QualityChoice[] {
  const picked = chosenVariant(channel, channelPicks(channel.subscriptionId));
  const live = liveStream();
  const playing = live?.channel === channel.key ? live.playing : null;

  return [
    { variantId: null, quality: null, name: "Automatic", saved: picked === null, playing: false },
    ...channel.variants.map((variant) => ({
      variantId: variant.id,
      quality: variant.quality,
      name: variant.name,
      saved: picked?.id === variant.id,
      playing: playing === variant.id,
    })),
  ];
}

/** Save first. A refused proposal leaves both the accepted pick and the current Choice alone. */
export function chooseChannelQuality(
  channel: Channel,
  place: string,
  variantId: string | null,
): boolean {
  if (!updateChannelPick(channel, variantId)) return false;
  playChannel(channel, place, { watch: true });

  return true;
}

// Every subscription's channels together. Each subscription's part (library.ts) is kept, with the
// catalogue it came from, while that catalogue shows: another's arrival, a new label, a failure or
// a removal joins the kept parts at once. A catalogue that lands is worked out in short tasks,
// one at a time, while the channels shown before stay; a first one counts as loading. Work for a
// catalogue the roster no longer shows, reloaded, replaced or removed meanwhile, is dropped.

/** Parts by subscription id: only those whose channels show. */
const parts = new Map<string, { readonly catalogue: LiveCatalogue; readonly part: Part }>();

/** The parts last joined and the library they make. */
let joined: { readonly parts: readonly Labelled[]; readonly library: Library } | null = null;

/** Whether `work` is running. */
let working = false;

/** Each subscription whose channels show, with the last of them that loaded. */
const liveSources = (all = members()): LiveSource[] =>
  all.flatMap((member) => {
    const listed = shownOf(member.live);

    return listed
      ? [{ subscriptionId: member.entry.id, label: member.label, catalogue: listed }]
      : [];
  });

/** Whether the roster still shows `source`'s catalogue for its subscription. */
const shows = (source: LiveSource) =>
  liveSources().some(
    (each) => each.subscriptionId === source.subscriptionId && each.catalogue === source.catalogue,
  );

/** `sources` as parts to join: each one's kept part, or `fresh` for the one it was worked out for. */
const labelled = (sources: readonly LiveSource[], fresh?: Part): Labelled[] =>
  sources.flatMap(({ subscriptionId, label }) => {
    const part = fresh?.subscriptionId === subscriptionId ? fresh : parts.get(subscriptionId)?.part;

    return part ? [{ label, part }] : [];
  });

function libraryOf(shown: readonly Labelled[]): Library {
  const same =
    joined !== null &&
    joined.parts.length === shown.length &&
    joined.parts.every(
      (each, at) => each.part === shown[at]?.part && each.label === shown[at]?.label,
    );

  if (joined && same) return joined.library;
  const library = combine(shown);
  joined = { parts: shown, library };

  return library;
}

/** Whether the channels that show are worked out of every subscription's list that shows. */
export const channelsWorkedOut = () =>
  liveSources().every((source) => parts.get(source.subscriptionId)?.catalogue === source.catalogue);

/** Shows the channels from the parts there are, and works out those still to come. */
function publish() {
  if (roster.get().kind !== "ready") return;
  recheckPlayback();
  const all = members();
  const sources = liveSources(all);

  for (const source of sources) {
    const before = parts.get(source.subscriptionId);

    if (!before || before.catalogue === source.catalogue) continue;
    const wasAdult = adultIn(before.catalogue.categories);

    const permitted = new Set(
      before.catalogue.channels.filter((row) => !wasAdult(row)).map((row) => row.id),
    );

    const isAdult = adultIn(source.catalogue.categories);

    if (source.catalogue.channels.some((row) => permitted.has(row.id) && isAdult(row))) {
      parts.delete(source.subscriptionId);
    }
  }

  for (const id of parts.keys()) {
    if (!sources.some((source) => source.subscriptionId === id)) parts.delete(id);
  }

  const pending = sources.some(
    (source) => parts.get(source.subscriptionId)?.catalogue !== source.catalogue,
  );

  const shown = labelled(sources);

  if (shown.length === 0) joined = null;
  const failing = all.filter((member) => member.live.kind === "failed" || member.needsSecret);
  const loading = pending || all.some((member) => member.live.kind === "loading");
  const [first] = failing;
  const library = shown.length > 0 ? libraryOf(shown) : null;
  catalogue.set(
    library
      ? { kind: "ready", library, failing }
      : loading || !first
        ? { kind: "loading" }
        : {
            kind: "failed",
            member: first,
            error:
              first.live.kind === "failed"
                ? first.live.error
                : { kind: "needs-secret", subscriptionId: first.entry.id },
          },
  );
  // The favourites show by the channels that show: the same library, kept while a list reloads
  // or fails, and none while no subscription's channels show.
  setViewingChannels(library?.byKey ?? NO_CHANNELS);

  if (pending) void work();
}

const NO_CHANNELS: ReadonlyMap<string, Channel> = new Map();

/** Works out each catalogue that has no part yet, one after another, then shows it joined. */
async function work() {
  if (working) return;
  working = true;

  try {
    for (;;) {
      const source = liveSources().find(
        (each) => parts.get(each.subscriptionId)?.catalogue !== each.catalogue,
      );

      if (!source) return;
      const wanted = () => shows(source);
      const part = await inTasks(partSteps(source), wanted);

      if (!part) continue;
      const shown = labelled(liveSources(), part);
      const library = await inTasks(combineSteps(shown), wanted);

      // Checked again: an answer may have changed the roster since the last slice.
      if (!library || !wanted()) continue;
      parts.set(source.subscriptionId, { catalogue: source.catalogue, part });
      guide.setPart(part);
      // Shown as joined unless the roster changed meanwhile; `libraryOf` joins it again then.
      joined = { parts: shown, library };
      publish();
    }
  } finally {
    working = false;
  }
}

roster.subscribe(publish);
