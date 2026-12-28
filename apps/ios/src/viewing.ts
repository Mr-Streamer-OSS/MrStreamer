import { AppFailure } from "@mrstreamer/contracts/errors";
import type { Json } from "@mrstreamer/contracts/json";
import { lazy } from "@mrstreamer/contracts/lazy";
import type { LiveChannel } from "@mrstreamer/contracts/library";
import {
  RawTitleRef,
  type Title,
  type TitleDetails,
  type TitleRef,
} from "@mrstreamer/contracts/ondemand";
import type { FileRead } from "@mrstreamer/contracts/persisted-file";
import { ownedKey, type OwnedId } from "@mrstreamer/contracts/subscription";
import type {
  EpisodeMark,
  FavouriteOrder,
  SeriesViewing,
  TitleFilter,
  TitleProgress,
  Viewing,
} from "@mrstreamer/contracts/viewing";
import { defined } from "@mrstreamer/core/defined";
import { failedWith, Failed } from "@mrstreamer/core/failure";
import { seriesEpisodeSeasons } from "@mrstreamer/core/ondemand/details";
import { seriesIdentity } from "@mrstreamer/core/viewing/marks";
import { memoryViewingStore, type ViewingSnapshot } from "@mrstreamer/core/viewing/memory-store";
import {
  LegacyViewing,
  ViewingAccount,
  ViewingChannels,
  ViewingRecord,
  ViewingSeries,
  ViewingStore,
  type EpisodeRef,
} from "@mrstreamer/core/viewing/service";
import { type as arkType } from "arktype";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import {
  isJsonObject,
  isNewerVersion,
  readJsonResult,
  writeJson,
  type StorageFailure,
  type StorageStatus,
} from "./files.ts";
import { store, useStore } from "./store.ts";
import {
  favouriteOf,
  membershipFile,
  readMembership,
  reconcile,
  sameMembership,
  type Membership,
  type ReadMembership,
} from "./viewing-membership.ts";

// Favourite channels, how far movies and episodes got, the episodes marked by hand and Continue
// watching: core's viewing record service, the desktop's own rules, over core's in-memory store,
// whose snapshot is kept in viewing.json in Documents and written whole after every change. Each
// saved subscription has a record of its own, under its id (private beta 2's one already did):
// account.ts says which are saved and which channels Live shows, and erases one's record when it
// is removed with its history. Live channels watched lately stay in storage.ts.
//
// A favourite keeps the provider's stream ids of its channel. Beside the record, the same file
// keeps which of a provider's stream ids were seen together in one channel
// (`favouriteMembership`, viewing-membership.ts), so a favourite stays one favourite while its
// provider lists some of its qualities and not others, after a relaunch too: starred, unstarred
// and moved whole, by the channel that lists them now, or under its lowest stream while none
// does. Every write of the record writes that memory with it, as the catalogue stood then, and
// only once the file took both does the app go by it. A catalogue that groups those ids otherwise
// is written too, as it shows; one the file refuses is kept until the next write. A field another
// build wrote, or one this build can't trust, is written back as it is, and favourites then go by
// the channels listed now alone, until a provider's history is deleted: as this build can't tell
// which part was that provider's, that write drops all of it. Starring, unstarring and reordering
// are decided and written before their promise is answered, so the screens' checks of a moment
// before still hold. An unreadable, malformed or newer viewing.json is kept untouched on disk,
// refuses writes and reloads cleanly when retried in the same process.

const FILE = "viewing.json";

const TitleRowSchema = lazy(() =>
  arkType({
    title: RawTitleRef(),
    position: "number",
    duration: "number",
    finished: "boolean",
    at: "number",
    since: "number",
    hidden: "boolean",
    removedAt: "number | null",
  }),
);

const EpisodeTitleSchema = lazy(() =>
  arkType({
    kind: "'episode'",
    id: "string",
    seriesId: "string",
    season: "number",
    episode: "number",
  }),
);

const StoredMarkSchema = lazy(() =>
  arkType({
    series: "string",
    title: EpisodeTitleSchema(),
    season: "number",
    episode: "number",
    watched: "boolean",
    at: "number",
    revision: "number",
  }),
);

const SeriesListingSchema = lazy(() =>
  arkType({
    number: "number",
    episodes: "number[]",
    "files?": "string[]",
  }).array(),
);

const MarkUndoSchema = lazy(() =>
  arkType({
    revision: "number",
    prior: StoredMarkSchema().or("null"),
    "priors?": StoredMarkSchema().array(),
    hidden: "boolean",
  }),
);

const SeriesMarksSchema = lazy(() =>
  arkType({
    marks: StoredMarkSchema().array(),
    versions: "string[]",
    listing: SeriesListingSchema(),
    hidden: "boolean",
    leftAt: "number | null",
    undo: MarkUndoSchema().or("null"),
    changed: "number",
  }),
);

const FilmMarkBaseSchema = lazy(() =>
  arkType({
    title: { kind: "'movie'", id: "string" },
    watched: "boolean",
    at: "number",
    revision: "number",
  }),
);

const StoredFilmMarkSchema = lazy(() =>
  FilmMarkBaseSchema().and({
    undo: arkType({ prior: FilmMarkBaseSchema().or("null") }).or("null"),
  }),
);

const MovieMarkedEventSchema = lazy(() =>
  arkType({
    type: "'movie-marked'",
    title: { kind: "'movie'", id: "string" },
    watched: "boolean",
  }),
);

const EpisodesMarkedEventSchema = lazy(() =>
  arkType({
    type: "'episodes-marked'",
    series: "string",
    titles: EpisodeTitleSchema().array(),
    watched: "boolean",
    versions: "string[]",
    listing: SeriesListingSchema(),
  }),
);

const ReceiptEventSchema = lazy(() =>
  arkType({
    account: "string",
    sequence: "number",
    event: MovieMarkedEventSchema().or(EpisodesMarkedEventSchema()),
  }),
);

const AccountEnvelope = lazy(() =>
  arkType({
    state: { favourites: "string[]", recent: "string[]" },
    sequence: "number",
    placed: {
      favourites: arkType.Record("string", "number"),
      recent: arkType.Record("string", "number"),
    },
    rows: TitleRowSchema().array(),
    removals: arkType.Record("string", "number"),
    series: arkType.Record("string", SeriesMarksSchema()),
    "films?": arkType.Record("string", StoredFilmMarkSchema()),
  }),
);

const ViewingEnvelope = lazy(() =>
  arkType({
    version: "1",
    sequence: "number",
    receipts: "string[]",
    "receiptEvents?": arkType.Record("string", ReceiptEventSchema().array()),
    imported: "boolean",
    accounts: arkType.Record("string", AccountEnvelope()),
  }),
);

interface DecodedViewing {
  readonly snapshot: ViewingSnapshot;
  readonly kept: ReadMembership;
}

function validRecordMaps(raw: Record<string, Json | undefined>): boolean {
  const accounts = raw["accounts"];

  if (!accounts || !isJsonObject(accounts)) return false;

  if (raw["receiptEvents"] !== undefined && !isJsonObject(raw["receiptEvents"])) return false;

  for (const account of Object.values(accounts)) {
    if (!account || !isJsonObject(account)) return false;
    const placed = account["placed"];

    if (!placed || !isJsonObject(placed)) return false;

    if (!placed["favourites"] || !isJsonObject(placed["favourites"])) return false;

    if (!placed["recent"] || !isJsonObject(placed["recent"])) return false;

    if (!account["removals"] || !isJsonObject(account["removals"])) return false;

    if (!account["series"] || !isJsonObject(account["series"])) return false;

    if (account["films"] !== undefined && !isJsonObject(account["films"])) return false;
  }

  return true;
}

function decodeViewing(
  raw: Json,
): Exclude<FileRead<DecodedViewing, StorageFailure>, { readonly kind: "missing" }> {
  if (!isJsonObject(raw)) return { kind: "unreadable", error: "unreadable" };

  if (isNewerVersion(raw)) return { kind: "newer", error: "newer" };

  if (!validRecordMaps(raw)) return { kind: "unreadable", error: "unreadable" };
  const parsed = ViewingEnvelope()(raw);

  if (parsed instanceof arkType.errors) return { kind: "unreadable", error: "unreadable" };

  return {
    kind: "read",
    value: {
      snapshot: raw as ViewingSnapshot,
      kept: readMembership("favouriteMembership" in raw ? raw.favouriteMembership : undefined),
    },
  };
}

/** The saved subscriptions' ids, in their order; set by account.ts. */
let owners: readonly string[] = [];

/**
 * The channels Live shows, by the `ownedKey` of each channel and of each of its streams; set by
 * account.ts. A subscription whose channels don't show has none here.
 */
let channels: ReadonlyMap<string, LiveChannel> = new Map();

/** What the lists hold of a series, for which episodes it has; set by titles.ts. */
export interface ViewingCatalogue {
  /**
   * The series a version belongs to in the lists, once they show for its subscription; none when
   * its subscription's titles aren't listed. Rejects when the lists don't come in time.
   */
  readonly series: (version: OwnedId) => Promise<Title | undefined>;
  /** Its episodes as its provider lists them, once the provider answered. TMDB isn't asked. */
  readonly details: (title: Title) => Promise<TitleDetails>;
}

let catalogue: ViewingCatalogue = {
  series: async () => undefined,
  details: () => Promise.reject(new AppFailure({ kind: "no-subscription" })),
};

const viewing = store<Viewing | null>(null);
const status = store<StorageStatus>({ kind: "ready" });

/** The record as it stands; null before it was first read, on read failure, or without a subscription. */
export const useViewing = () => useStore(viewing);

/** The record as the screens have it, for handlers outside React. */
export const currentViewing = () => viewing.get();

/** Whether viewing.json read cleanly or failed and is keeping existing disk data untouched. */
export const useViewingStatus = () => useStore(status);

/** The same, for owners outside React. */
export const viewingStatus = () => status.get();

/** Whether favourites may go by the memory: none read, or one this build reads. */
let remembers = true;

/**
 * The memory this build can't read, written back as it is, until a provider's history is erased:
 * that write leaves it out, as it can't tell what of it was that provider's.
 */
let carried: Json | undefined = undefined;

/** Set while a provider's history is erased, for that write alone. */
let erasing = false;

/** The record as the file holds it: what was read, then each snapshot written. */
let base: ViewingSnapshot | null = null;

/**
 * Whether the last written record has this account, before an erase drops carried memory.
 * Fails closed when viewing.json could not be read so cleanup does not skip erasure.
 */
export const viewingHolds = (subscriptionId: string): boolean =>
  status.get().kind !== "ready" || (base !== null && Object.hasOwn(base.accounts, subscriptionId));

/**
 * Which stream ids were seen together: what the file holds, and any grouping the catalogue
 * showed since that the file refused, until a write takes it. Never what a refused change of the
 * record would have made it.
 */
let membership: Membership = {};

const viewingUnavailable = (reason: StorageFailure) =>
  new AppFailure({
    kind: "unexpected",
    detail:
      reason === "newer"
        ? "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed."
        : "Your viewing history couldn't be read. Nothing was changed.",
  });

/** Each account's favourites as `snapshot` holds them: its own stream ids. */
const favouritesIn = (snapshot: ViewingSnapshot) =>
  new Map(Object.entries(snapshot.accounts).map(([key, each]) => [key, each.state.favourites]));

/** The whole file for `snapshot` with the memory `next`, or the field read where it is carried. */
const fileOf = (snapshot: ViewingSnapshot, next: Membership) => ({
  ...snapshot,
  favouriteMembership: remembers ? membershipFile(next) : erasing ? undefined : carried,
});

/**
 * Writes the record's snapshot with the memory as it follows from it and the channels shown now,
 * as one file. Only once the file took it do both stand; else it throws, and the store undoes
 * the change.
 */
function save(next: ViewingSnapshot) {
  const current = status.get();

  if (current.kind !== "ready") throw viewingUnavailable(current.reason);
  const after = remembers ? reconcile(membership, favouritesIn(next), channels) : membership;
  writeJson(FILE, fileOf(next, after));
  base = next;
  membership = after;

  if (erasing) carried = undefined;
}

/**
 * Takes in how the channels shown now group the favourites' streams, and writes it beside the
 * record as last written. A write the file refuses keeps it in memory for the next one.
 */
function observe() {
  if (status.get().kind !== "ready" || !remembers || !base) return;
  const after = reconcile(membership, favouritesIn(base), channels);

  if (sameMembership(after, membership)) return;
  membership = after;

  try {
    writeJson(FILE, fileOf(base, after));
  } catch {
    // Kept until the next write of the record, which writes it too.
  }
}

/** Which favourite a subscription's stream ids are, by the memory and the channels shown now. */
const favourite = (subscriptionId: string) =>
  Effect.sync(() => favouriteOf(subscriptionId, membership[subscriptionId] ?? [], channels));

function buildRuntime(snapshot: ViewingSnapshot | null, hasMemory: boolean) {
  const layer = ViewingRecord.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.sync(ViewingStore, () => memoryViewingStore({ snapshot, save })),
        Layer.succeed(ViewingAccount, {
          // The record key is the subscription's id, which comes back when an account is added
          // again, so nothing is ever rekeyed.
          owners: Effect.sync(() =>
            owners.map((subscriptionId) => ({
              subscriptionId,
              key: subscriptionId,
              original: false,
            })),
          ),
        }),
        // Read when the record is: the channels shown then, so favourites show by them.
        Layer.succeed(ViewingChannels, {
          lookup: (subscriptionId) =>
            Effect.sync(() => {
              const shown = channels;

              return (id: string) => shown.get(ownedKey({ subscriptionId, id }));
            }),
          ...defined({ favourite: hasMemory ? favourite : undefined }),
        }),
        Layer.succeed(ViewingSeries, {
          identity: (series) =>
            Effect.tryPromise({
              try: async () => seriesIdentity(series, await catalogue.series(series)),
              catch: failedWith,
            }),
          seasons: (series) =>
            Effect.tryPromise({
              try: async () => {
                const title = await catalogue.series(series);

                if (!title) throw new AppFailure({ kind: "title-not-found", titleId: series.id });
                const found = await catalogue.details({ ...title, ...series });

                return found.kind === "series" ? seriesEpisodeSeasons(found) : [];
              },
              catch: failedWith,
            }),
        }),
        Layer.succeed(LegacyViewing, { take: Effect.succeed(null), drop: Effect.void }),
      ),
    ),
  );

  const built = ManagedRuntime.make(layer);
  // Built now, in one go, so a favourite's change, which runs in one go, never finds it half built.
  const initExit = built.runSyncExit(Effect.void);

  if (Exit.isFailure(initExit)) throw Cause.squash(initExit.cause);

  return built;
}

let runtime: ReturnType<typeof buildRuntime> | null = null;

function failViewing(reason: StorageFailure): StorageStatus {
  remembers = true;
  carried = undefined;
  base = null;
  membership = {};
  runtime = null;
  const failed: StorageStatus = { kind: "failed", reason };
  status.set(failed);
  viewing.set(null);

  return failed;
}

function loadViewing(): StorageStatus {
  const result = readJsonResult(FILE, decodeViewing, () => "unreadable" as const);

  if (result.kind === "unreadable" || result.kind === "newer") return failViewing(result.kind);

  try {
    if (result.kind === "missing") {
      remembers = true;
      carried = undefined;
      base = null;
      membership = {};
      runtime = buildRuntime(null, true);
    } else {
      const { snapshot, kept } = result.value;
      remembers = kept.kind !== "kept";
      carried = kept.kind === "kept" ? kept.value : undefined;
      base = snapshot;
      membership = kept.kind === "read" ? kept.membership : {};
      runtime = buildRuntime(snapshot, remembers);
    }
  } catch {
    return failViewing("unreadable");
  }

  const ready: StorageStatus = { kind: "ready" };
  status.set(ready);

  return ready;
}

loadViewing();

function recoverViewing(): { readonly recovered: boolean; readonly refreshed: Promise<void> } {
  if (runtime) return { recovered: true, refreshed: Promise.resolve() };
  const next = loadViewing();

  if (next.kind !== "ready" || !runtime) {
    return { recovered: false, refreshed: Promise.resolve() };
  }

  observe();
  generation++;

  return { recovered: true, refreshed: refresh().catch(() => undefined) };
}

function ensureReady(): ReturnType<typeof buildRuntime> {
  if (runtime) return runtime;
  const { recovered } = recoverViewing();

  if (recovered && runtime) return runtime;
  const current = status.get();
  throw viewingUnavailable(current.kind === "failed" ? current.reason : "unreadable");
}

type Call<A> = (record: ViewingRecord["Service"]) => Effect.Effect<A, Failed>;

const withRecord = <A>(call: Call<A>) =>
  Effect.gen(function* () {
    return yield* call(yield* ViewingRecord);
  });

/** What a call of the record ended with, or the `AppFailure` for the error it failed with. */
function outcome<A>(exit: Exit.Exit<A, Failed>): A {
  if (Exit.isSuccess(exit)) return exit.value;
  const cause = Cause.squash(exit.cause);
  throw cause instanceof Failed ? new AppFailure(cause.error) : cause;
}

/** Runs a call of the record; rejects with an `AppFailure` for the error it failed with. */
async function run<A>(call: Call<A>) {
  return outcome(await ensureReady().runPromiseExit(withRecord(call)));
}

/**
 * Rises whenever the saved subscriptions or the channels shown change: a read made before then is
 * dropped, as the read that change starts follows it.
 */
let generation = 0;

/** Reads the record again for the screens. */
async function refresh() {
  const asked = generation;

  if (owners.length === 0 || !runtime) return viewing.set(null);
  const read = outcome(await runtime.runPromiseExit(withRecord((record) => record.state)));

  if (asked === generation) viewing.set(read);
}

/** Retries reading viewing.json after a read failure; loads and publishes saved data once readable. */
export async function retryViewing(): Promise<boolean> {
  if (status.get().kind === "ready") return true;
  const { recovered, refreshed } = recoverViewing();

  if (!recovered) return false;
  await refreshed;

  return true;
}

const changes = new Set<Promise<unknown>>();

/** Waits for changes already begun, kept or refused. Later changes have their own owner checks. */
export const viewingChangesSettled = (): Promise<void> =>
  Promise.allSettled([...changes]).then(() => undefined);

/** Every asynchronous change is tracked before returning, through the screens' refresh. */
function change<A>(call: (record: ViewingRecord["Service"]) => Effect.Effect<A, Failed>) {
  return trackChange(
    run(call).then(async (result) => {
      await refresh();

      return result;
    }),
  );
}

function trackChange<A>(changing: Promise<A>): Promise<A> {
  changes.add(changing);
  void changing.then(
    () => changes.delete(changing),
    () => changes.delete(changing),
  );

  return changing;
}

const commandId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** The saved subscriptions, whose records the screens read together. */
export function setViewingOwners(ids: readonly string[]) {
  if (ids.length === owners.length && ids.every((id, at) => id === owners[at])) return;
  owners = ids;
  generation++;
  void refresh().catch(() => undefined);
}

/**
 * The channels Live shows, by the `ownedKey` of each channel and stream (`Library.byKey`), or
 * none while none show. The favourites are read again by them: a refresh that lists a channel's
 * streams otherwise, or no longer lists it, shows in them at once.
 */
export function setViewingChannels(byKey: ReadonlyMap<string, LiveChannel>) {
  if (byKey === channels) return;
  channels = byKey;
  // Before the record is read again, so the read goes by the grouping just seen.
  observe();
  generation++;
  void refresh().catch(() => undefined);
}

/** titles.ts says what the lists hold, once, as it loads. */
export function serveViewing(lists: ViewingCatalogue) {
  catalogue = lists;
}

/**
 * Erases what a removed subscription recorded, when its history goes with it, in one write,
 * which also drops a memory of the favourites this build can't read. Rejects, with nothing
 * changed, when the file won't take it.
 */
export async function eraseViewing(subscriptionId: string): Promise<void> {
  const ready = ensureReady();
  erasing = true;

  try {
    outcome(ready.runSyncExit(withRecord((record) => record.erase(subscriptionId))));
  } finally {
    erasing = false;
  }

  await refresh();
}

/**
 * A favourite's change, decided and written at the call, in the same turn as what the caller
 * checked before it: the file holds it before the promise is awaited. Rejects, with nothing
 * changed, when the record refuses it or the file won't take it; resolves once the screens read it.
 */
async function changeNow(call: Call<unknown>): Promise<void> {
  const ready = ensureReady();
  outcome(ready.runSyncExit(withRecord(call)));
  await refresh();
}

/**
 * Stars a channel, with every stream of it the favourites know, or unstars it, whichever
 * subscription it is from. Nothing plays. Rejects with nothing changed when viewing.json won't
 * take it.
 */
export function setFavourite(channel: OwnedId, favourite: boolean): Promise<void> {
  const { subscriptionId, id } = channel;

  return changeNow((record) => record.setFavourite(commandId(), { subscriptionId, id }, favourite));
}

/**
 * Puts the favourites in `order`. The ones it leaves out, those no list shows now or of a provider
 * that needs its password, keep their places. Rejects with `favourites-changed`, and nothing
 * changed, when the favourites no longer show as `order.original`, and with nothing changed when
 * viewing.json won't take it.
 */
export function reorderFavourites(order: FavouriteOrder): Promise<void> {
  return changeNow((record) => record.reorderFavourites(commandId(), order));
}

/** Saves how far a movie or episode played, in a play begun at `since`. */
export function recordProgress(title: TitleRef, position: number, duration: number, since: number) {
  return change((record) =>
    record.recordProgress(commandId(), title, position, duration, since),
  ).then(() => undefined);
}

/** Takes a movie or series out of Continue watching, every version of it. */
export function removeFromContinue(title: Title) {
  const versions = title.versions.map(({ subscriptionId: owner, id }) => ({
    subscriptionId: owner,
    id,
  }));

  const filter: TitleFilter = title.kind === "movie" ? { movies: versions } : { series: versions };

  return change((record) => record.removeFromContinue(commandId(), filter)).then(() => undefined);
}

/** A play watched a series to its end with nothing left to go on with. */
export function finishSeries(series: readonly OwnedId[], since: number) {
  return change((record) => record.finishSeries(commandId(), series, since)).then(() => undefined);
}

/** How far the given titles got. */
export function progressOf(filter: TitleFilter): Promise<readonly TitleProgress[]> {
  return run((record) => record.progress(filter));
}

/** How the episodes of a series version stand: progress, marks and the mark Undo takes back. */
export function seriesViewing(series: OwnedId): Promise<SeriesViewing> {
  return run((record) => record.episodes(series));
}

/** Marks an episode watched or unwatched by hand. */
export function markEpisode(episode: EpisodeRef, watched: boolean): Promise<EpisodeMark | null> {
  return change((record) => record.markEpisode(commandId(), episode, watched));
}

/** Takes back a series' latest mark, while it still can be. */
export function undoMark(series: OwnedId, revision: number) {
  return change((record) => record.undoMark(commandId(), series, revision));
}

/** Keeps the record's view of a series in line with its details as just read. */
export function relist(series: OwnedId, title: Title) {
  return trackChange(
    catalogue
      .details({ ...title, ...series })
      .then((found) =>
        found.kind === "series"
          ? change((record) => record.relist(commandId(), series, seriesEpisodeSeasons(found)))
          : undefined,
      ),
  );
}
