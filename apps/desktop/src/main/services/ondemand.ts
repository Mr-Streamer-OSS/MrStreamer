import { episodeStates } from "@mrstreamer/core/viewing/episodes";
import { STARTED_SECONDS } from "@mrstreamer/core/viewing/titles";
import { AdmittedKids } from "./profile-policy.ts";
import { ArkErrors } from "arktype";
import { workerResults } from "../ondemand/protocol.ts";
import { listedFileKey } from "@mrstreamer/core/ondemand/files";
// Movies and series: the catalogue lives in a worker thread (see ../ondemand/catalogue-worker.ts),
// details come from the provider and TMDB when a title opens, and for a followed series after a
// refresh changed its list entry (`listedEpisodes`, see series-follows.ts), never otherwise,
// TMDB's episodes when their season opens, and playback asks here which file to stream. A title's
// details don't wait for TMDB: what it says joins them once it arrives, and `detailsChanged`
// says so. A title, version or episode a call names says which subscription lists it, and one of a
// subscription that isn't saved finds nothing. The lists are those of every saved subscription
// that has movies and series, shown as one catalogue: an unmapped playlist adds none.
// Each subscription's lists are fetched, kept and reported on their own, so one that can't be
// reached keeps what it loaded and holds no other back.
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { AppFailure, type AppError } from "@mrstreamer/contracts/errors";
import type {
  CollectionId,
  CollectionPage,
  CollectionRow,
  CollectionSort,
  CollectionTile,
  Episode,
  EpisodeDetails,
  MetadataProgress,
  OnDemandStatus,
  OnDemandUpdate,
  LinkedTitles,
  RelatedLink,
  RelatedTitles,
  HomeRecommendation,
  HomeSeed,
  RowTab,
  Season,
  Title,
  TitleDetails,
  TitleKind,
  TitleListsStatus,
  TitleMatches,
  TitleRef,
} from "@mrstreamer/contracts/ondemand";
import { ownedKey } from "@mrstreamer/contracts/subscription";
import { hasTitles, type OwnedId } from "@mrstreamer/contracts/subscription";
import type { WatchlistPage } from "@mrstreamer/contracts/watchlist";
import { diagnosed } from "@mrstreamer/core/diagnostics";
import { Failed, failedWith } from "@mrstreamer/core/failure";
import { currentLanguage, t } from "@mrstreamer/core/i18n";
import { TMDB_EXPIRE_MS, TMDB_REFRESH_MS } from "@mrstreamer/core/metadata/policy";
import {
  tmdb,
  GENRES,
  TmdbError,
  type EpisodeAbout,
  type TitleAbout,
  type TmdbTitles,
} from "@mrstreamer/core/metadata/tmdb";
import { movieDetails, seasonEpisodes, seriesDetails } from "@mrstreamer/core/ondemand/details";
import { DEFAULT_TITLE_LANGUAGE } from "@mrstreamer/core/ondemand/languages";
import { episodeName, titleName } from "@mrstreamer/core/ondemand/names";
import { ViewingRecord } from "@mrstreamer/core/viewing/service";
import { qualityHint } from "@mrstreamer/core/ondemand/filters";
import type { FilterOptions, TitleFilters } from "@mrstreamer/contracts/title-filters";
import type { SavedTitle, TitleFacts } from "@mrstreamer/core/ondemand/watchlist";
import type { ProviderDetails } from "@mrstreamer/core/provider";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type {
  CatalogueOwner,
  FilterQuery,
  KnownFile,
  SavedQuery,
  WatchedFile,
  WorkerCalls,
  WorkerEvent,
  WorkerMethod,
  WorkerReply,
  WorkerSetup,
  WorkerStatus,
} from "../ondemand/protocol.ts";
import { DetailCache, type ProviderDetailKey, type DetailKey } from "../platform/detail-cache.ts";
import { VerifiedFiles, type VerifiedFile } from "../platform/verified-files.ts";
import {
  Settings,
  viewingPreferences,
  AdmittedSettings,
  profileChanged,
  stillAdmitted,
  admittedSettings,
  admissionCurrent,
} from "./preferences.ts";
import {
  Subscriptions,
  sameSource,
  type SavedSubscription,
  type Source,
  type PlaylistRefresh,
} from "./subscription.ts";
import { defined } from "@mrstreamer/core/defined";

/** Provider details retained in memory; freshness still requires the current catalogue and age. */
const DETAILS_KEPT = 200;
const DAY = 24 * 60 * 60 * 1000;

interface Timed<A> {
  readonly at: number;
  readonly value: A;
}

interface Flight<A, E = never> {
  readonly source: Source;
  readonly token: object;
  readonly fiber: Fiber.Fiber<A, E>;
}

/** Future timestamps are due after a clock correction, just like expired records. */
function younger(at: number, now: number, age: number): boolean {
  return Number.isFinite(at) && at <= now && now - at < age;
}

/** How many seasons TMDB described stay in memory, each in one language. */
const SEASONS_KEPT = 100;

/** How long TMDB gets to describe a title, or a season; the provider's details stand after that. */
const ABOUT_TIMEOUT_MS = 4000;

/** How many people's and franchises' titles TMDB listed stay in memory, each in one language. */
const LINKED_KEPT = 50;

/** How long TMDB gets to list a person's or franchise's titles: one larger answer. */
const LINKED_TIMEOUT_MS = 8000;

/** Search results a Movies or Series page shows; a longer list needs more words. */
const SEARCH_PAGE = 300;

/**
 * How long after a failed first fetch a list asked for fails with it rather than fetching again.
 * Every list the UI shows asks again when the status changes, and the failure changes it.
 */
const RETRY_AFTER_MS = 60_000;

/** How many subscriptions' lists are fetched at a time. */
const FETCHES_AT_ONCE = 2;

/** How long a worker that is stopping gets to write what it still holds. */
const STOP_WITHIN_MS = 2000;

/** A subscription whose lists aren't loaded. */
const NOTHING: WorkerStatus = { movies: 0, series: 0, fetchedAt: null };

export interface OnDemandDeps {
  readonly dataDir: string;
  readonly userAgent: string;
  /** Starts the catalogue worker: the bundled one in the app, the source file in tests. */
  readonly worker: (setup: WorkerSetup) => Worker;
  /** The app's TMDB key, built in; the viewer's own, from the settings, comes first. */
  readonly tmdbKey: string | null;
  /** ISO 3166-1 country whose streaming services to follow: "NL". */
  readonly region: string;
  /** Another TMDB API, for tests. */
  readonly tmdbApi?: string;
}

/** Which page of which collection. */
export interface CollectionQuery {
  readonly kind: TitleKind;
  readonly id: CollectionId;
  readonly sort?: CollectionSort | undefined;
  readonly offset: number;
  readonly limit: number;
  readonly filters?: TitleFilters;
}

/** Where a movie or episode streams from. Contains the login, so it stays in the main process. */
export interface TitleFile {
  readonly url: string;
  readonly container: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** The login the address was made under: `SavedSubscription.revision`. */
  readonly revision: number;
  /** The cached provider row this exact file was resolved from. */
  readonly listingKey: string;
  /**
   * An episode's pictures as its details show them, of what finding its file read and TMDB's kept
   * season: running it asks and awaits nothing. One that TMDB may have another of is null.
   */
  readonly artwork?: Effect.Effect<{
    readonly poster: string | null;
    readonly wide: string | null;
  }>;
  /**
   * An episode's series, of what finding its file read, so queuing it needn't read that again;
   * a movie has none. Nothing is worked out or asked of TMDB until one of these runs.
   */
  readonly series?: {
    /** The series' details, with what TMDB has said of it by the time this runs. */
    readonly details: Effect.Effect<TitleDetails>;
    /** The episode's season with TMDB's details, asked for as `season` does. */
    readonly season: Effect.Effect<readonly EpisodeDetails[], Failed>;
  };
}

export class OnDemand extends Context.Service<
  OnDemand,
  {
    readonly status: Effect.Effect<OnDemandStatus, Failed>;
    /**
     * Current exact-file identity for subtitle search, or null once the catalogue no longer lists
     * that file as `listingKey`. Reads the loaded lists and the details kept from opening the
     * title. An episode's still listed series is asked of the provider again, once, after its
     * lists were refreshed or its details were no longer kept: the same listing keeps its
     * identity, another one or no answer gives null.
     */
    subtitleQuery(
      title: TitleRef,
      listingKey: string,
    ): Effect.Effect<
      {
        readonly tmdbId: string | null;
        readonly title: string;
        readonly year: number | null;
        readonly season?: number;
        readonly episode?: number;
      } | null,
      Failed
    >;
    /**
     * Fetches a subscription's two lists. Concurrent calls for one subscription share a fetch,
     * and a few subscriptions fetch at a time. Lists that arrive after the subscription's login
     * changed are dropped: it fails, and those from before stay. A supplied playlist snapshot
     * waits for an earlier refresh to finish, so its lists are accepted separately.
     */
    refresh(
      subscriptionId: string,
      playlist?: PlaylistRefresh,
    ): Effect.Effect<OnDemandStatus, Failed>;
    /**
     * Whether a subscription's lists should be fetched again: missing, or older than `maxAge`.
     * Never for an unmapped playlist, which has Live TV only.
     */
    isStale(subscriptionId: string, maxAge: Duration.Input): Effect.Effect<boolean, Failed>;
    search(
      query: string,
    ): Effect.Effect<
      { readonly movies: readonly Title[]; readonly series: readonly Title[] },
      Failed
    >;
    /** Movies or series matching `query`: the best SEARCH_PAGE, and how many match. */
    searchKind(
      kind: TitleKind,
      query: string,
      filters?: TitleFilters,
    ): Effect.Effect<TitleMatches, Failed>;
    filterOptions(kind: TitleKind): Effect.Effect<FilterOptions, Failed>;
    /**
     * A version's details, for when the viewer opens it: the provider's, with TMDB's once it has
     * answered. They come as soon as the provider answers; `detailsChanged` says when TMDB's
     * arrive later. Fails with `no-subscription` when the version's subscription isn't saved.
     */
    details(kind: TitleKind, version: OwnedId): Effect.Effect<TitleDetails, Failed>;
    /** Related titles from lists already in memory. Never opens another library or file. */
    related(kind: TitleKind, version: OwnedId): Effect.Effect<RelatedTitles, Failed>;
    /**
     * A person's or franchise's titles in the lists, as `LinkedTitles` says. Asks TMDB once per
     * link and language, keeping its answer as long as a title's details; a failed answer fails
     * with what to do, unless one is still kept, and isn't kept itself.
     */
    linked(link: RelatedLink): Effect.Effect<LinkedTitles, Failed>;
    recommendations(
      seeds: readonly HomeSeed[],
    ): Effect.Effect<readonly HomeRecommendation[], Failed>;
    /**
     * The episodes of season `season` of a series version, for when the viewer opens it: the
     * provider's, with TMDB's details.
     */
    season(series: OwnedId, season: number): Effect.Effect<readonly EpisodeDetails[], Failed>;
    /**
     * A listed series version's episodes as its provider lists them for the current lists, in
     * their order, before display grouping merges files. Shared with details, so the provider is
     * asked at most once per accepted refresh. Never details kept from earlier lists: when the
     * provider can't answer, it fails.
     */
    listedEpisodes(
      series: OwnedId,
    ): Effect.Effect<readonly Pick<Episode, "id" | "season" | "number" | "title">[], Failed>;
    /**
     * Titles by any of their versions, from the lists alone. With `alone` each version makes a
     * title of its own, without the film's others.
     */
    titles(
      kind: TitleKind,
      versions: readonly OwnedId[],
      alone?: boolean,
    ): Effect.Effect<readonly Title[], Failed>;
    /** Trusted loaded catalogue currency; current is synchronous, including inside a transaction. */
    catalogueSnapshot(
      subscriptionIds: readonly string[],
    ): Effect.Effect<{ readonly current: Effect.Effect<void, Failed> }, Failed>;
    /** A tab's rows; For you starts with titles like `like`, a version of one watched lately. */
    rows(
      kind: TitleKind,
      tab: RowTab,
      like?: OwnedId,
    ): Effect.Effect<readonly CollectionRow[], Failed>;
    /** Genres or streaming services as tiles. */
    tiles(
      kind: TitleKind,
      of: "genres" | "services",
    ): Effect.Effect<readonly CollectionTile[], Failed>;
    /** One page of a collection; retention is an internal cache hint, separate from the renderer query. */
    collection(query: CollectionQuery, retention?: number): Effect.Effect<CollectionPage, Failed>;
    /**
     * A page of the watchlist that what `subscriptions` saved makes together: each entry with
     * the title it is in their lists now, without titles for adults unless the viewer shows them.
     * From the lists as they are: nothing is fetched, and a subscription without lists gives its
     * entries no title.
     */
    saved(
      subscriptions: readonly SavedSubscription[],
      query: SavedQuery,
    ): Effect.Effect<WatchlistPage, Failed>;
    /**
     * What the lists say now about the titles `entries`, saved by `of`, are: each once, as `of`
     * lists it; null while none of its lists are loaded. Asks the provider nothing.
     */
    savedFacts(
      subscriptions: readonly SavedSubscription[],
      of: SavedSubscription,
      entries: readonly SavedTitle[],
    ): Effect.Effect<readonly TitleFacts[] | null, Failed>;
    /** The file a movie or episode streams from, at the provider of the subscription it names. */
    file(title: TitleRef): Effect.Effect<TitleFile, Failed>;
    /** Forgets a subscription's lists and details, for when it goes. */
    forget(subscription: SavedSubscription): Effect.Effect<void>;
    /** Applies a changed TMDB key from the settings: the worker starts again with it. */
    readonly reconfigure: Effect.Effect<void>;
    /**
     * The status after every refresh, successful or not, and as TMDB's metadata arrives; marked
     * when a refresh kept lists that mark for adults a title they listed before without.
     */
    readonly changes: Stream.Stream<OnDemandUpdate>;
    /** TMDB's progress when only it moved, which leaves the lists as they were. */
    readonly progressChanges: Stream.Stream<OnDemandStatus["metadata"]>;
    /** A title whose details were given before TMDB's arrived, now that they have. */
    readonly detailsChanged: Stream.Stream<TitleKey>;
  }
>()("mrstreamer/OnDemand") {
  static readonly layer = (deps: OnDemandDeps) => Layer.effect(OnDemand, make(deps));
}

/** A movie or series version. */
interface TitleKey extends OwnedId {
  readonly kind: TitleKind;
}

/** Provider display plus the catalogue and source evidence under which it was renewed. */
interface Downloaded {
  readonly raw: ProviderDetails;
  readonly at: number;
  readonly catalogueStamp: string | undefined;
  /** A successful renewal against a legacy catalogue is current only within this service. */
  readonly renewed: boolean;
  readonly title: Title;
  readonly version: OwnedId;
  readonly sourceRevision: number;
}

function make(deps: OnDemandDeps) {
  return Effect.gen(function* () {
    const subscriptions = yield* Subscriptions;
    const settings = yield* Settings;
    const preferences = viewingPreferences(settings);
    const cache = yield* DetailCache;
    const verifiedFiles = yield* VerifiedFiles;

    /** The language whose versions titles show and play first. */
    const language = Effect.map(
      preferences,
      (preferences) => preferences.titleLanguage ?? DEFAULT_TITLE_LANGUAGE,
    );

    const updates = yield* PubSub.unbounded<OnDemandUpdate>();
    const progress = yield* PubSub.unbounded<OnDemandStatus["metadata"]>();
    const detailed = yield* PubSub.unbounded<TitleKey>();
    const scope = yield* Effect.scope;

    /** The TMDB key the worker runs with: the viewer's own, or the app's. */
    const keyOf = (preferences: { readonly tmdbKey?: string }) =>
      preferences.tmdbKey?.trim() || deps.tmdbKey;

    let tmdbKey = keyOf(yield* preferences);

    let metadataProgress: MetadataProgress = {
      known: 0,
      wanted: 0,
      refused: false,
      fetching: false,
    };

    // Bounded full-rule answers avoid repeating catalogue work and large IPC transfers.
    // Keys include captured policy and all local facts; worker content/lifetime changes clear them.
    const rulePages = new Map<string, WorkerCalls["collection"]["result"]>();
    let ruleCacheSize = 2;
    let ruleCurrency = 0;

    const clearRulePages = () => {
      ruleCurrency++;
      rulePages.clear();
    };

    // Acceptance and worker lifetime own currency, independently of wall-clock timestamps.
    let incarnation = {};
    let workerAvailable = false;

    const catalogues = new Map<
      string,
      {
        readonly pending: boolean;
        stamp?: string;
        loaded: boolean;
      }
    >();

    const invalidateWorker = () => {
      clearRulePages();
      incarnation = {};
      catalogues.clear();
    };

    const worker = yield* Effect.acquireRelease(
      Effect.sync(() =>
        workerClient(
          () =>
            deps.worker({
              metadataPath: join(deps.dataDir, "metadata.json.gz"),
              userAgent: deps.userAgent,
              tmdb: tmdbKey
                ? {
                    key: tmdbKey,
                    region: deps.region,
                    ...defined({ api: deps.tmdbApi || undefined }),
                  }
                : null,
            }),
          (event) => {
            if (event.content) clearRulePages();
            metadataProgress = event.status;
            // New content has the UI refetch what it shows, with the lists' status. Without, the
            // UI only takes TMDB's progress, and reads nothing again.
            Effect.runFork(event.content ? publishStatus : publishProgress);
          },
          (running) => {
            workerAvailable = running;

            if (!running) invalidateWorker();
          },
        ),
      ),
      (client) => Effect.promise(() => client.stop()),
    );

    /** Why each subscription's latest refresh failed, by its id, until one succeeds. */
    const failures = new Map<string, { readonly error: AppError; readonly at: number }>();

    /** Owns a refresh through acceptance, including the wait for a title-fetch slot. */
    const refreshing = new Map<
      string,
      {
        readonly source: Source;
        readonly token: object;
        readonly fiber: Fiber.Fiber<void, Failed>;
      }
    >();

    /** Counts restarts of the worker. */
    let generation = 0;
    const details = new Map<string, Downloaded>();
    const providerFlights = new Map<string, Flight<Downloaded, Failed>>();
    const abouts = new Map<string, Timed<TitleAbout | null>>();
    const asking = new Map<string, Flight<TitleAbout | null | undefined>>();
    const late = new Set<string>();
    const seasons = new Map<string, Timed<readonly EpisodeAbout[] | null>>();
    /** TMDB's titles of a person or franchise, by link and language; null where it has none. */
    const linkedAnswers = new Map<string, Timed<TmdbTitles | null>>();
    const linkedFlights = new Map<string, Fiber.Fiber<TmdbTitles | null, Failed>>();
    const seasonFlights = new Map<string, Flight<readonly EpisodeAbout[] | null | undefined>>();
    const reconfigured = new WeakSet<Fiber.Fiber<unknown, unknown>>();
    /** A forgotten source cannot start new work while Roster still holds its saved login. */
    const forgotten = new Set<string>();
    const currentSources = new Map<string, Source>();
    const sourceKey = (source: SavedSubscription) => JSON.stringify([source.id, source.revision]);

    const stands = (source: Source) =>
      Effect.map(
        subscriptions.stands(source),
        (saved) =>
          saved &&
          !forgotten.has(sourceKey(source)) &&
          sameSource(source, currentSources.get(source.id)),
      );

    const cancelSource = (id: string) =>
      Effect.gen(function* () {
        const fibers: Fiber.Fiber<unknown, unknown>[] = [];

        for (const flights of [providerFlights, asking, seasonFlights]) {
          for (const [key, flight] of flights)
            if (flight.source.id === id) {
              flights.delete(key);
              late.delete(key);
              fibers.push(flight.fiber);
            }
        }

        yield* Fiber.interruptAll(fibers);
      });

    const useSource = (source: Source) =>
      Effect.gen(function* () {
        if (forgotten.has(sourceKey(source)) || !(yield* subscriptions.stands(source)))
          return yield* switched;
        const previous = currentSources.get(source.id);

        if (
          previous &&
          (!sameSource(source, previous) || previous.importRevision !== source.importRevision)
        )
          catalogues.delete(source.id);

        currentSources.set(source.id, source);

        if (previous && !sameSource(source, previous)) {
          for (const [key, entry] of details)
            if (entry.version.subscriptionId === source.id) details.delete(key);
          yield* cancelSource(source.id);
        }

        if (!(yield* stands(source))) return yield* switched;
      });

    /** Fork only the operation in the service scope. Interrupting join detaches its caller. */
    const shared = <A, E>(
      flights: Map<string, Flight<A, E>>,
      key: string,
      source: Source,
      work: Effect.Effect<A, E>,
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (!(yield* stands(source))) return yield* switched;
          const kept = flights.get(key);

          if (kept) return kept.fiber;
          const token = {};

          const fiber = yield* Effect.forkIn(
            restore(work).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (flights.get(key)?.token === token) {
                    flights.delete(key);
                    late.delete(key);
                  }
                }),
              ),
            ),
            scope,
          );

          flights.set(key, { source, token, fiber });

          return fiber;
        }),
      );

    /** Only a key change permits metadata fallback. A caller's cancellation detaches its wait. */
    const joinFlight = <A, E>(
      fiber: Fiber.Fiber<A, E>,
      source: Source,
      fallback?: Effect.Effect<A>,
    ): Effect.Effect<A, E | Failed> =>
      Fiber.await(fiber).pipe(
        Effect.flatMap((exit) =>
          Effect.gen(function* () {
            if (Exit.isSuccess(exit)) return exit.value;
            const cause = exit.cause;

            if (!Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause);
            const saved = yield* subscriptions.saved;

            if (forgotten.has(sourceKey(source)) || !saved.some((each) => each.id === source.id))
              return yield* noSubscription;

            if (fallback && reconfigured.has(fiber) && (yield* stands(source)))
              return yield* fallback;

            return yield* switched;
          }),
        ),
      );

    const read = (key: DetailKey) => cache.read(key).pipe(Effect.orElseSucceed(() => null));

    const providerKey = (
      source: SavedSubscription,
      kind: TitleKind,
      id: string,
    ): ProviderDetailKey => ({
      kind: "provider",
      account: source.key,
      subscriptionId: source.id,
      sourceStamp: source.fileRevision,
      ...defined({ importRevision: source.importRevision || undefined }),
      titleKind: kind,
      id,
    });

    const detailKey = (source: SavedSubscription, kind: TitleKind, id: string) =>
      JSON.stringify(providerKey(source, kind, id));

    const fetchOne = (yield* Semaphore.make(FETCHES_AT_ONCE)).withPermits(1);
    const noSubscription = new Failed({ error: { kind: "no-subscription" } });

    const call = <M extends WorkerMethod>(method: M, args: WorkerCalls[M]["args"]) =>
      Effect.gen(function* () {
        const changesCatalogue =
          method === "refresh" || method === "finishRefresh" || method === "forget";

        if (changesCatalogue) clearRulePages();
        const admitted = yield* Effect.serviceOption(AdmittedSettings);
        const policy = yield* Effect.serviceOption(AdmittedKids);
        // Only owner-scoped reads carry this selection; storage and household work use the full catalogue.
        const approved = policy._tag === "Some" ? policy.value.approved : null;
        let selected = args;

        if (approved !== null && "owners" in args) {
          selected = {
            ...args,
            owners: args.owners.map((owner) => {
              const ids = (kind: "movie" | "series") =>
                approved.flatMap((item) =>
                  item.kind === kind &&
                  "subscriptionId" in item &&
                  item.subscriptionId === owner.subscriptionId
                    ? [item.id]
                    : [],
                );

              return { ...owner, approved: { movies: ids("movie"), series: ids("series") } };
            }),
          };
        }

        return yield* Effect.tryPromise({
          try: () => {
            // Source facts can finish after a switch. Keep the original admission, and refuse
            // it at the worker entry rather than run it with the new viewer's configuration.
            if (!admissionCurrent(admitted)) throw profileChanged;

            return worker.call(method, selected);
          },
          catch: failedWith,
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              // Concurrent reads begun while acceptance was in flight cannot survive its completion.
              if (changesCatalogue) clearRulePages();
            }),
          ),
        );
      });

    const rulePage = (args: WorkerCalls["collection"]["args"]) =>
      Effect.gen(function* () {
        if (args.limit !== Number.MAX_SAFE_INTEGER) return yield* call("collection", args);
        const admitted = yield* Effect.serviceOption(AdmittedSettings);
        const kids = yield* Effect.serviceOption(AdmittedKids);

        if (!admissionCurrent(admitted)) return yield* profileChanged;
        const currency = ruleCurrency;

        const key = JSON.stringify([
          admitted._tag === "Some" ? admitted.value.owner : null,
          kids._tag === "Some" ? kids.value.approved : null,
          (yield* preferences).adultTitles ?? false,
          args,
        ]);

        const capacity = ruleCacheSize;

        while (rulePages.size > capacity) rulePages.delete(rulePages.keys().next().value!);
        const kept = rulePages.get(key);

        if (kept) {
          keep(rulePages, key, kept, capacity);

          return kept;
        }

        const page = yield* call("collection", args);

        if (currency === ruleCurrency) {
          keep(rulePages, key, page, capacity);
        }

        return page;
      });

    /** Whose lists a call to the worker is about. */
    const ownerOf = ({ id, key, dir, importRevision }: SavedSubscription): CatalogueOwner => ({
      subscriptionId: id,
      key,
      dir,
      ...defined({ importRevision: importRevision || undefined }),
    });

    /** The saved subscriptions with movies and series, in their order: Xtream and explicitly mapped playlists. */
    const listed = Effect.map(subscriptions.saved, (saved) =>
      saved.filter((source) => hasTitles(source) && !forgotten.has(sourceKey(source))),
    );

    /**
     * Each of those with what the worker holds of its lists, telling the worker whether the
     * viewer shows titles for adults. Refuses a viewer whose admission ended.
     */
    const held = Effect.gen(function* () {
      const saved = yield* listed;

      if (saved.length === 0) return [];
      const selected = yield* admittedSettings(settings);
      const adults = (yield* selected.get).adultTitles ?? false;
      const worked = yield* call("status", { owners: saved.map(ownerOf), adults });

      return saved.map((subscription, at) => ({ subscription, worked: worked[at] ?? NOTHING }));
    });

    const statusOf = (subscriptionId: string, worked: WorkerStatus): TitleListsStatus => ({
      subscriptionId,
      movies: worked.movies,
      series: worked.series,
      fetchedAt: worked.fetchedAt,
      ...defined({ importRevision: worked.importRevision || undefined }),
      failure: failures.get(subscriptionId)?.error ?? null,
    });

    const stampOf = (source: SavedSubscription) =>
      Effect.gen(function* () {
        const adults = (yield* preferences).adultTitles ?? false;
        const [status] = yield* call("status", { owners: [ownerOf(source)], adults });

        return status?.importRevision === source.importRevision
          ? status?.catalogueStamp
          : undefined;
      });

    const catalogueSnapshot = (subscriptionIds: readonly string[]) =>
      Effect.gen(function* () {
        const sources = yield* Effect.forEach([...new Set(subscriptionIds)], (id) =>
          Effect.gen(function* () {
            const source = yield* subscriptions.sourceOf(id);
            yield* useSource(source);

            return source;
          }),
        );

        const lifetime = incarnation;

        const tokens = sources.map((source) => {
          let token = catalogues.get(source.id);

          if (!token) {
            token = { pending: false, loaded: false };
            catalogues.set(source.id, token);
          }

          return token;
        });

        const valid = () =>
          incarnation === lifetime &&
          sources.every(
            (source, index) =>
              subscriptions.standsNow(source) &&
              !forgotten.has(sourceKey(source)) &&
              catalogues.get(source.id) === tokens[index] &&
              !tokens[index]?.pending,
          );

        if (!valid()) return yield* switched;
        // Status loads retained disk data too. A failed refresh before acceptance leaves it valid.
        const adults = (yield* preferences).adultTitles ?? false;
        const statuses = yield* call("status", { owners: sources.map(ownerOf), adults });

        if (!valid()) return yield* switched;

        for (const [index, source] of sources.entries()) {
          const status = statuses[index];
          const token = tokens[index]!;

          // Lists that never loaded give nothing to trust yet; nothing about them changed.
          if (!token.loaded && (!status || status.fetchedAt === null)) return yield* notLoaded;

          if (
            !status ||
            status.fetchedAt === null ||
            status.importRevision !== source.importRevision ||
            (token.loaded && token.stamp !== status.catalogueStamp)
          )
            return yield* switched;

          // Unstamped legacy data is still bound to this source token and worker incarnation.
          if (!token.loaded) {
            // Concurrent initial reads share currency; only acceptance or lifetime changes replace it.
            token.loaded = true;

            if (status.catalogueStamp !== undefined) token.stamp = status.catalogueStamp;
          }
        }

        const current = Effect.suspend(() => (valid() && workerAvailable ? Effect.void : switched));
        yield* current;

        return { current };
      });

    /** Reads the lists' status, then refuses a viewer whose admission ended during the read. */
    const status = Effect.gen(function* () {
      const policy = yield* Effect.serviceOption(AdmittedKids);

      const found = yield* held.pipe(
        // A worker that doesn't answer says nothing of the lists: they count as not loaded.
        Effect.catchTag("Failed", () =>
          Effect.map(listed, (saved) =>
            saved.map((subscription) => ({ subscription, worked: NOTHING })),
          ),
        ),
      );

      // Even a read that counts unavailable lists as not loaded must refuse an ended admission.
      yield* stillAdmitted;

      return {
        lists: found.map(({ subscription, worked }) => statusOf(subscription.id, worked)),
        metadata: !tmdbKey
          ? null
          : policy._tag === "Some" && policy.value.approved !== null
            ? { known: 0, wanted: 0, refused: false, fetching: false }
            : metadataProgress,
      } satisfies OnDemandStatus;
    });

    /**
     * Publishes household status; the window re-reads it under fresh viewer admission. `marked`
     * follows lists that mark a title they listed for adults. Acceptance can outlive its viewer.
     */
    const publish = (marked: boolean) =>
      Effect.flatMap(status, (current) =>
        PubSub.publish(updates, marked ? { ...current, markedForAdults: true } : current),
      ).pipe(
        Effect.updateContext((context: Context.Context<never>) =>
          Context.omit(AdmittedSettings, AdmittedKids)(context),
        ),
        // Household publication has no admission to refuse; keep its infallible contract.
        Effect.orDie,
      );

    const publishStatus = publish(false);

    /** Tells the UI TMDB's progress alone, with no word from the worker about the lists. */
    const publishProgress = Effect.suspend(() =>
      PubSub.publish(progress, tmdbKey ? metadataProgress : null),
    );

    /** Fetches `source`'s lists, and tells the UI how it ended. */
    const fetchAndStore = (source: Source, playlist?: PlaylistRefresh) =>
      Effect.gen(function* () {
        // A refresh cut short by restarting the worker, as for a new key, isn't a failure to show.
        const started = generation;
        const { revision, account } = source;
        const owner = { ...ownerOf(source), revision };
        /**
         * Whether the login the lists were asked under is still the saved one. What the provider
         * answered under one that isn't, lists or a refusal, is neither kept nor told.
         */
        const stillSaved = stands(source);

        // The worker fetches the lists and sets them aside; it keeps them only once told to.
        const fetched = Effect.gen(function* () {
          const catalogue = playlist
            ? (yield* playlist.read).catalogue
            : source.kind === "m3u"
              ? yield* Effect.tryPromise({
                  try: (signal) => source.provider.onDemandCatalogue(signal),
                  catch: failedWith,
                })
              : undefined;

          yield* call("refresh", { ...owner, account, ...defined({ catalogue }) });
          const keep = yield* stillSaved;
          // Invalidate BEFORE dispatch: the worker can accept while its reply is still held.
          const acceptance = { pending: true, loaded: false };
          const lifetime = incarnation;

          if (keep) catalogues.set(source.id, acceptance);

          const finished = yield* call("finishRefresh", { ...owner, keep }).pipe(
            // A refusal before dispatch or the worker's own failed answer settles acceptance; a
            // stopped worker already replaced this lifetime. Unloaded currency has the next
            // checkpoint take the worker's status. An interrupted call may still accept: it stays pending.
            Effect.tapError(() =>
              Effect.sync(() => {
                if (incarnation === lifetime && catalogues.get(source.id) === acceptance)
                  catalogues.set(source.id, { pending: false, loaded: false });
              }),
            ),
          );

          if (!keep) return yield* switched;

          if (
            incarnation === lifetime &&
            catalogues.get(source.id) === acceptance &&
            subscriptions.standsNow(source) &&
            finished.fetchedAt !== null &&
            finished.importRevision === source.importRevision
          )
            catalogues.set(source.id, {
              pending: false,
              loaded: true,
              ...defined({ stamp: finished.catalogueStamp }),
            });

          return finished.markedForAdults === true;
        });

        yield* fetched.pipe(
          fetchOne,
          diagnosed("titles"),
          Effect.tap((marked) =>
            Effect.gen(function* () {
              failures.delete(source.id);
              yield* publish(marked);
            }),
          ),
          Effect.tapError((failed) =>
            Effect.gen(function* () {
              // A viewer's ended admission refuses that viewer; the lists didn't fail.
              if (failed === profileChanged || started !== generation || !(yield* stillSaved))
                return;
              failures.set(source.id, { error: failed.error, at: Date.now() });
              yield* publishStatus;
            }),
          ),
        );
      });

    /** Queries join the active refresh; a distinct supplied snapshot waits for its own acceptance. */
    const refreshOf = (source: Source, playlist?: PlaylistRefresh): Effect.Effect<void, Failed> =>
      Effect.gen(function* () {
        yield* useSource(source);
        const under = refreshing.get(source.id);

        if (playlist && under && sameSource(source, under.source)) {
          yield* Fiber.await(under.fiber);

          if (!(yield* stands(source))) return yield* switched;

          return yield* refreshOf(source, playlist);
        }

        let running = under && sameSource(source, under.source) ? under : null;

        if (!running) {
          const token = {};

          const fiber = yield* Effect.forkIn(
            fetchAndStore(source, playlist).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (refreshing.get(source.id)?.token === token) refreshing.delete(source.id);
                }),
              ),
            ),
            scope,
          );

          running = { source, token, fiber };
          refreshing.set(source.id, running);
        }

        return yield* joinFlight(running.fiber, source);
      });

    /**
     * The subscriptions whose lists make the catalogue, once there is something of it to show. A
     * subscription without lists yet fetches its own beside what shows, and the lists say when
     * it is in. With nothing to show at all, browsing waits for the first fetch that succeeds
     * and fails with what went wrong when none does; one that failed a moment ago fails with that rather
     * than asking again. Exact-title reads wait only for their requested subscriptions' initial lists.
     */
    const owners = (read: true | ReadonlySet<string>) =>
      Effect.gen(function* () {
        if ((yield* subscriptions.saved).length === 0) return yield* noSubscription;
        const found = yield* held;
        const all = found.map(({ subscription }) => ownerOf(subscription));
        const sources = new Map((yield* subscriptions.sources).map((each) => [each.id, each]));

        const missing = found.flatMap(({ subscription, worked }) =>
          worked.fetchedAt === null ? [subscription] : [],
        );

        // Refresh asks the provider again whenever the viewer does.
        const due = missing.flatMap((subscription) => {
          const failed = failures.get(subscription.id);
          const source = sources.get(subscription.id);

          return source &&
            (refreshing.has(source.id) || !(failed && Date.now() - failed.at < RETRY_AFTER_MS))
            ? [source]
            : [];
        });

        const browsing = read === true;

        if (missing.length < found.length) {
          for (const source of due) {
            // One that failed waits for its own refresh, or the next start.
            if (!failures.has(source.id))
              yield* Effect.forkIn(Effect.ignore(refreshOf(source)), scope);
          }

          if (!browsing) {
            yield* Effect.forEach(
              due.filter(
                (source) =>
                  read.has(source.id) && (!failures.has(source.id) || refreshing.has(source.id)),
              ),
              (source) => refreshOf(source).pipe(Effect.ignore),
              { concurrency: "unbounded" },
            );

            for (const source of due.filter((source) => read.has(source.id)))
              if (!(yield* stands(source))) return yield* switched;
          }

          return all;
        }

        if (missing.length === 0) return all;

        if (browsing && due.length > 0) {
          // Race only the callers joining service-owned refreshes. Losing a wait must not cancel
          // that provider's fetch: it can still join the catalogue and publish its own status.
          const failed = yield* Effect.raceAll(due.map((source) => refreshOf(source))).pipe(
            Effect.match({ onFailure: (cause) => cause, onSuccess: () => null }),
          );

          if (failed) return yield* failed;

          return all;
        }

        if (!browsing) {
          for (const source of due) yield* Effect.forkIn(Effect.ignore(refreshOf(source)), scope);

          if (!missing.some((subscription) => read.has(subscription.id))) return all;
        }

        const waiting = browsing ? due : due.filter((source) => read.has(source.id));

        const failed = yield* Effect.forEach(
          waiting,
          (source) =>
            Effect.match(refreshOf(source), { onFailure: (cause) => cause, onSuccess: () => null }),
          { concurrency: "unbounded" },
        );

        for (const source of waiting) if (!(yield* stands(source))) return yield* switched;

        if (failed.includes(null)) return all;

        const first = browsing
          ? missing[0]
          : missing.find((subscription) => read.has(subscription.id));

        return yield* failed.find((each) => each !== null) ??
          new Failed({
            error: (first && failures.get(first.id)?.error) ?? {
              kind: "needs-secret",
              subscriptionId: first?.id ?? "",
            },
          });
      });

    /** Runs a call on the catalogue in the viewer's language, once it has something to show. */
    const loaded = <A>(
      run: (owners: readonly CatalogueOwner[], language: string) => Effect.Effect<A, Failed>,
      read: true | ReadonlySet<string>,
    ) =>
      Effect.gen(function* () {
        const made = yield* owners(read);

        return yield* run(made, yield* language);
      });

    const aboutKey = (kind: TitleKind, id: string, viewer: string) =>
      JSON.stringify([kind, id, viewer]);

    const validAbout = (key: string, now: number) => {
      const kept = abouts.get(key);

      return kept && younger(kept.at, now, kept.value === null ? DAY : TMDB_EXPIRE_MS)
        ? kept.value
        : null;
    };

    /** Disk hydration is lazy. A key change cancels work but leaves valid metadata readable. */
    const askAbout = (source: Source, ref: TitleKey, title: Title, viewer: string) =>
      Effect.gen(function* () {
        if (!title.tmdbId) return { value: null, flight: undefined };
        const key = aboutKey(ref.kind, title.tmdbId, viewer);
        let kept = abouts.get(key);

        if (!kept) {
          const disk = yield* read({
            kind: "about",
            titleKind: ref.kind,
            id: title.tmdbId,
            language: viewer,
          });

          if (disk?.kind === "about") {
            kept = disk;
            keep(abouts, key, disk, DETAILS_KEPT);
          }
        }

        const now = yield* Clock.currentTimeMillis;
        const value = validAbout(key, now);

        const personalKey = keyOf(yield* preferences);

        if (
          (kept &&
            younger(kept.at, now, kept.value === null ? DAY : TMDB_REFRESH_MS) &&
            // Details kept without TMDB's person ids are asked for again, so their people link.
            (kept.value === null || kept.value.directorCredits !== undefined)) ||
          !personalKey
        )
          return { value, flight: undefined };
        const flightKey = JSON.stringify([sourceKey(source), key]);
        const client = tmdb({ key: personalKey, ...defined({ api: deps.tmdbApi || undefined }) });

        const flight = yield* shared(
          asking,
          flightKey,
          source,
          Effect.gen(function* () {
            const answer = yield* Effect.tryPromise((signal) =>
              client
                .about(
                  ref.kind === "movie" ? "movie" : "tv",
                  title.tmdbId!,
                  viewer,
                  AbortSignal.any([signal, AbortSignal.timeout(ABOUT_TIMEOUT_MS)]),
                )
                .catch((cause: unknown) => {
                  if (cause instanceof TmdbError && cause.failure.kind === "missing") return null;
                  throw cause;
                }),
            ).pipe(Effect.orElseSucceed(() => undefined));

            if (answer === undefined || !(yield* stands(source))) return undefined;

            const record = {
              kind: "about",
              at: yield* Clock.currentTimeMillis,
              value: answer,
            } as const;

            keep(abouts, key, record, DETAILS_KEPT);

            yield* cache
              .remember(
                { kind: "about", titleKind: ref.kind, id: title.tmdbId!, language: viewer },
                record,
              )
              .pipe(Effect.ignore);

            if (late.has(flightKey) && answer) yield* PubSub.publish(detailed, ref);

            return answer;
          }),
        );

        return { value, flight, key, flightKey };
      });

    /** TMDB's titles of a person or franchise in `viewer`'s language; null when it has none. */
    const askLinked = (link: RelatedLink, viewer: string) =>
      Effect.gen(function* () {
        const personalKey = keyOf(yield* preferences);

        if (!personalKey)
          return yield* new Failed({
            error: {
              kind: "unexpected",
              detail: t("People and franchises need a TMDB key, in Settings."),
            },
          });
        const client = tmdb({ key: personalKey, ...defined({ api: deps.tmdbApi || undefined }) });

        return yield* Effect.tryPromise({
          try: (signal) => {
            const bounded = AbortSignal.any([signal, AbortSignal.timeout(LINKED_TIMEOUT_MS)]);

            return (
              link.kind === "person"
                ? client.person(link.id, viewer, bounded)
                : client.franchise(link.id, viewer, bounded)
            ).catch((cause: unknown) => {
              if (cause instanceof TmdbError && cause.failure.kind === "missing") return null;
              throw cause;
            });
          },
          catch: (cause) =>
            new Failed({
              error: {
                kind: "unexpected",
                detail:
                  cause instanceof TmdbError && cause.failure.kind === "refused"
                    ? t("TMDB refused the key. Check it in Settings.")
                    : t("TMDB didn't answer."),
              },
            }),
        });
      });

    const listedTitle = (source: SavedSubscription, kind: TitleKind, id: string) =>
      loaded(
        (owners, language) =>
          call("byIds", { owners, language, kind, versions: [{ subscriptionId: source.id, id }] }),
        new Set([source.id]),
      ).pipe(Effect.map(([title]) => title));

    const currentDetails = (
      source: SavedSubscription,
      kept: Downloaded,
      stamp: string | undefined,
      now: number,
    ) =>
      kept.sourceRevision === source.revision &&
      younger(kept.at, now, DAY) &&
      kept.catalogueStamp === stamp &&
      (stamp !== undefined || kept.renewed);

    /** Current evidence is separate from display fallback; a legacy disk record is never evidence. */
    const providerRead = (
      source: Source,
      kind: TitleKind,
      id: string,
      title: Title,
      fallback: boolean,
    ) =>
      Effect.gen(function* () {
        const key = detailKey(source, kind, id);
        const stamp = yield* stampOf(source);
        let kept = details.get(key);

        if (!kept || kept.sourceRevision !== source.revision) {
          const disk = yield* read(providerKey(source, kind, id));

          if (disk?.kind === "provider")
            kept = {
              raw: disk.value,
              at: disk.at,
              catalogueStamp: disk.catalogueStamp || undefined,
              renewed: false,
              sourceRevision: source.revision,
              title,
              version: { subscriptionId: source.id, id },
            };
          else kept = undefined;
        }

        const now = yield* Clock.currentTimeMillis;

        // An upgraded unstamped catalogue can cache display data too. Only currentDetails can
        // authorize files; after restart this display-only record still requires provider renewal.
        const legacyDisplay =
          fallback &&
          kept !== undefined &&
          stamp === undefined &&
          kept.catalogueStamp === undefined &&
          younger(kept.at, now, DAY);

        if (kept && (currentDetails(source, kept, stamp, now) || legacyDisplay)) {
          if (!(yield* stands(source))) return yield* switched;
          keep(details, key, { ...kept, title }, DETAILS_KEPT);

          return { ...kept, title };
        }

        const flightKey = JSON.stringify([key, source.revision, stamp ?? null]);

        const flight = yield* shared(
          providerFlights,
          flightKey,
          source,
          Effect.gen(function* () {
            const raw = yield* Effect.tryPromise({
              try: (signal) =>
                kind === "movie"
                  ? source.provider.movieDetails(id, signal)
                  : source.provider.seriesDetails(id, signal),
              catch: failedWith,
            }).pipe(diagnosed("details"));

            if (!(yield* stands(source))) return yield* switched;

            // A refresh during this request cannot bless an answer asked of the previous catalogue.
            // A source replaced as that was read switched, whatever the catalogue did.
            if ((yield* stampOf(source)) !== stamp || !(yield* listedTitle(source, kind, id)))
              return yield* (yield* stands(source)) ? overtaken : switched;

            const downloaded: Downloaded = {
              raw,
              at: yield* Clock.currentTimeMillis,
              catalogueStamp: stamp,
              renewed: true,
              title,
              version: { subscriptionId: source.id, id },
              sourceRevision: source.revision,
            };

            if (!(yield* stands(source))) return yield* switched;

            yield* cache
              .remember(providerKey(source, kind, id), {
                kind: "provider",
                at: downloaded.at,
                catalogueStamp: stamp ?? "",
                value: raw,
              })
              .pipe(Effect.ignore);

            if (!(yield* stands(source))) return yield* switched;
            keep(details, key, downloaded, DETAILS_KEPT);

            return downloaded;
          }),
        );

        return yield* joinFlight(flight, source).pipe(
          Effect.catch((cause) =>
            Effect.gen(function* () {
              if (!fallback || !kept) return yield* cause;

              if (!(yield* listedTitle(source, kind, id)) || !(yield* stands(source)))
                return yield* switched;
              // A newer catalogue's request may already have renewed this record while the old one failed.
              const shown = { ...(details.get(key) ?? kept), title };
              keep(details, key, shown, DETAILS_KEPT);

              return shown;
            }),
          ),
        );
      });

    const detailsOf = (kind: TitleKind, { subscriptionId, id }: OwnedId, fallback = true) =>
      Effect.gen(function* () {
        const source = yield* subscriptions.sourceOf(subscriptionId);
        yield* useSource(source);
        const viewer = yield* language;
        const title = yield* listedTitle(source, kind, id);

        if (!title) return yield* new Failed({ error: { kind: "title-not-found", titleId: id } });
        const metadata = yield* askAbout(source, { subscriptionId, kind, id }, title, viewer);
        const downloaded = yield* providerRead(source, kind, id, title, fallback);

        if (!(yield* stands(source))) return yield* switched;

        if (metadata.flightKey && asking.has(metadata.flightKey)) late.add(metadata.flightKey);

        const aboutNow = Effect.map(Clock.currentTimeMillis, (now) =>
          metadata.key ? validAbout(metadata.key, now) : metadata.value,
        );

        const about = yield* aboutNow;
        const { raw } = downloaded;

        const showing = (title: Title, about: TitleAbout | null) => {
          const version = {
            ...title,
            subscriptionId,
            id,
            tags:
              title.versions.find(
                (each) => each.subscriptionId === subscriptionId && each.id === id,
              )?.tags ?? title.tags,
          };

          return kind === "movie"
            ? movieDetails(version, raw, about)
            : seriesDetails(version, raw, about, viewer);
        };

        return {
          raw,
          source,
          evidence: downloaded,
          /** Whether TMDB is still asked about the title. */
          asking: metadata.flight !== undefined,
          about: Effect.gen(function* () {
            if (metadata.flight)
              yield* joinFlight(metadata.flight, source, Effect.succeed(undefined));

            return yield* aboutNow;
          }),
          shown: showing(title, about),
          /** `shown` for the title as listed since, with what TMDB has said by the time this runs. */
          latest: (listed: Title) => Effect.map(aboutNow, (now) => showing(listed, now)),
        };
      });

    /** No provider reads: cached episode listings must still belong to the saved source and lists. */
    const knownFilesWithStatus = (
      kind: TitleKind,
      options: {
        readonly onlyRead?: boolean;
        readonly verified?: "required" | "report" | "optional" | "skip";
      } = {},
    ) =>
      Effect.gen(function* () {
        const { onlyRead = false, verified = "required" } = options;
        const files: KnownFile[] = [];
        let verifiedError: AppError | undefined;
        const now = yield* Clock.currentTimeMillis;
        const viewer = yield* language;
        const found = details.size > 0 ? yield* held : [];

        for (const source of yield* listed) {
          let known: readonly VerifiedFile[];

          if (verified === "skip") {
            known = [];
          } else if (verified === "optional") {
            known = yield* verifiedFiles
              .read(source.key, source.fileRevision)
              .pipe(Effect.orElseSucceed(() => []));
          } else if (verified === "report") {
            const read = yield* Effect.result(verifiedFiles.read(source.key, source.fileRevision));

            if (read._tag === "Failure") {
              verifiedError ??= read.failure.error;
              known = [];
            } else {
              known = read.success;
            }
          } else {
            known = yield* verifiedFiles.read(source.key, source.fileRevision);
          }

          if (kind === "movie") {
            const loaded = [...details.values()].filter(
              (entry) =>
                entry.title.kind === "movie" &&
                entry.version.subscriptionId === source.id &&
                entry.sourceRevision === source.revision &&
                currentDetails(
                  source,
                  entry,
                  found.find((each) => each.subscription.id === source.id)?.worked.catalogueStamp,
                  now,
                ),
            );

            for (const entry of loaded) {
              const version = entry.title.versions.find(
                (version) =>
                  version.id === entry.version.id && version.subscriptionId === source.id,
              );

              const listingKey = listedFileKey("movie", {
                id: entry.version.id,
                name: version?.name ?? entry.title.name,
                container: version?.container ?? null,
              });

              const evidence = known.find(
                (file) =>
                  file.kind === "movie" &&
                  file.id === entry.version.id &&
                  file.listingKey === listingKey,
              );

              files.push({
                subscriptionId: source.id,
                kind: "movie",
                id: entry.version.id,
                listingKey,
                runtime: movieDetails(
                  entry.title,
                  entry.raw,
                  entry.title.tmdbId
                    ? validAbout(aboutKey("movie", entry.title.tmdbId, viewer), now)
                    : null,
                ).duration,
                ...defined({
                  tracks: evidence
                    ? { audio: evidence.audio, subtitles: evidence.subtitles }
                    : undefined,
                }),
              });
            }

            for (const file of known)
              if (file.kind === "movie" && !loaded.some((entry) => entry.version.id === file.id))
                files.push({
                  subscriptionId: source.id,
                  kind: "movie",
                  id: file.id,
                  listingKey: file.listingKey,
                  tracks: { audio: file.audio, subtitles: file.subtitles },
                });
            continue;
          }

          const episodes = new Map(
            known.filter((file) => file.kind === "episode").map((file) => [file.id, file]),
          );

          if (onlyRead && episodes.size === 0) continue;
          const seen = new Set<string>();

          for (const held of details.values()) {
            if (
              held.title.kind !== "series" ||
              held.version.subscriptionId !== source.id ||
              held.sourceRevision !== source.revision ||
              !currentDetails(
                source,
                held,
                found.find((each) => each.subscription.id === source.id)?.worked.catalogueStamp,
                now,
              )
            )
              continue;

            const tags = onlyRead
              ? []
              : (held.title.versions.find(
                  (version) =>
                    version.subscriptionId === source.id && version.id === held.version.id,
                )?.tags ?? []);

            for (const episode of held.raw.episodes) {
              const found = episodes.get(episode.id);

              if (onlyRead && found?.seriesId !== held.version.id) continue;

              if (seen.has(episode.id)) continue;
              seen.add(episode.id);
              const listingKey = listedFileKey("episode", episode);

              const tracks =
                found?.seriesId === held.version.id && found.listingKey === listingKey
                  ? { audio: found.audio, subtitles: found.subtitles }
                  : undefined;

              if (onlyRead && !tracks) continue;
              const named = onlyRead ? [] : titleName(episode.name).tags;

              // Read-only facts need no listing hints. Explicit episode quality otherwise wins.
              const hints = onlyRead
                ? []
                : qualityHint(named) === "unknown"
                  ? [...tags, ...named]
                  : [...tags.filter((tag) => qualityHint([tag]) === "unknown"), ...named];

              files.push({
                subscriptionId: source.id,
                kind: "episode",
                id: episode.id,
                seriesId: held.version.id,
                season: episode.season,
                episode: episode.number,
                listingKey,
                tags: hints,
                runtime: episode.duration,
                ...defined({ tracks }),
              });
            }
          }
        }

        return { files, ...defined({ verifiedError }) };
      });

    const knownFiles = (
      kind: TitleKind,
      options: {
        readonly onlyRead?: boolean;
        readonly verified?: "required" | "optional" | "skip";
      } = {},
    ) => Effect.map(knownFilesWithStatus(kind, options), ({ files }) => files);

    /**
     * What the profile's record says for a Watched filter: every movie it played or marked, which
     * the worker matches against its lists, or the opened series' episode files.
     */
    const watchedIn = (
      kind: TitleKind,
      filters: TitleFilters | undefined,
      owners: readonly CatalogueOwner[],
      language: string,
    ): Effect.Effect<Pick<FilterQuery, "watched" | "watchedMovies">, Failed> =>
      Effect.gen(function* () {
        if (!filters?.watched) return {};
        const admitted = yield* Effect.serviceOption(ViewingRecord);

        if (admitted._tag === "None")
          return yield* new Failed({
            error: {
              kind: "unexpected",
              detail: "Viewing record is unavailable; retry the request.",
            },
          });
        const record = admitted.value;

        if (kind === "movie") {
          const { progress, marks, unreadable } = yield* record.movies;

          return {
            watchedMovies: {
              played: progress.map(({ title, since, finished, position }) => ({
                movie: { subscriptionId: title.subscriptionId, id: title.id },
                since,
                ...defined({
                  state: finished
                    ? ("watched" as const)
                    : position >= STARTED_SECONDS
                      ? ("in-progress" as const)
                      : undefined,
                }),
              })),
              marks,
              unreadable,
            },
          };
        }

        // Series match by their read episode files alone: with none read, no list is needed.
        const files = yield* knownFiles(kind, { verified: "skip" });

        if (files.length === 0) return { watched: [] };

        const opened = new Map<string, { readonly series: OwnedId; readonly files: KnownFile[] }>();

        for (const file of files) {
          const series = { subscriptionId: file.subscriptionId, id: file.seriesId ?? "" };
          const entry = opened.get(ownedKey(series));

          if (entry) entry.files.push(file);
          else opened.set(ownedKey(series), { series, files: [file] });
        }

        // Files are the household's: only the profile's own listed series reach the record.
        const titles = yield* call("byIds", {
          owners,
          language,
          kind,
          versions: [...opened.values()].map(({ series }) => series),
          required: true,
        });

        const listed = new Set(
          titles.flatMap((title) => (title.adult ? [] : title.versions.map(ownedKey))),
        );

        const watched: WatchedFile[] = [];

        for (const [key, { series, files }] of opened) {
          if (!listed.has(key)) continue;
          const viewing = yield* record.episodes(series);
          const loaded = new Set(files.map((file) => file.id));

          const stateOf = episodeStates(
            viewing.progress.filter((entry) => loaded.has(entry.title.id)),
            viewing.marks,
          );

          for (const file of files) {
            if (file.season === undefined || file.episode === undefined) continue;
            const state = stateOf({ season: file.season, number: file.episode });

            if (state.kind === "watched") watched.push({ key: ownedKey(file), state: "watched" });
            else if (state.kind === "partial" && state.progress.position >= STARTED_SECONDS)
              watched.push({ key: ownedKey(file), state: "in-progress" });
          }
        }

        return { watched };
      });

    /** One read of validated observations decorates each season without joining rows by id. */
    const episodeObserver = Effect.map(
      knownFiles("series", { onlyRead: true, verified: "optional" }),
      (known) => {
        const files = new Map(known.map((file) => [ownedKey(file), file.tracks]));

        return <E extends Episode>(episode: E) => ({
          ...episode,
          ...defined({
            versions: episode.versions
              ? episode.versions.map((version) => {
                  const tracks = files.get(
                    ownedKey({ subscriptionId: episode.subscriptionId, id: version.id }),
                  );

                  return tracks ? { ...version, observed: { files: 1, ...tracks } } : version;
                })
              : undefined,
          }),
        });
      },
    );

    /** Decorates exact alternate files only from already validated local episode observations. */
    const observedEpisodes = <E extends Episode>(episodes: readonly E[]) =>
      episodes.some((episode) => episode.versions)
        ? Effect.map(episodeObserver, (observe) => episodes.map(observe))
        : Effect.succeed(episodes);

    /** What a read of only kept answers fails with, where TMDB would be asked or awaited. */
    const notKept = Effect.fail(
      new Failed({ error: { kind: "unexpected", detail: "TMDB's season isn't kept." } }),
    );

    /** Season metadata shares a service-owned request and can be read without a TMDB key. */
    const seasonIn = (
      source: Source,
      tmdbId: string,
      number: number,
      asked: string,
      keptOnly: boolean,
    ) =>
      Effect.gen(function* () {
        const key = JSON.stringify([tmdbId, number, asked]);
        const storage = { kind: "season", id: tmdbId, number, language: asked } as const;
        let kept = seasons.get(key);

        if (!kept) {
          const disk = yield* read(storage);

          if (disk?.kind === "season") {
            kept = disk;
            keep(seasons, key, disk, SEASONS_KEPT);
          }
        }

        const now = yield* Clock.currentTimeMillis;

        const usable =
          kept && younger(kept.at, now, kept.value === null ? DAY : TMDB_EXPIRE_MS)
            ? kept.value
            : null;

        const personalKey = keyOf(yield* preferences);

        if (
          (kept && younger(kept.at, now, kept.value === null ? DAY : TMDB_REFRESH_MS)) ||
          !personalKey
        )
          return usable;

        if (keptOnly) return yield* notKept;
        const client = tmdb({ key: personalKey, ...defined({ api: deps.tmdbApi || undefined }) });

        const fiber = yield* shared(
          seasonFlights,
          JSON.stringify([sourceKey(source), key]),
          source,
          Effect.gen(function* () {
            const answer = yield* Effect.tryPromise((signal) =>
              client
                .season(
                  tmdbId,
                  number,
                  asked,
                  AbortSignal.any([signal, AbortSignal.timeout(ABOUT_TIMEOUT_MS)]),
                )
                .catch((cause: unknown) => {
                  if (cause instanceof TmdbError && cause.failure.kind === "missing") return null;
                  throw cause;
                }),
            ).pipe(Effect.orElseSucceed(() => undefined));

            if (answer === undefined || !(yield* stands(source))) return undefined;

            const record = {
              kind: "season",
              at: yield* Clock.currentTimeMillis,
              value: answer,
            } as const;

            keep(seasons, key, record, SEASONS_KEPT);

            yield* cache.remember(storage, record).pipe(Effect.ignore);

            return answer;
          }),
        );

        const answer = yield* joinFlight(fiber, source, Effect.succeed(undefined));

        return answer === undefined ? usable : answer;
      });

    /**
     * The episodes of a series' season, with TMDB's details. With `keptOnly` nothing is asked or
     * awaited: it fails where TMDB would be.
     */
    const episodesIn = (
      { shown, about, asking, source }: Effect.Success<ReturnType<typeof detailsOf>>,
      number: number,
      keptOnly = false,
    ) =>
      Effect.gen(function* () {
        const season =
          shown.kind === "series"
            ? shown.seasons.find((each) => each.number === number)
            : undefined;

        if (!season) {
          return yield* new Failed({ error: { kind: "title-not-found", titleId: shown.title.id } });
        }

        const { tmdbId, originalLanguage } = shown.title;
        const answers: (readonly EpisodeAbout[])[] = [];

        if (tmdbId) {
          // Names fall back as titles' do: the viewer's language, English, the series' own,
          // which TMDB says as the details open if the lists don't know it yet. Each is asked
          // for only while an episode TMDB lists still has no name.
          const madeIn = originalLanguage
            ? Effect.succeed(originalLanguage)
            : keptOnly && asking
              ? notKept
              : Effect.map(about, (said) => said?.language ?? null);

          const asked = new Set<string>();

          for (const next of [language, Effect.succeed("en"), madeIn]) {
            const wanted = yield* next;

            if (!wanted || asked.has(wanted)) continue;
            asked.add(wanted);
            const answer = yield* seasonIn(source, tmdbId, number, wanted, keptOnly);

            if (!answer) break;
            answers.push(answer);

            if (named(season, answers)) break;
          }
        }

        return seasonEpisodes(season, answers);
      });

    return {
      status,
      catalogueSnapshot,

      refresh: (subscriptionId: string, playlist?: PlaylistRefresh) =>
        Effect.gen(function* () {
          const source = playlist?.source ?? (yield* subscriptions.sourceOf(subscriptionId));

          // Unmapped playlists retain Live-only behavior.
          if (hasTitles(source)) yield* refreshOf(source, playlist);

          // Acceptance can settle after its viewer's admission ended: status then refuses them.
          return yield* status;
        }),

      isStale: (subscriptionId: string, maxAge: Duration.Input) =>
        Effect.gen(function* () {
          const found = yield* held.pipe(Effect.orElseSucceed(() => []));
          const worked = found.find(({ subscription }) => subscription.id === subscriptionId);

          if (!worked) return false;
          const { fetchedAt } = worked.worked;
          const now = yield* Clock.currentTimeMillis;

          return (
            fetchedAt === null ||
            worked.worked.importRevision !== worked.subscription.importRevision ||
            now - fetchedAt > Duration.toMillis(maxAge)
          );
        }).pipe(Effect.tap(() => stillAdmitted)),

      rows: (kind: TitleKind, tab: RowTab, like?: OwnedId) =>
        loaded(
          (owners, language) => call("rows", { owners, language, kind, tab, ...defined({ like }) }),
          true,
        ),
      recommendations: (seeds: readonly HomeSeed[]) =>
        Effect.gen(function* () {
          const saved = yield* listed;

          return yield* call("recommendations", {
            owners: saved.map(ownerOf),
            language: yield* language,
            seeds: seeds.slice(0, 32),
          });
        }),
      related: (kind: TitleKind, version: OwnedId) =>
        Effect.gen(function* () {
          const saved = yield* listed;
          const source = saved.find((each) => each.id === version.subscriptionId);

          if (!source) return { basis: null, titles: [] };
          const viewer = yield* language;

          const [title] = yield* call("byIds", {
            owners: saved.map(ownerOf),
            language: viewer,
            kind,
            versions: [version],
          });

          const about = title?.tmdbId
            ? validAbout(aboutKey(kind, title.tmdbId, viewer), yield* Clock.currentTimeMillis)
            : null;

          return yield* call("related", {
            owners: saved.map(ownerOf),
            language: viewer,
            kind,
            version,
            ...defined({
              metadata: about
                ? {
                    genres: [...new Set(about.genres.flatMap((id) => GENRES[id] ?? []))],
                    language: about.language,
                  }
                : undefined,
            }),
          });
        }),
      linked: (link: RelatedLink) =>
        Effect.gen(function* () {
          const viewer = yield* language;
          const key = JSON.stringify([link.kind, link.id, viewer]);
          const now = yield* Clock.currentTimeMillis;
          const kept = linkedAnswers.get(key);

          const answer =
            kept && younger(kept.at, now, kept.value === null ? DAY : TMDB_REFRESH_MS)
              ? kept.value
              : yield* Effect.uninterruptibleMask((restore) =>
                  Effect.gen(function* () {
                    let fiber = linkedFlights.get(key);

                    if (!fiber) {
                      fiber = yield* Effect.forkIn(
                        restore(askLinked(link, viewer)).pipe(
                          Effect.tap((value) =>
                            Effect.sync(() =>
                              keep(linkedAnswers, key, { at: now, value }, LINKED_KEPT),
                            ),
                          ),
                          Effect.ensuring(Effect.sync(() => linkedFlights.delete(key))),
                        ),
                        scope,
                      );
                      linkedFlights.set(key, fiber);
                    }

                    return yield* restore(Fiber.join(fiber));
                  }),
                ).pipe(
                  Effect.catch((failure) =>
                    kept && younger(kept.at, now, kept.value === null ? DAY : TMDB_EXPIRE_MS)
                      ? Effect.succeed(kept.value)
                      : Effect.fail(failure),
                  ),
                );

          if (!answer) return { name: null, titles: [] };

          const titles = yield* loaded(
            (owners, language) =>
              call("linked", {
                owners,
                language,
                titles: answer.titles.map((each) => ({
                  kind: each.kind === "tv" ? "series" : "movie",
                  tmdbId: each.id,
                })),
              }),
            true,
          );

          return { name: answer.name, titles };
        }),
      tiles: (kind: TitleKind, of: "genres" | "services") =>
        loaded((owners, language) => call("tiles", { owners, language, kind, of }), true),
      collection: (
        { kind, id, sort, offset, limit, filters }: CollectionQuery,
        retention?: number,
      ) =>
        loaded(
          (owners, language) =>
            Effect.gen(function* () {
              // Titles for adults only once the viewer asked for them.
              if (id === "adult" && !(yield* preferences).adultTitles) {
                return { name: "For adults", total: 0, titles: [] };
              }

              // Collections already read their store; ordinary discovery never depends on it.
              if (retention !== undefined)
                ruleCacheSize = Number.isFinite(retention) ? Math.max(2, Math.floor(retention)) : 2;

              const files = filters
                ? yield* knownFiles(kind, {
                    verified: filters.verified ? "required" : "optional",
                  })
                : undefined;

              const watched = yield* watchedIn(kind, filters, owners, language);

              return yield* rulePage({
                owners,
                language,
                kind,
                id,
                offset,
                limit,
                ...defined({ sort, filters, files }),
                ...watched,
              });
            }),
          true,
        ),
      search: (query: string) =>
        loaded((owners, language) => call("search", { owners, language, query }), true),
      searchKind: (kind: TitleKind, query: string, filters?: TitleFilters) =>
        loaded(
          (owners, language) =>
            Effect.gen(function* () {
              const files = filters
                ? yield* knownFiles(kind, {
                    verified: filters.verified ? "required" : "optional",
                  })
                : undefined;

              const watched = yield* watchedIn(kind, filters, owners, language);

              return yield* call("searchKind", {
                owners,
                language,
                kind,
                query,
                limit: SEARCH_PAGE,
                ...defined({ filters, files }),
                ...watched,
              });
            }),
          true,
        ),
      filterOptions: (kind: TitleKind) =>
        Effect.gen(function* () {
          const saved = yield* listed;

          const { files, verifiedError } = yield* knownFilesWithStatus(kind, {
            verified: "report",
          });

          const options = yield* call("filterOptions", {
            owners: saved.map(ownerOf),
            language: yield* language,
            kind,
            files,
            adults: (yield* preferences).adultTitles ?? false,
          });

          return { ...options, ...defined({ verifiedError }) };
        }),

      details: (kind: TitleKind, version: OwnedId) =>
        Effect.gen(function* () {
          const { shown } = yield* detailsOf(kind, version);

          if (
            shown.kind !== "series" ||
            !shown.seasons.some((season) => season.episodes.some((episode) => episode.versions))
          )
            return shown;
          const observe = yield* episodeObserver;

          return {
            ...shown,
            seasons: shown.seasons.map((season) => ({
              ...season,
              episodes: season.episodes.map(observe),
            })),
          };
        }),

      listedEpisodes: (series: OwnedId) =>
        Effect.map(detailsOf("series", series, false), ({ raw }) =>
          raw.episodes.map((episode) => ({
            id: episode.id,
            season: episode.season,
            number: episode.number,
            title: episode.number > 0 ? episodeName(episode.name, episode.number) : episode.name,
          })),
        ),

      season: (series: OwnedId, number: number) =>
        Effect.gen(function* () {
          const found = yield* detailsOf("series", series);
          const episodes = yield* episodesIn(found, number);

          if (!(yield* stands(found.source))) return yield* switched;

          return yield* observedEpisodes(episodes);
        }),

      titles: (kind: TitleKind, versions: readonly OwnedId[], alone = false) =>
        versions.length === 0
          ? Effect.succeed([])
          : // Versions of a subscription that isn't saved are in no lists, whatever their ids.
            loaded(
              (owners, language) =>
                Effect.gen(function* () {
                  return yield* call("byIds", {
                    owners,
                    language,
                    kind,
                    versions,
                    alone,
                    files: yield* knownFiles(kind, { onlyRead: true, verified: "optional" }),
                  });
                }),
              new Set(versions.map((version) => version.subscriptionId)),
            ),

      saved: (saved: readonly SavedSubscription[], query: SavedQuery) =>
        Effect.gen(function* () {
          return yield* call("saved", {
            ...query,
            owners: saved.map(ownerOf),
            language: yield* language,
            adults: query.home ? false : ((yield* preferences).adultTitles ?? false),
          });
        }),

      savedFacts: (
        saved: readonly SavedSubscription[],
        of: SavedSubscription,
        entries: readonly SavedTitle[],
      ) =>
        Effect.gen(function* () {
          return yield* call("savedFacts", {
            owners: saved.map(ownerOf),
            language: yield* language,
            subscriptionId: of.id,
            entries,
          });
        }),

      subtitleQuery: (ref: TitleRef, listingKey: string) =>
        Effect.gen(function* () {
          const source = yield* subscriptions.sourceOf(ref.subscriptionId);
          const kind = ref.kind === "movie" ? "movie" : "series";

          const version = {
            subscriptionId: ref.subscriptionId,
            id: ref.kind === "movie" ? ref.id : ref.seriesId,
          };

          const [title] = yield* loaded(
            (owners, language) => call("byIds", { owners, language, kind, versions: [version] }),
            new Set([version.subscriptionId]),
          );

          if (!title) return null;

          if (ref.kind === "movie") {
            const current = yield* call("container", { ...ownerOf(source), id: ref.id });

            return current?.listingKey === listingKey
              ? { tmdbId: title.tmdbId, title: title.title, year: title.year }
              : null;
          }

          yield* useSource(source);

          const held = yield* providerRead(source, "series", ref.seriesId, title, false).pipe(
            Effect.orElseSucceed(() => null),
          );

          if (!held) return null;
          const episode = held.raw.episodes.find((entry) => entry.id === ref.id);

          if (!episode || listedFileKey("episode", episode) !== listingKey) return null;

          return {
            tmdbId: title.tmdbId,
            title: title.title,
            year: title.year,
            season: episode.season,
            episode: episode.number,
          };
        }),

      file: (title: TitleRef) =>
        Effect.gen(function* () {
          const source = yield* subscriptions.sourceOf(title.subscriptionId);
          yield* useSource(source);
          const missing = new Failed({ error: { kind: "title-not-found", titleId: title.id } });

          if (title.kind === "movie") {
            const listed = yield* call("container", { ...ownerOf(source), id: title.id });

            if (!listed) return yield* missing;

            const file = yield* Effect.tryPromise({
              try: (signal) =>
                source.provider.titleFile("movie", title.id, listed.container, signal),
              catch: failedWith,
            });

            if (!(yield* stands(source))) return yield* switched;

            return { ...file, revision: source.revision, listingKey: listed.listingKey };
          }

          const series = yield* detailsOf(
            "series",
            {
              subscriptionId: title.subscriptionId,
              id: title.seriesId,
            },
            false,
          );

          const episode = series.raw.episodes.find((each) => each.id === title.id);

          if (!episode) return yield* missing;

          const file = yield* Effect.tryPromise({
            try: (signal) =>
              source.provider.titleFile("episode", title.id, episode.container, signal),
            catch: failedWith,
          });

          if (!(yield* stands(source))) return yield* switched;

          const current =
            (yield* stampOf(source)) === series.evidence.catalogueStamp &&
            (yield* listedTitle(source, "series", title.seriesId));

          // A login replaced during those reads is switched, whatever they found.
          if (!(yield* stands(source))) return yield* switched;

          if (!current) return yield* overtaken;

          const { shown, asking } = series;

          return {
            ...file,
            revision: source.revision,
            listingKey: listedFileKey("episode", episode),
            artwork: episodesIn(series, title.season, true).pipe(
              Effect.map((episodes) => episodes.find((each) => each.id === title.id)),
              Effect.orElseSucceed(() => undefined),
              Effect.map((listed) => ({
                poster: asking ? null : shown.title.posterUrl,
                wide: listed ? (listed.stillUrl ?? (asking ? null : shown.backdropUrl)) : null,
              })),
            ),
            // The lists can have learned the series' name and language from TMDB during those reads.
            series: {
              details: series.latest(current),
              season: episodesIn(
                {
                  ...series,
                  shown: {
                    ...shown,
                    title: { ...shown.title, originalLanguage: current.originalLanguage },
                  },
                },
                title.season,
              ),
            },
          };
        }),

      forget: (subscription: SavedSubscription) =>
        Effect.gen(function* () {
          const { id } = subscription;
          catalogues.delete(id);
          forgotten.add(sourceKey(subscription));
          currentSources.delete(id);
          failures.delete(id);
          yield* cancelSource(id);
          const refresh = refreshing.get(id);

          if (refresh) {
            refreshing.delete(id);
            yield* Fiber.interrupt(refresh.fiber);
          }

          for (const [key, entry] of details)
            if (entry.version.subscriptionId === id) details.delete(key);

          yield* cache.forget(id).pipe(Effect.ignore);
          yield* call("forget", ownerOf(subscription)).pipe(Effect.ignore);
          yield* publishStatus;
        }),

      reconfigure: Effect.gen(function* () {
        const next = keyOf(yield* preferences);

        if (next === tmdbKey) return;
        invalidateWorker();
        tmdbKey = next;
        generation++;

        const fibers = [...asking.values(), ...seasonFlights.values()].map(
          (flight) => flight.fiber,
        );

        asking.clear();
        seasonFlights.clear();
        late.clear();

        for (const fiber of fibers) reconfigured.add(fiber);
        yield* Fiber.interruptAll(fibers);
        failures.clear();
        metadataProgress = { known: 0, wanted: 0, refused: false, fetching: false };
        // The next call starts the worker again, with the new key.
        yield* Effect.promise(() => worker.stop());
        yield* publishStatus;
      }),

      changes: Stream.fromPubSub(updates),

      progressChanges: Stream.fromPubSub(progress),

      detailsChanged: Stream.fromPubSub(detailed),
    };
  });
}

/**
 * A lookup a catalogue refresh overtook: accepted while it was asked, so its answer is of the
 * catalogue before. Asked again, it reads the one that refresh accepted, which may no longer
 * list the title.
 */
export class Overtaken extends Failed {}

/**
 * What a lookup fails with when its login or its catalogue changed as it went. Made when it
 * fails, so it says so in the interface language of the moment.
 */
export const subscriptionChanged = (): AppError => ({
  kind: "unexpected",
  detail: t("The subscription changed while loading titles."),
});

const switched = Effect.failSync(() => new Failed({ error: subscriptionChanged() }));
const overtaken = Effect.failSync(() => new Overtaken({ error: subscriptionChanged() }));

/** What a catalogue read fails with before its lists first load, in the language of the moment. */
const notLoaded = Effect.failSync(
  () =>
    new Failed({
      error: { kind: "unexpected", detail: t("The subscription's titles have not loaded yet.") },
    }),
);

/** Keeps `value` as the most recently used, dropping the least recently used beyond `limit`. */
function keep<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);

  if (map.size > limit) map.delete(map.keys().next().value ?? "");
}

/** Whether every episode of `season` that TMDB lists has a name in one of its answers. */
function named(season: Season, answers: readonly (readonly EpisodeAbout[])[]): boolean {
  const [first = []] = answers;

  return season.episodes.every(
    (episode) =>
      !first.some((each) => each.number === episode.number) ||
      answers.some((answer) =>
        answer.some((each) => each.number === episode.number && each.name !== null),
      ),
  );
}

/**
 * Calls into the catalogue worker. The worker starts on the first call, and again after it
 * stops unexpectedly; calls in flight when it stops fail.
 */
function workerClient(
  start: () => Worker,
  onEvent: (event: WorkerEvent) => void,
  lifecycle: (running: boolean) => void,
) {
  let worker: Worker | null = null;
  let nextId = 1;
  let startedBefore = false;

  const pending = new Map<
    number,
    {
      resolve: (reply: Extract<WorkerReply, { ok: true }>) => void;
      reject: (cause: unknown) => void;
      worker: Worker;
    }
  >();

  /** Fails the calls `from` was given, and only those: another may have started meanwhile. */
  const failAll = (from: Worker, cause: unknown) => {
    for (const [id, entry] of pending) {
      if (entry.worker !== from) continue;
      pending.delete(id);
      entry.reject(cause);
    }
  };

  const running = (): Worker => {
    if (worker) return worker;

    if (startedBefore) lifecycle(false);
    startedBefore = true;
    const started = start();
    started.on("message", (reply: WorkerReply | WorkerEvent) => {
      if ("event" in reply) return onEvent(reply);
      const entry = pending.get(reply.id);

      if (!entry) return;
      pending.delete(reply.id);

      if (reply.ok) entry.resolve(reply);
      else entry.reject(new Failed({ error: reply.error }));
    });
    started.on("error", (cause) => {
      if (worker === started) {
        lifecycle(false);
        worker = null;
      }

      failAll(started, cause);
    });
    started.on("exit", () => {
      if (worker === started) {
        lifecycle(false);
        worker = null;
      }

      failAll(started, new Error("The catalogue worker stopped."));
    });
    worker = started;
    lifecycle(true);

    return started;
  };

  const call = <M extends WorkerMethod>(
    method: M,
    args: WorkerCalls[M]["args"],
  ): Promise<WorkerCalls[M]["result"]> => {
    const id = nextId++;

    return new Promise((resolve, reject) => {
      const to = running();
      pending.set(id, {
        resolve: (reply) => {
          const result = workerResults[method](reply.value);

          if (result instanceof ArkErrors) {
            console.warn(
              `[catalogue] invalid ${method} reply: ${result.map((error) => `${error.path}: ${error.expected}`).join("; ")}`,
            );
            reject(
              new AppFailure({
                kind: "unexpected",
                detail: `Invalid catalogue reply for ${method}.`,
              }),
            );

            return;
          }

          resolve(result);
        },
        reject,
        worker: to,
      });
      // The worker writes names, such as "New this week", in the language of the call.
      to.postMessage({ id, method, args, interfaceLanguage: currentLanguage() });
    });
  };

  return {
    call,
    async stop(): Promise<void> {
      const current = worker;

      lifecycle(false);

      if (!current) return;
      // The worker writes what it still holds, each subscription's lists and TMDB's metadata, so
      // the next start reads them. It gets a moment for that and no longer: a quit never waits
      // on a worker that doesn't answer, and what isn't written by then stays as the disk had it.
      const flushed = call("flush", {}).catch(() => null);
      await Promise.race([flushed, new Promise((done) => setTimeout(done, STOP_WITHIN_MS))]);

      if (worker === current) worker = null;
      await current.terminate();
    },
  };
}
