import type { KidsApproval } from "@mrstreamer/contracts/profiles";
import { AdmittedKids } from "./profile-policy.ts";
import type { UsageObservers } from "../analytics/observers.ts";
// The live catalogue: each saved subscription's, fetched from its provider and cached on disk,
// and all of them together as the UI asks for them over IPC. Every channel and category says
// which subscription lists it, and a request names its channels and categories the same way. A
// cache keeps the provider's ids as they came, under the account's key, in its subscription's
// folder.
//
// The catalogues stay apart underneath. Lists show them together: every channel as each
// subscription's block in the order the subscriptions were added, a search across all of them
// before it is cut, and categories of several subscriptions as one where they show under the same
// country and name. One subscription that can't be reached keeps the channels it loaded before
// and says so in its own status; the others are not held up by it.
import { join } from "node:path";
import { type } from "arktype";
import type { AppError } from "@mrstreamer/contracts/errors";
import type {
  CatalogueStatus,
  Category,
  ChosenChannel,
  LiveChannel,
  LiveSearchGroups,
  LiveSearchStamp,
} from "@mrstreamer/contracts/library";
import {
  FALLBACKS_MAX,
  type ChannelChoices,
  type ChannelChoicesChange,
} from "@mrstreamer/contracts/preferences";
import { ownedId, ownedKey, sameOwned, type OwnedId } from "@mrstreamer/contracts/subscription";
import { adultIn, isAdultCategory } from "@mrstreamer/core/adult";
import { normalizeCatalogue } from "@mrstreamer/core/catalogue/normalize";
import {
  indexLiveSearch,
  matchingSearchGroups,
  type LiveSearchIndex,
} from "@mrstreamer/core/catalogue/search";
import { browseCategories, browseMetadata } from "@mrstreamer/core/catalogue/browse";
import type {
  LiveBrowseQuery,
  LiveBrowseResult,
  BrowseFacet,
} from "@mrstreamer/contracts/live-browse";
import { liveChannels } from "@mrstreamer/core/catalogue/variants";
import { diagnosed } from "@mrstreamer/core/diagnostics";
import { Failed, failedWith } from "@mrstreamer/core/failure";
import type { CatalogueChannels, GuideChannels } from "@mrstreamer/core/guide/programmes";
import type { LiveCatalogue, ProviderChannel } from "@mrstreamer/core/provider";
import { normalize } from "@mrstreamer/core/text";
import { indexNames, nameQuery, scoreNames, type SearchNames } from "@mrstreamer/core/search/names";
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
import { t } from "@mrstreamer/core/i18n";
import { readJsonFile, removeFile, writeJsonFile } from "../platform/json-file.ts";
import { Settings, viewingPreferences, viewingSettings } from "./preferences.ts";
import {
  sameSource,
  Subscriptions,
  type SavedSubscription,
  type Source,
  type PlaylistRefresh,
} from "./subscription.ts";
import { lazy, type Infer } from "@mrstreamer/contracts/lazy";
import { defined } from "@mrstreamer/core/defined";

/** How many results a search returns. Enough to scroll, small enough to send per keystroke. */
const SEARCH_LIMIT = 200;

/**
 * A refresh that returns fewer than this share of the channels before counts as possibly
 * incomplete. It replaces the catalogue only when a second fetch confirms it.
 */
const SHRINK_CONFIRM_SHARE = 0.5;
const SHRINK_CONFIRM_DELAY: Duration.Input = "3 seconds";

/** How many subscriptions' catalogues are fetched at a time. */
const FETCHES_AT_ONCE = 2;

// The cache stores the catalogue as the provider sent it, and display names are worked out on
// load, so improved naming rules apply without fetching again. The newest stable release reads it
// too (see docs/contributing/architecture.md), so fields are added without a new version: a file
// written before guide ids, the adult flag or catch-up still loads, and counts as outdated.
const CachedCatalogue = lazy(() =>
  type({
    version: "4",
    /** Which subscription produced this catalogue. */
    key: "string",
    fetchedAt: "number",
    "importRevision?": "string",
    categories: type({ id: "string", name: "string" }).array(),
    channels: type({
      id: "string",
      name: "string",
      number: "number | null",
      logoUrl: "string | null",
      categoryIds: "string[]",
      "guideId?": "string | null",
      "adult?": "boolean",
      "catchupDays?": "number | null",
    }).array(),
  }),
);

/**
 * A cached file as the lists read it, with what older versions left out filled in. Done after the
 * schema rather than as a morph of it: ArkType copies the whole input before a morph runs, a
 * quarter of a second for 13,000 channels while the app starts.
 */
function readCatalogue(file: Infer<typeof CachedCatalogue>): CatalogueFile & { outdated: boolean } {
  return {
    ...file,
    channels: file.channels.map((channel) => ({
      ...channel,
      guideId: channel.guideId ?? null,
      catchupDays: channel.catchupDays ?? null,
    })),
    outdated: file.channels.some(
      (channel) =>
        channel.guideId === undefined ||
        channel.adult === undefined ||
        channel.catchupDays === undefined,
    ),
  };
}

/** What the disk cache holds. */
type CatalogueFile = LiveCatalogue & {
  readonly version: 4;
  readonly key: string;
  readonly fetchedAt: number;
  readonly importRevision?: string;
};

/** A provider category of one subscription, with whether its name says it is for adults. */
interface OwnCategory extends Omit<Category, "members"> {
  readonly adult: boolean;
}

/** One subscription's catalogue. */
interface IndexedCatalogue {
  readonly file: CatalogueFile;
  /** The subscription whose channels and categories these are. */
  readonly subscriptionId: string;
  readonly fetchedAt: number;
  readonly importRevision?: string;
  /** Written by a version that didn't keep guide ids. */
  readonly outdated: boolean;
  readonly categories: readonly OwnCategory[];
  readonly channels: readonly LiveChannel[];
  /** Channels by their own id and each of their streams'. */
  readonly byId: ReadonlyMap<string, LiveChannel>;
  /** Channels per category id, in provider order. */
  readonly byCategory: ReadonlyMap<string, readonly LiveChannel[]>;
  /** Normalised names of every stream, index-aligned with `channels`. */
  readonly searchNames: readonly string[];
  /** The names the channels show under, folded, index-aligned with `channels`. */
  readonly titles: readonly string[];
  readonly guide: GuideChannels;
}

/** The catalogues of several subscriptions as lists show them, in the subscriptions' order. */
interface Combined {
  /** What it was made of: the same catalogues make the same lists. */
  readonly members: readonly IndexedCatalogue[];
  readonly categories: readonly Category[];
  /** A category's channels, of every subscription it joins, by each member's `ownedKey`. */
  readonly byCategory: ReadonlyMap<string, readonly LiveChannel[]>;
  readonly channels: readonly LiveChannel[];
  readonly searchNames: readonly string[];
  /** A channel as lists show it: marked when another subscription has one of its name. */
  readonly shown: (channel: LiveChannel) => LiveChannel;
}

/** Select a category, search names, or look up explicit ids. Ids with a query include search companions. */
export interface ChannelFilter {
  readonly category?: OwnedId;
  readonly query?: string;
  readonly channels?: readonly OwnedId[];
}

export interface LibraryOptions {
  readonly usage?: UsageObservers | undefined;
  /** Waits before a confirming fetch. Tests make it instant. */
  readonly confirmDelay?: Duration.Input;
}

export class Library extends Context.Service<
  Library,
  {
    /**
     * Fetches a subscription's catalogue from its provider. Concurrent calls for one subscription
     * share a fetch, and a few subscriptions fetch at a time. A supplied mapped playlist snapshot
     * waits for an earlier refresh to finish, so its catalogue is accepted separately.
     */
    refresh(
      subscriptionId: string,
      playlist?: PlaylistRefresh,
    ): Effect.Effect<CatalogueStatus, Failed>;
    /**
     * Whether a subscription's catalogue should be fetched again: missing, older than `maxAge`,
     * or outdated.
     */
    isStale(subscriptionId: string, maxAge: Duration.Input): Effect.Effect<boolean>;
    /**
     * A subscription's channels as the lists show them, with their guide ids, for the programme
     * guide: the same object while its catalogue and what the lists show of it stay the same.
     */
    guideChannels(subscriptionId: string): Effect.Effect<CatalogueChannels, Failed>;
    /** Each saved subscription's catalogue, in the subscriptions' order. */
    readonly status: Effect.Effect<readonly CatalogueStatus[]>;
    /** The categories of every subscription, those that show as one joined. */
    readonly categories: Effect.Effect<readonly Category[], Failed>;
    /**
     * All channels in a category, the best matches for a query across every catalogue, or the
     * given channels in that order; without any of those, every channel. Search responses carry
     * their full-catalogue display group and retain all its real copies. Ids with a
     * query return their search companions. A channel's id may be any of its streams'; a channel
     * shows once.
     */
    channels(filter: ChannelFilter): Effect.Effect<readonly LiveChannel[], Failed>;
    /** Exact membership and facets from one visibility-filtered accepted catalogue. */
    browse(query: LiveBrowseQuery): Effect.Effect<LiveBrowseResult, Failed>;
    /** Lazy, full-catalogue joins shared by every searched list. An absent key stands alone. */
    readonly searchGroups: Effect.Effect<LiveSearchGroups, Failed>;
    /**
     * The channel by its id or any of its streams'. Fails with `no-subscription` when it names a
     * subscription that isn't saved.
     */
    channel(channel: OwnedId): Effect.Effect<LiveChannel, Failed>;
    /**
     * The viewer's channel choices with their channels, for undoing them: those of channels the
     * viewer may see now, and of those their subscription's catalogue no longer lists.
     */
    readonly chosen: Effect.Effect<readonly ChosenChannel[], Failed>;
    /**
     * Changes the viewer's choices for a channel the viewer sees, named by its id or any of its
     * streams', and answers with the channel as it shows now. Fallbacks must name other channels
     * the viewer sees, or it fails with `channel-not-found` or `invalid-input` and changes nothing.
     * Fallbacks it names replace those the viewer sees; saved ones they can't see now stay.
     * For a channel its catalogue no longer lists, only undoing every choice (`RESTORE_CHANNEL`)
     * applies, by the id `chosen` gave, and answers null.
     */
    choose(
      channel: OwnedId,
      change: ChannelChoicesChange,
    ): Effect.Effect<LiveChannel | null, Failed>;
    /**
     * Finds a subscription's channels by their id or any of their streams', in its catalogue in
     * memory or on disk. Never fetches one: before the first, and for a subscription that isn't
     * saved, it finds none. It looks in the catalogue kept as each id is asked for, so a refresh
     * or a removal since shows at once.
     */
    lookup(subscriptionId: string): Effect.Effect<(channelId: string) => LiveChannel | undefined>;
    /** Stops refreshes, waits for an admitted native write, then forgets the catalogue. */
    forget(subscription: SavedSubscription): Effect.Effect<void>;
    /** A subscription's status after each of its refreshes, successful or not. */
    readonly changes: Stream.Stream<CatalogueStatus>;
  }
>()("mrstreamer/Library") {
  static readonly layer = (options: LibraryOptions = {}) => Layer.effect(Library, make(options));
}

function make(options: LibraryOptions) {
  return Effect.gen(function* () {
    const subscriptions = yield* Subscriptions;
    const settings = yield* Settings;
    const scope = yield* Effect.scope;
    const updates = yield* PubSub.unbounded<CatalogueStatus>();
    const fetchOne = (yield* Semaphore.make(FETCHES_AT_ONCE)).withPermits(1);
    /** Each subscription's catalogue, by its id, once read from disk or fetched. */
    const catalogues = new Map<string, IndexedCatalogue>();

    /** Concurrent first reads share one disk read, without tying its life to one caller. */
    const loading = new Map<
      string,
      {
        readonly subscription: SavedSubscription;
        readonly token: object;
        readonly fiber: Fiber.Fiber<IndexedCatalogue | null>;
      }
    >();

    const refreshing = new Map<
      string,
      {
        readonly source: Source;
        readonly token: object;
        readonly fiber: Fiber.Fiber<CatalogueStatus, Failed>;
      }
    >();

    /** Why a subscription's refreshes fail, and since when, until one succeeds. */
    const failures = new Map<string, { readonly error: AppError; readonly at: number }>();

    /** The lists last made: with and without the channels for adults, and as a kids viewer has them. */
    const made: { all: Combined | null; ordinary: Combined | null; kids: Combined | null } = {
      all: null,
      ordinary: null,
      kids: null,
    };

    /** Each subscription's channels as the guide reads them, kept while the lists are the same. */
    const guideViews = new WeakMap<Combined, Map<string, CatalogueChannels>>();
    const noSubscription = new Failed({ error: { kind: "no-subscription" } });

    const cachePath = (subscription: SavedSubscription) => join(subscription.dir, "catalogue.json");

    /** The catalogue of a saved subscription from memory or disk. Never hits the network. */
    const cached = (subscription: SavedSubscription) =>
      Effect.gen(function* () {
        const kept = catalogues.get(subscription.id);

        if (kept) return kept;
        const under = loading.get(subscription.id);

        let running =
          under &&
          sameSource(subscription, under.subscription) &&
          subscription.importRevision === under.subscription.importRevision
            ? under
            : null;

        if (!running) {
          if (under) {
            loading.delete(subscription.id);
            yield* Fiber.interrupt(under.fiber);
          }

          const token = {};

          const fiber = yield* Effect.forkIn(
            Effect.gen(function* () {
              const stored = yield* Effect.promise(() =>
                readJsonFile(cachePath(subscription), CachedCatalogue()),
              );

              if (
                stored?.key !== subscription.key ||
                loading.get(subscription.id)?.token !== token ||
                !(yield* subscriptions.stands(subscription))
              )
                return null;
              const file = readCatalogue(stored);

              // A refresh accepted while disk was being read takes precedence.
              const now =
                catalogues.get(subscription.id) ?? index(file, subscription.id, file.outdated);

              catalogues.set(subscription.id, now);

              return now;
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (loading.get(subscription.id)?.token === token)
                    loading.delete(subscription.id);
                }),
              ),
            ),
            scope,
          );

          running = { subscription, token, fiber };
          loading.set(subscription.id, running);
        }

        // Removal or a newer source can stop this owned read. A waiting caller still cancels
        // independently while awaiting it; only the read's own interruption means a cache miss.
        const result = yield* Fiber.await(running.fiber);

        if (Exit.isSuccess(result)) return result.value;

        if (Cause.hasInterruptsOnly(result.cause)) return null;

        return yield* Effect.failCause(result.cause);
      });

    const statusOf = (subscriptionId: string, shown: IndexedCatalogue | null): CatalogueStatus => {
      const failure = failures.get(subscriptionId);

      return {
        subscriptionId,
        channelCount: shown?.channels.length ?? 0,
        fetchedAt: shown?.fetchedAt ?? null,
        failure: failure?.error ?? null,
        failedAt: failure?.at ?? null,
      };
    };

    /** The viewer's channel choices as they apply to `lists`. */
    const viewerChoices = Effect.gen(function* () {
      const viewer = yield* viewingSettings(settings);
      const policy = yield* Effect.serviceOption(AdmittedKids);

      return policy._tag === "Some" && policy.value.approved !== null
        ? []
        : yield* viewer.channelChoices;
    });

    const ownOf = (lists: Combined) =>
      Effect.map(viewerChoices, (choices) => ownView(choices, lists));

    /** Whether Live TV's lists show channels for adults. */
    const adults = Effect.map(
      viewingPreferences(settings),
      (preferences) => preferences.adultTitles ?? false,
    );

    /** A subscription's status with its catalogue as the lists show it. */
    const statusNow = (subscription: SavedSubscription) =>
      Effect.gen(function* () {
        const found = yield* cached(subscription);

        const policy = yield* Effect.serviceOption(AdmittedKids);

        const shown =
          found &&
          (policy._tag === "Some" && policy.value.approved !== null
            ? admittedCatalogue(found, policy.value.approved)
            : (yield* adults)
              ? found
              : withoutAdults(found));

        return statusOf(subscription.id, shown);
      });

    const fetchAndStore = (source: Source, playlist?: PlaylistRefresh) =>
      Effect.gen(function* () {
        const refreshed = options.usage?.action("playlist_refreshed");
        const fetched = yield* complete(source, yield* cached(source), playlist);

        // Dropped when the subscription went, or its login changed, while it downloaded.
        if (!(yield* subscriptions.stands(source))) return yield* switched;

        const file: CatalogueFile = {
          version: 4,
          key: source.key,
          fetchedAt: yield* Clock.currentTimeMillis,
          ...defined({ importRevision: source.importRevision || undefined }),
          categories: fetched.categories,
          channels: fetched.channels,
        };

        // Written before it is used: the next start must not find an older catalogue on disk.
        // Native writes cannot be cancelled. Keep the refresh alive until this one settles.
        yield* Effect.uninterruptible(Effect.promise(() => writeJsonFile(cachePath(source), file)));

        // Nor is it shown for a subscription that went while it was written.
        if (!(yield* subscriptions.stands(source))) return yield* switched;
        catalogues.set(source.id, reindex(file, source.id, catalogues.get(source.id)));
        failures.delete(source.id);
        const status = yield* statusNow(source);
        yield* PubSub.publish(updates, status);
        refreshed?.();

        return status;
      }).pipe(
        fetchOne,
        diagnosed("catalogue"),
        Effect.tapError((failed) =>
          Effect.gen(function* () {
            // How a fetch ended under a login that changed since says nothing of the one saved.
            if (!(yield* subscriptions.stands(source))) return;
            failures.set(source.id, {
              error: failed.error,
              at: failures.get(source.id)?.at ?? (yield* Clock.currentTimeMillis),
            });
            yield* PubSub.publish(updates, yield* statusNow(source));
          }),
        ),
      );

    /** Fetches `source`'s catalogue, or joins the fetch under way for it with the same login. */
    const refreshOf = (
      source: Source,
      playlist?: PlaylistRefresh,
    ): Effect.Effect<CatalogueStatus, Failed> =>
      Effect.gen(function* () {
        if (!(yield* subscriptions.stands(source))) return yield* switched;
        const under = refreshing.get(source.id);

        if (under && !sameSource(source, under.source)) {
          // Leave ownership visible while its admitted write settles. Other refreshes must
          // wait too, then re-read the owner and the saved login before admitting another.
          yield* Fiber.interrupt(under.fiber);

          // An owner interrupted before its first run never installed its cleanup.
          if (refreshing.get(source.id) === under) refreshing.delete(source.id);

          return yield* refreshOf(source, playlist);
        }

        // A mapped combined refresh needs its own snapshot after an earlier independent fetch.
        // Unmapped Live has no titles to align and can keep joining the fetch already running.
        if (playlist && source.playlistMapped && under && sameSource(source, under.source)) {
          yield* Fiber.await(under.fiber);

          if (!(yield* subscriptions.stands(source))) return yield* switched;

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

        const exit = yield* Fiber.await(running.fiber);

        if (Exit.isSuccess(exit)) return exit.value;

        if (Cause.hasInterruptsOnly(exit.cause)) return yield* switched;

        return yield* Effect.failCause(exit.cause);
      });

    /**
     * Fetches the catalogue and checks it against the one in use. Explicit mapping can remove
     * every channel. Otherwise an empty list never replaces channels, and a much shorter one
     * only when a second fetch returns the same.
     */
    const complete = (
      source: Source,
      previous: IndexedCatalogue | null,
      playlist?: PlaylistRefresh,
    ) =>
      Effect.gen(function* () {
        const fetch = Effect.tryPromise({
          try: (signal) => source.provider.liveCatalogue(signal),
          catch: failedWith,
        });

        const fetched = playlist ? (yield* playlist.read).live : yield* fetch;
        const before = previous?.channels.length ?? 0;
        const received = fetched.channels.length;

        if (source.playlistMapped || before === 0 || received >= before * SHRINK_CONFIRM_SHARE)
          return fetched;

        if (received > 0) {
          yield* Effect.sleep(options.confirmDelay ?? SHRINK_CONFIRM_DELAY);
          const again = yield* fetch;
          const difference = Math.abs(again.channels.length - received);

          if (again.channels.length > 0 && difference <= Math.max(10, received * 0.05)) {
            return again;
          }
        }

        return yield* new Failed({
          error: { kind: "incomplete-catalogue", received, previous: before },
        });
      });

    /**
     * The catalogues there are, in the subscriptions' order. A subscription that has none yet
     * fetches its own beside what shows, and says when it is in; with nothing to show at all,
     * the call waits for the first fetches and fails as they did when none came.
     */
    const current = Effect.gen(function* () {
      const saved = yield* subscriptions.saved;
      const [first] = saved;

      if (!first) return yield* noSubscription;
      const found = yield* Effect.forEach(saved, cached);
      const loaded = found.flatMap((each) => each ?? []);
      const missing = (yield* subscriptions.sources).filter((each) => !catalogues.has(each.id));

      if (loaded.length > 0) {
        for (const source of missing) {
          // One that failed waits for its own Retry, or the next start.
          if (!failures.has(source.id))
            yield* Effect.forkIn(Effect.ignore(refreshOf(source)), scope);
        }

        return loaded;
      }

      const failed = yield* Effect.forEach(
        missing,
        (source) =>
          Effect.match(refreshOf(source), { onFailure: (cause) => cause, onSuccess: () => null }),
        { concurrency: "unbounded" },
      );

      const fetched = (yield* subscriptions.saved).flatMap((each) => catalogues.get(each.id) ?? []);

      if (fetched.length > 0) return fetched;

      return yield* failed.find((each) => each !== null) ??
        new Failed({ error: { kind: "needs-secret", subscriptionId: first.id } });
    });

    /** The lists `members` make, kept while the same catalogues make them. */
    const listsOf = (slot: keyof typeof made, members: readonly IndexedCatalogue[]) => {
      const kept = made[slot];

      if (kept && sameMembers(kept.members, members)) return kept;

      return (made[slot] = combine(members));
    };

    /**
     * The catalogues as Live TV shows them: channels for adults only while Settings shows titles
     * for adults, and never in search.
     */
    const visible = Effect.gen(function* () {
      const loaded = yield* current;

      const policy = yield* Effect.serviceOption(AdmittedKids);
      const approved = policy._tag === "Some" ? policy.value.approved : null;

      if (approved !== null) {
        const lists = listsOf(
          "kids",
          loaded.map((member) => admittedCatalogue(member, approved)),
        );

        return { lists, search: lists };
      }

      const search = listsOf("ordinary", loaded.map(withoutAdults));

      return { lists: (yield* adults) ? listsOf("all", loaded) : search, search };
    });

    /** The catalogue of `subscriptionId` among those the lists show, or `no-subscription`. */
    const memberOf = (subscriptionId: string) =>
      Effect.flatMap(visible, ({ lists }) => {
        const member = lists.members.find((each) => each.subscriptionId === subscriptionId);

        return member ? Effect.succeed({ member, lists }) : Effect.fail(noSubscription);
      });

    return {
      refresh: (subscriptionId: string, playlist?: PlaylistRefresh) =>
        playlist
          ? refreshOf(playlist.source, playlist)
          : Effect.flatMap(subscriptions.sourceOf(subscriptionId), (source) => refreshOf(source)),

      isStale: (subscriptionId: string, maxAge: Duration.Input) =>
        Effect.gen(function* () {
          const subscription = (yield* subscriptions.saved).find(
            (each) => each.id === subscriptionId,
          );

          const existing = subscription ? yield* cached(subscription) : null;
          const now = yield* Clock.currentTimeMillis;

          return (
            !existing ||
            existing.outdated ||
            existing.importRevision !== subscription?.importRevision ||
            now - existing.fetchedAt > Duration.toMillis(maxAge)
          );
        }),

      guideChannels: (subscriptionId: string) =>
        Effect.map(memberOf(subscriptionId), ({ member, lists }) => {
          const views = guideViews.get(lists) ?? new Map<string, CatalogueChannels>();
          guideViews.set(lists, views);
          const kept = views.get(subscriptionId);

          if (kept) return kept;

          const view: CatalogueChannels = {
            all: member.channels.map((channel) => lists.shown(channel)),
            searchNames: member.searchNames,
            channel: (channelId) => {
              const found = member.byId.get(channelId);

              return found && lists.shown(found);
            },
            // Of the whole catalogue: a channel the lists only hide is still the provider's.
            listed: (channelId) => catalogues.get(subscriptionId)?.byId.has(channelId) ?? false,
            guideIdsOf: member.guide.guideIdsOf,
          };

          views.set(subscriptionId, view);

          return view;
        }),

      status: Effect.flatMap(subscriptions.saved, (saved) => Effect.forEach(saved, statusNow)),

      categories: Effect.map(visible, ({ lists }) => lists.categories),

      browse: (query: LiveBrowseQuery) =>
        Effect.gen(function* () {
          const { lists, search } = yield* visible;

          return browse(
            query.visibility === "ordinary" ? search : lists,
            query,
            yield* ownOf(lists),
          );
        }),

      searchGroups: Effect.map(visible, ({ search }) => searchGroupCache(search.channels).groups),

      channels: (filter: ChannelFilter) =>
        Effect.gen(function* () {
          const { lists, search: searched } = yield* visible;
          const own = yield* ownOf(lists);
          const query = normalize(filter.query ?? "");

          // Those of a subscription that isn't saved are in no catalogue, whatever their ids.
          const asked = filter.channels?.flatMap((ref) => channelIn(lists, ref) ?? []);

          // Lists leave the viewer's hidden channels out; channels asked for by id are there.
          if (asked && !query) return own.all(plainChannels([...new Set(asked)].map(lists.shown)));

          if (asked)
            return own.listed(
              stampSearchGroups(
                matchingSearchGroups(searchIndex(searched.channels), asked)
                  .slice(0, SEARCH_LIMIT)
                  .flatMap((group) => group.copies),
                searched.channels,
              ),
            );

          if (query) {
            const results = search(searched.channels, filter.query ?? "");
            const named = own.named(filter.query ?? "", searched, results);

            return own.listed(
              named.length > 0
                ? [...stampSearchGroups(named, searched.channels), ...results]
                : results,
            );
          }

          if (!filter.category) return own.listed(plainChannels(lists.channels));

          return own.listed(plainChannels(lists.byCategory.get(ownedKey(filter.category)) ?? []));
        }),

      channel: (channel: OwnedId) =>
        Effect.gen(function* () {
          const { member, lists } = yield* memberOf(channel.subscriptionId);
          const found = member.byId.get(channel.id);

          if (!found)
            return yield* new Failed({
              error: { kind: "channel-not-found", channelId: channel.id },
            });

          return (yield* ownOf(lists)).shown(lists.shown(found));
        }),

      chosen: Effect.gen(function* () {
        const { lists } = yield* visible;
        const choices = yield* viewerChoices;
        const own = ownView(choices, lists);

        return choices.flatMap((choice): ChosenChannel[] => {
          const { subscriptionId, id } = choice.channel;
          const member = lists.members.find((each) => each.subscriptionId === subscriptionId);

          // Until its catalogue is read, or while its subscription isn't saved, nothing is known.
          if (!member) return [];
          const found = member.byId.get(id);

          if (found) return [{ choices: choice, channel: own.shown(lists.shown(found)) }];

          // Listed, but not for this viewer now: for adults while they are off, or not approved.
          if (catalogues.get(subscriptionId)?.byId.has(id)) return [];

          return [{ choices: choice, channel: null }];
        });
      }),

      choose: (channel: OwnedId, change: ChannelChoicesChange) =>
        Effect.gen(function* () {
          const { member, lists } = yield* memberOf(channel.subscriptionId);
          const found = member.byId.get(channel.id);

          if (!found) {
            // A channel its catalogue no longer lists keeps its choices until undone, as `chosen`
            // says; nothing else can change for it.
            if (
              !restoresAll(change) ||
              catalogues.get(channel.subscriptionId)?.byId.has(channel.id)
            )
              return yield* new Failed({
                error: { kind: "channel-not-found", channelId: channel.id },
              });

            const viewer = yield* viewingSettings(settings);
            yield* viewer.changeChannelChoices((choices) =>
              choices.filter((choice) => !sameOwned(choice.channel, channel)),
            );

            return null;
          }

          const fallbacks =
            change.fallbacks && (yield* fallbacksOf(change.fallbacks, found, lists));

          const viewer = yield* viewingSettings(settings);
          const mine = (choice: ChannelChoices) => isChoiceFor(choice, found);
          let full = false;

          const after = yield* viewer.changeChannelChoices((choices) => {
            const previous = choices.find(mine);

            // The change names the fallbacks the viewer sees. Saved ones they can't see now, as
            // for adults while those are off, stay for when they can, unless all is undone.
            const unseen = restoresAll(change)
              ? []
              : (previous?.fallbacks ?? []).filter((ref) => !channelIn(lists, ref));

            const saved = fallbacks && [...fallbacks, ...unseen];
            full = (saved?.length ?? 0) > FALLBACKS_MAX;

            if (full) return choices;

            const next = changedChoices(previous, found, {
              ...change,
              ...defined({ fallbacks: saved }),
            });

            return [...choices.filter((choice) => !mine(choice)), ...(next ? [next] : [])];
          });

          if (full)
            return yield* new Failed({
              error: {
                kind: "invalid-input",
                detail: t(
                  "This channel can't keep more fallback channels, counting those you can't see now.",
                ),
              },
            });

          return ownView(after, lists).shown(lists.shown(found));
        }),

      lookup: (subscriptionId: string) =>
        Effect.gen(function* () {
          const subscription = (yield* subscriptions.saved).find(
            (each) => each.id === subscriptionId,
          );

          if (subscription) yield* cached(subscription);

          return (channelId: string) =>
            subscription ? catalogues.get(subscriptionId)?.byId.get(channelId) : undefined;
        }),

      forget: (subscription: SavedSubscription) =>
        Effect.gen(function* () {
          // Logical removal already refuses new writers. Keep each existing owner visible
          // until it settles, including one being replaced after a login change.
          for (
            let refresh = refreshing.get(subscription.id);
            refresh;
            refresh = refreshing.get(subscription.id)
          ) {
            yield* Fiber.interrupt(refresh.fiber);

            if (refreshing.get(subscription.id) === refresh) refreshing.delete(subscription.id);
          }

          const pending = loading.get(subscription.id);
          loading.delete(subscription.id);

          if (pending) yield* Fiber.interrupt(pending.fiber);
          catalogues.delete(subscription.id);
          failures.delete(subscription.id);

          // An added subscription's cache went with its folder.
          if (subscription.original) {
            yield* Effect.promise(() => removeFile(cachePath(subscription)));
          }
        }),

      changes: Stream.fromPubSub(updates),
    };
  });
}

// Made when it fails, so it says so in the interface language of the moment.
const switched = Effect.failSync(
  () =>
    new Failed({
      error: { kind: "unexpected", detail: t("The subscription changed while loading channels.") },
    }),
);

function sameMembers(a: readonly IndexedCatalogue[], b: readonly IndexedCatalogue[]): boolean {
  return a.length === b.length && a.every((each, at) => each === b[at]);
}

/** The catalogue in `file` as the app shows it, its channels and categories `subscriptionId`'s. */
function index(file: CatalogueFile, subscriptionId: string, outdated: boolean): IndexedCatalogue {
  const { categories, streams } = normalizeCatalogue(file);
  const logical = liveChannels(streams);
  const { guideIds } = logical;
  // A channel is for adults when one of its streams is.
  const isAdult = adultIn(file.categories);
  const adultStreams = new Set(file.channels.filter(isAdult).map((channel) => channel.id));

  const joinedChannels = logical.channels.map((channel): LiveChannel =>
    channel.variants.some((variant) => adultStreams.has(variant.id))
      ? { subscriptionId, ...channel, adult: true }
      : { subscriptionId, ...channel },
  );

  const topics = browseCategories(file.categories);
  const streamById = new Map(streams.map((stream) => [stream.id, stream]));

  const channels = joinedChannels.map((channel) => ({
    ...channel,
    browse: browseMetadata(channel, topics, streamById),
  }));

  const byId = new Map<string, LiveChannel>();

  for (const channel of channels) {
    byId.set(channel.id, channel);

    for (const variant of channel.variants) byId.set(variant.id, channel);
  }

  // A channel shows in each of its streams' categories, once, where its first stream there is.
  const byCategory = new Map<string, LiveChannel[]>();
  const placed = new Set<string>();

  for (const stream of streams) {
    const channel = byId.get(stream.id);

    if (!channel) continue;

    for (const categoryId of stream.categoryIds) {
      const key = `${categoryId}\n${channel.id}`;

      if (placed.has(key)) continue;
      placed.add(key);
      const list = byCategory.get(categoryId);

      if (list) list.push(channel);
      else byCategory.set(categoryId, [channel]);
    }
  }

  return {
    file,
    subscriptionId,
    fetchedAt: file.fetchedAt,
    ...defined({ importRevision: file.importRevision || undefined }),
    outdated,
    categories: categories
      .map((category) => ({
        subscriptionId,
        ...category,
        channelCount: byCategory.get(category.id)?.length ?? 0,
        adult: isAdultCategory(category.name),
      }))
      .filter((category) => category.channelCount > 0),
    channels,
    byId,
    byCategory,
    searchNames: channels.map((channel) =>
      normalize(channel.variants.map((variant) => variant.name).join(" ")),
    ),
    titles: channels.map((channel) => normalize(channel.title)),
    guide: {
      guideIdsOf: (channelId) => guideIds.get(byId.get(channelId)?.id ?? channelId) ?? [],
    },
  };
}

/**
 * The catalogue just fetched in `file`. Indexing a large one holds up the main process for a
 * second, so when `previous` was made from exactly these channels and categories, its index and
 * lists are kept and only what says when and how they were fetched is new. The index shares its
 * text with the lists it was made from, so holding the new ones beside it would take more memory.
 */
function reindex(
  file: CatalogueFile,
  subscriptionId: string,
  previous: IndexedCatalogue | undefined,
): IndexedCatalogue {
  if (!previous || !sameLists(previous.file, file)) return index(file, subscriptionId, false);

  const { importRevision: _importRevision, ...kept } = previous;
  const { categories, channels } = previous.file;

  return {
    ...kept,
    file: { ...file, categories, channels },
    fetchedAt: file.fetchedAt,
    ...defined({ importRevision: file.importRevision || undefined }),
    outdated: false,
  };
}

/** Whether two lists are the same in every field of every channel and category, and in order. */
function sameLists(a: LiveCatalogue, b: LiveCatalogue): boolean {
  return (
    a.channels.length === b.channels.length &&
    a.categories.length === b.categories.length &&
    a.categories.every(({ id, name }, at) => {
      const other = b.categories[at];

      return id === other?.id && name === other.name;
    }) &&
    a.channels.every((channel, at) => sameChannel(channel, b.channels[at]))
  );
}

// Field by field: node's `isDeepStrictEqual` is slow enough to notice on a long list that changed.
function sameChannel(a: ProviderChannel, b: ProviderChannel | undefined): boolean {
  return (
    a.id === b?.id &&
    a.name === b.name &&
    a.number === b.number &&
    a.logoUrl === b.logoUrl &&
    a.guideId === b.guideId &&
    a.adult === b.adult &&
    a.catchupDays === b.catchupDays &&
    a.categoryIds.length === b.categoryIds.length &&
    a.categoryIds.every((id, at) => id === b.categoryIds[at])
  );
}

/** The catalogue without channels for adults, kept per catalogue once worked out. */
const adultless = new WeakMap<IndexedCatalogue, IndexedCatalogue>();

/** The catalogue without channels for adults, nor the categories left empty without them. */
function withoutAdults(found: IndexedCatalogue): IndexedCatalogue {
  if (!found.channels.some((channel) => channel.adult)) return found;
  const known = adultless.get(found);

  if (known) return known;
  const kept = (channel: LiveChannel | undefined) => channel !== undefined && !channel.adult;
  const keep = [...found.channels.keys()].filter((at) => kept(found.channels[at]));

  const byCategory = new Map(
    [...found.byCategory].map(([id, channels]) => [id, channels.filter(kept)] as const),
  );

  const made: IndexedCatalogue = {
    ...found,
    categories: found.categories
      .map((category) => ({ ...category, channelCount: byCategory.get(category.id)?.length ?? 0 }))
      .filter((category) => category.channelCount > 0),
    channels: found.channels.filter(kept),
    byId: new Map([...found.byId].filter(([, channel]) => kept(channel))),
    byCategory,
    searchNames: keep.map((at) => found.searchNames[at] ?? ""),
    titles: keep.map((at) => found.titles[at] ?? ""),
    guide: {
      guideIdsOf: (channelId) =>
        kept(found.byId.get(channelId)) ? found.guide.guideIdsOf(channelId) : [],
    },
  };

  adultless.set(found, made);

  return made;
}

/**
 * The lists the catalogues make together, in their order. A channel is marked `ambiguous` when
 * another subscription lists one that shows under the same name: nothing else would tell the two
 * apart. Categories of several subscriptions show as one when their country, the name they show
 * under and whether they are named for adults all agree, and keep whose each one is underneath.
 */
function combine(members: readonly IndexedCatalogue[]): Combined {
  /** Which subscription lists a name, or null once a second one does. */
  const listedBy = new Map<string, string | null>();

  for (const { subscriptionId, titles } of members) {
    for (const title of titles) {
      const owner = listedBy.get(title);

      if (owner === undefined) listedBy.set(title, subscriptionId);
      else if (owner !== subscriptionId) listedBy.set(title, null);
    }
  }

  const marked = new Map<LiveChannel, LiveChannel>();

  for (const { channels, titles } of members) {
    for (const [at, channel] of channels.entries()) {
      if (listedBy.get(titles[at] ?? "") === null)
        marked.set(channel, { ...channel, ambiguous: true });
    }
  }

  const shown = (channel: LiveChannel) => marked.get(channel) ?? channel;

  /** A subscription's channels as lists show them: its own array while none of them is marked. */
  const shownAll = (channels: readonly LiveChannel[]) =>
    marked.size === 0 ? channels : channels.map(shown);

  const joined = new Map<string, { category: Category; channels: Set<LiveChannel> }>();

  for (const member of members) {
    for (const { adult, ...category } of member.categories) {
      const listed = shownAll(member.byCategory.get(category.id) ?? []);
      const key = `${category.group ?? ""}\n${category.title}\n${adult}`;
      const known = joined.get(key);

      if (!known) {
        joined.set(key, {
          category: { ...category, members: [ownedId(category)] },
          channels: new Set(listed),
        });
        continue;
      }

      // A channel may belong to several raw categories that show under the same name.
      for (const channel of listed) known.channels.add(channel);
      known.category = {
        ...known.category,
        channelCount: known.channels.size,
        members: [...known.category.members, ownedId(category)],
      };
    }
  }

  const byCategory = new Map<string, readonly LiveChannel[]>();

  for (const { category, channels } of joined.values()) {
    const listed = [...channels];

    for (const member of category.members) byCategory.set(ownedKey(member), listed);
  }

  const [only] = members;

  return {
    members,
    categories: [...joined.values()].map(({ category }) => category),
    byCategory,
    channels:
      only && members.length === 1
        ? shownAll(only.channels)
        : members.flatMap((each) => shownAll(each.channels)),
    searchNames:
      only && members.length === 1 ? only.searchNames : members.flatMap((each) => each.searchNames),
    shown,
  };
}

/** Independent name fields for relevance; guide mapping keeps its existing folded-name contract. */
const rankedNames = new WeakMap<readonly LiveChannel[], readonly SearchNames[]>();

/**
 * Every query word must appear among the channel's names. Exact names precede prefixes, word
 * starts and substrings, with the displayed name preferred within a tier. Ties keep the
 * subscriptions' order, and within one its provider's. Grouping still uses the whole catalogue.
 */
function search(channels: readonly LiveChannel[], query: string): readonly LiveChannel[] {
  const asked = nameQuery(query);
  let names = rankedNames.get(channels);

  if (!names) {
    names = channels.map((channel) =>
      indexNames(
        channel.title,
        channel.variants.map((variant) => variant.name),
      ),
    );
    rankedNames.set(channels, names);
  }

  const ranked: { channel: LiveChannel; rank: number; order: number }[] = [];

  for (const [order, channel] of channels.entries()) {
    const fields = names[order];
    const rank = fields && scoreNames(asked, fields);

    if (rank === undefined) continue;
    ranked.push({ channel, rank, order });
  }

  ranked.sort((a, b) => a.rank - b.rank || a.order - b.order);

  // Limit display groups, retaining all their real copies and stream variants.
  const groups = matchingSearchGroups(
    searchIndex(channels),
    ranked.map((entry) => entry.channel),
  ).slice(0, SEARCH_LIMIT);

  const copies = groups.flatMap((group) => group.copies);
  const selected = new Set(copies.map(ownedKey));

  const matched = ranked.flatMap(({ channel }) =>
    selected.has(ownedKey(channel)) ? [channel] : [],
  );

  const matchedKeys = new Set(matched.map(ownedKey));

  return stampSearchGroups(
    [...matched, ...copies.filter((channel) => !matchedKeys.has(ownedKey(channel)))],
    channels,
  );
}

const plainResponses = new WeakMap<readonly LiveChannel[], readonly LiveChannel[]>();

/** Ordinary lists need neither display groups nor canonical grouping identities. */
function plainChannels(channels: readonly LiveChannel[]): readonly LiveChannel[] {
  let response = plainResponses.get(channels);

  if (!response) {
    response = channels.map(({ searchIdentity: _identity, ...channel }) => channel);
    plainResponses.set(channels, response);
  }

  return response;
}

const searchIndexes = new WeakMap<readonly LiveChannel[], LiveSearchIndex>();

const stampedSearchResponses = new WeakMap<
  LiveSearchIndex,
  {
    readonly groups: LiveSearchGroups;
    readonly stamps: Readonly<Record<string, LiveSearchStamp>>;
  }
>();

/** One lazy authority per catalogue, shared by stamp-only and channel search responses. */
function searchGroupCache(all: readonly LiveChannel[]) {
  const index = searchIndex(all);
  let cache = stampedSearchResponses.get(index);

  if (!cache) {
    const groups = index.groups
      .filter((group) => group.copies.length > 1)
      .map((group) => ({ key: group.key, copies: group.copies.map(ownedKey) }));

    cache = {
      groups,
      stamps: Object.fromEntries(
        groups.flatMap(({ key, copies }) =>
          copies.map((id, order) => [id, { key, order }] as const),
        ),
      ),
    };
    stampedSearchResponses.set(index, cache);
  }

  return cache;
}

/** List subsets carry full-catalogue grouping. Identity stays on canonical playback channels. */
function stampSearchGroups(
  channels: readonly LiveChannel[],
  all: readonly LiveChannel[],
): readonly LiveChannel[] {
  const cache = searchGroupCache(all);

  return channels.map(({ searchIdentity: _identity, ...channel }) => ({
    ...channel,
    searchGroup: cache.stamps[ownedKey(channel)] ?? { key: ownedKey(channel), order: 0 },
  }));
}

function searchIndex(channels: readonly LiveChannel[]): LiveSearchIndex {
  let index = searchIndexes.get(channels);

  if (!index) {
    index = indexLiveSearch(channels);
    searchIndexes.set(channels, index);
  }

  return index;
}

function browse(lists: Combined, query: LiveBrowseQuery, own: OwnView): LiveBrowseResult {
  const { scope, filters } = query;

  const scoped =
    scope.kind === "all"
      ? lists.channels
      : scope.kind === "category"
        ? (lists.byCategory.get(ownedKey(scope.category)) ?? [])
        : [
            ...new Set(
              scope.channels.flatMap(({ subscriptionId, id }) => {
                // Personal lists reuse the accepted source's lookup for just the requested ids.
                const channel = lists.members
                  .find((member) => member.subscriptionId === subscriptionId)
                  ?.byId.get(id);

                return channel ? lists.shown(channel) : [];
              }),
            ),
          ];

  // Counted as the viewer's lists show them, without their hidden channels.
  const channels = own.listed(scoped);

  const facets = {
    browseTopics: new Map<string, number>(),
    countries: new Map<string, number>(),
    languages: new Map<string, number>(),
    subscriptions: new Map<string, number>(),
  };

  const counts = { browseTopics: 0, countries: 0, languages: 0, subscriptions: 0 };

  const filtered =
    filters.browseTopics.length > 0 ||
    filters.countries.length > 0 ||
    filters.languages.length > 0 ||
    filters.subscriptions.length > 0;

  const selected: LiveChannel[] = [];
  let total = 0;

  for (const channel of channels) {
    const topics = channel.browse?.topics ?? ["other"];
    const country = channel.browse?.country;
    const language = channel.browse?.language;

    const topicMatches =
      filters.browseTopics.length === 0 ||
      topics.some((id) => filters.browseTopics.some((asked) => asked === id));

    const countryMatches =
      filters.countries.length === 0 || (!!country && filters.countries.includes(country));

    const languageMatches =
      filters.languages.length === 0 || (!!language && filters.languages.includes(language));

    const sourceMatches =
      filters.subscriptions.length === 0 || filters.subscriptions.includes(channel.subscriptionId);

    if (topicMatches) total++;

    if (filtered && topicMatches && countryMatches && languageMatches && sourceMatches)
      selected.push(channel);

    // Each facet applies the other three filters. Keep the finite dimensions explicit rather
    // than allocating an object and four entry arrays for every channel.
    if (countryMatches && languageMatches && sourceMatches) {
      counts.browseTopics++;

      for (const topic of topics)
        facets.browseTopics.set(topic, (facets.browseTopics.get(topic) ?? 0) + 1);
    }

    if (topicMatches && languageMatches && sourceMatches) {
      counts.countries++;

      if (country) facets.countries.set(country, (facets.countries.get(country) ?? 0) + 1);
    }

    if (topicMatches && countryMatches && sourceMatches) {
      counts.languages++;

      if (language) facets.languages.set(language, (facets.languages.get(language) ?? 0) + 1);
    }

    if (topicMatches && countryMatches && languageMatches) {
      counts.subscriptions++;
      facets.subscriptions.set(
        channel.subscriptionId,
        (facets.subscriptions.get(channel.subscriptionId) ?? 0) + 1,
      );
    }
  }

  const counted = (values: ReadonlyMap<string, number>): readonly BrowseFacet[] =>
    [...values].map(([value, count]) => ({ value, count }));

  return {
    // An unfiltered accepted list also reuses its existing plain-response cache.
    channels: plainChannels(filtered ? selected : channels),
    total,
    counts,
    facets: {
      browseTopics: counted(facets.browseTopics),
      countries: counted(facets.countries),
      languages: counted(facets.languages),
      subscriptions: counted(facets.subscriptions),
    },
  };
}

/** The viewer's channel choices applied to the channels of one `Combined`. */
interface OwnView {
  /** The channel with what the viewer chose for it: their name and number, fallbacks to play. */
  readonly shown: (channel: LiveChannel) => LiveChannel;
  /** `channels` each `shown`: the same array when the viewer chose nothing for any. */
  readonly all: (channels: readonly LiveChannel[]) => readonly LiveChannel[];
  /** `channels` as lists show them: `all`, without the channels the viewer hid. */
  readonly listed: (channels: readonly LiveChannel[]) => readonly LiveChannel[];
  /**
   * The channels of `within` whose name the viewer gave holds every word of `query`, and which
   * `results` don't have: search's index knows only the provider's names.
   */
  readonly named: (
    query: string,
    within: Combined,
    results: readonly LiveChannel[],
  ) => readonly LiveChannel[];
}

/** The channel `choice` is for: it names the channel's id or one of its streams'. */
function isChoiceFor(choice: ChannelChoices, channel: LiveChannel): boolean {
  const { subscriptionId, id } = choice.channel;

  return (
    subscriptionId === channel.subscriptionId &&
    (id === channel.id || channel.variants.some((variant) => variant.id === id))
  );
}

/** A channel of `lists` by its id or any of its streams'. */
function channelIn(lists: Combined, { subscriptionId, id }: OwnedId): LiveChannel | undefined {
  return lists.members.find((each) => each.subscriptionId === subscriptionId)?.byId.get(id);
}

function ownView(choices: readonly ChannelChoices[], lists: Combined): OwnView {
  const byKey = new Map(choices.map((choice) => [ownedKey(choice.channel), choice]));

  const choiceOf = (channel: LiveChannel) =>
    byKey.get(ownedKey(channel)) ??
    channel.variants
      .map((variant) =>
        byKey.get(ownedKey({ subscriptionId: channel.subscriptionId, id: variant.id })),
      )
      .find((choice) => choice !== undefined);

  const shown = (channel: LiveChannel): LiveChannel => {
    const choice = choiceOf(channel);

    if (!choice) return channel;
    const { name, number, hidden, audio, subtitles } = choice;

    // Only fallbacks the viewer may play now: listed, shown to them and not this channel itself.
    const fallbacks = (choice.fallbacks ?? []).flatMap((ref) => {
      const found = channelIn(lists, ref);

      return found && !sameOwned(found, channel) ? [ownedId(found)] : [];
    });

    const choices = {
      ...defined({ name, number, hidden, audio, subtitles }),
      ...(fallbacks.length > 0 && { fallbacks }),
    };

    if (Object.keys(choices).length === 0) return channel;
    const renamed = choices.name !== undefined || choices.number !== undefined;

    return {
      ...channel,
      title: choices.name ?? channel.title,
      number: choices.number ?? channel.number,
      choices,
      ...(renamed && { provided: { title: channel.title, number: channel.number } }),
    };
  };

  const all = (channels: readonly LiveChannel[]) => {
    if (byKey.size === 0) return channels;
    const each = channels.map(shown);

    return each.some((channel, at) => channel !== channels[at]) ? each : channels;
  };

  const listed = (channels: readonly LiveChannel[]) => {
    const each = all(channels);

    return each === channels || !each.some((channel) => channel.choices?.hidden)
      ? each
      : each.filter((channel) => !channel.choices?.hidden);
  };

  return {
    shown,
    all,
    listed,
    named: (query, within, results) => {
      const words = normalize(query).split(" ").filter(Boolean);

      return choices.flatMap((choice) => {
        const name = choice.name && normalize(choice.name);

        if (!name || !words.every((word) => name.includes(word))) return [];
        const found = channelIn(within, choice.channel);

        return found && !results.some((each) => sameOwned(each, found))
          ? [within.shown(found)]
          : [];
      });
    },
  };
}

/**
 * The fallbacks `refs` name, each by its channel's own id and once, or a failure when one isn't
 * a channel of `lists` or is `channel` itself.
 */
function fallbacksOf(refs: readonly OwnedId[], channel: LiveChannel, lists: Combined) {
  return Effect.gen(function* () {
    const fallbacks: OwnedId[] = [];

    for (const ref of refs) {
      const found = channelIn(lists, ref);

      if (!found)
        return yield* new Failed({ error: { kind: "channel-not-found", channelId: ref.id } });

      if (sameOwned(found, channel))
        return yield* new Failed({
          error: { kind: "invalid-input", detail: t("A channel can't be its own fallback.") },
        });

      if (!fallbacks.some((each) => sameOwned(each, found))) fallbacks.push(ownedId(found));
    }

    return fallbacks;
  });
}

/** Whether `change` undoes every choice, as `RESTORE_CHANNEL` does. */
function restoresAll(change: ChannelChoicesChange): boolean {
  return (
    (change.name === null || change.name?.trim() === "") &&
    change.number === null &&
    change.hidden === false &&
    change.fallbacks?.length === 0 &&
    change.audio === null &&
    change.subtitles === null
  );
}

/**
 * `previous` with `change` made to it for `channel`, by the channel's own id, or null when
 * nothing is left chosen. Keys a later release added stay.
 */
function changedChoices(
  previous: ChannelChoices | undefined,
  channel: LiveChannel,
  change: ChannelChoicesChange,
): ChannelChoices | null {
  const {
    channel: _channel,
    name: _name,
    number: _number,
    hidden: _hidden,
    fallbacks: _fallbacks,
    audio: _audio,
    subtitles: _subtitles,
    ...later
  } = previous ?? { channel };

  /** What `change` asks of `key`, null restoring it, or what `previous` had when it asks nothing. */
  const field = <V>(
    key: keyof ChannelChoicesChange,
    asked: V | null | undefined,
    before: V | undefined,
  ) => (key in change ? (asked ?? undefined) : before);

  const name = change.name?.trim();

  const chosen = defined({
    name: field("name", name && name !== channel.title ? name : null, previous?.name),
    number: field(
      "number",
      change.number !== channel.number ? change.number : null,
      previous?.number,
    ),
    hidden: field("hidden", change.hidden ? (true as const) : null, previous?.hidden),
    fallbacks: field(
      "fallbacks",
      change.fallbacks?.length ? change.fallbacks : null,
      previous?.fallbacks,
    ),
    audio: field("audio", change.audio, previous?.audio),
    subtitles: field("subtitles", change.subtitles, previous?.subtitles),
  });

  return Object.keys(chosen).length > 0 || Object.keys(later).length > 0
    ? { ...later, ...chosen, channel: ownedId(channel) }
    : null;
}

/** Each catalogue as last made for a kids viewer, and the ids of its channels approved then. */
const admitted = new WeakMap<
  IndexedCatalogue,
  { readonly ids: readonly string[]; readonly made: IndexedCatalogue }
>();

/**
 * Rebuild from admitted provider streams before deriving names, groups, guide IDs or facets. Kept
 * while exactly the same channels are approved: the ids are compared with a copy only this holds,
 * so nothing a caller does to `approved` reaches another request.
 */
function admittedCatalogue(
  member: IndexedCatalogue,
  approved: readonly KidsApproval[],
): IndexedCatalogue {
  const ids = approved.flatMap((each) =>
    each.kind === "channel" && each.subscriptionId === member.subscriptionId ? [each.id] : [],
  );

  const known = admitted.get(member);

  if (known && known.ids.length === ids.length && known.ids.every((id, at) => id === ids[at]))
    return known.made;
  const isAdult = adultIn(member.file.categories);
  const allowed = new Set(ids);

  const made = index(
    {
      ...member.file,
      channels: member.file.channels.filter(
        (channel) => !isAdult(channel) && allowed.has(channel.id),
      ),
    },
    member.subscriptionId,
    member.outdated,
  );

  admitted.set(member, { ids, made });

  return made;
}
