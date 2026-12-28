import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import { defined } from "@mrstreamer/core/defined";
import { ViewingErasure } from "@mrstreamer/core/viewing/service";
import type { OnDemandStatus, Title } from "@mrstreamer/contracts/ondemand";
import { t } from "@mrstreamer/core/i18n";
import { Failed } from "@mrstreamer/core/failure";
import { sameProfile, type ActiveProfile } from "@mrstreamer/contracts/profiles";
import { ownedKey } from "@mrstreamer/contracts/subscription";
import {
  changedTitles,
  collectionKey,
  isManual,
  type CollectionChange,
  type CollectionIdentity,
  type CollectionPage,
  type CollectionSummary,
  type CollectionTitle,
  type PersonalCollection,
} from "@mrstreamer/contracts/collections";
import { CollectionsStore, type StoredTitle } from "../platform/collections-store.ts";
import { OnDemand } from "./ondemand.ts";
import { AdmittedSettings, Settings } from "./preferences.ts";
import { AdmittedKids, allowsApproval } from "./profile-policy.ts";
import { Subscriptions, type SavedSubscription } from "./subscription.ts";

/** Main-process captured policy only. An empty approval list denies every member. */
export interface CollectionVisibility {
  readonly owner: ActiveProfile;
  readonly adult: boolean;
  readonly sources: readonly Pick<SavedSubscription, "id" | "key">[];
  readonly approved: "all" | readonly CollectionIdentity[];
  /**
   * Successfully read, exact ungrouped source rows. Pending or failed reads must refuse the
   * request upstream with a retryable failure, never supply an empty successful catalogue.
   * Filter before selecting labels or counting members.
   */
  readonly catalogue: readonly (CollectionTitle & { readonly title?: Title })[];
  /** Current rule results from the admitted catalogue; never persisted as manual members. */
  readonly smart?: ReadonlyMap<string, SmartPage>;
}

/**
 * What a smart collection's rules match now: how many titles, with only those of the page asked
 * for. The lists count only what the viewer may see, so of `total` just `titles` are checked again.
 */
interface SmartPage {
  readonly total: number;
  readonly titles: readonly CollectionTitle[];
}

/** The subscriptions whose lists are loaded. */
const loadedIn = ({ lists }: OnDemandStatus) =>
  lists.filter((list) => list.fetchedAt !== null).map((list) => list.subscriptionId);

/** Refuses a page no collection has, before anything is read for it. */
const checkPage = (offset: number, limit: number) =>
  Number.isSafeInteger(offset) &&
  offset >= 0 &&
  Number.isSafeInteger(limit) &&
  limit >= 1 &&
  limit <= 200
    ? Effect.void
    : Effect.fail(new Failed({ error: { kind: "list-changed" } }));

/**
 * Bind once to an admitted profile store and lifecycle guard. Each request supplies its captured
 * visibility; neither this module nor a suspended operation resolves the active owner again.
 * The guard must invalidate on profile/policy revision, source erasure and deletion.
 * `Collections` below supplies that visibility from the admitted context and publishes changes.
 */
export function makeCollections(
  store: CollectionsStore["Service"],
  admitted: ActiveProfile,
  current: () => boolean,
) {
  const owner = { ...admitted };

  const refused = () =>
    new Failed({
      error: {
        kind: "unexpected",
        detail: t("Collection admission has ended; retry the request."),
      },
    });

  const check = (visibility: CollectionVisibility) => {
    if (!sameProfile(owner, visibility.owner) || !current()) throw refused();
  };

  // Copy caller-owned arrays before the first await, including their identity records.
  const capture = (visibility: CollectionVisibility) => {
    check(visibility);
    const sources = visibility.sources.map((source) => ({ id: source.id, key: source.key }));

    const approved =
      visibility.approved === "all" ? null : new Set(visibility.approved.map(collectionKey));

    const allows = (title: CollectionIdentity) =>
      sources.some((source) => source.id === title.sourceId) &&
      (approved === null || approved.has(collectionKey(title)));

    const catalogue = new Map(
      visibility.catalogue.filter(allows).map((title) => [
        collectionKey(title),
        {
          sourceId: title.sourceId,
          kind: title.kind,
          titleId: title.titleId,
          name: title.name,
          year: title.year,
          adult: title.adult !== false,
          ...defined({ title: title.title }),
        },
      ]),
    );

    const stored = (title: CollectionIdentity) => {
      const source = sources.find((source) => source.id === title.sourceId);

      if (!source) throw new Failed({ error: { kind: "no-subscription" } });

      return { account: source.key, kind: title.kind, titleId: title.titleId };
    };

    const adult = visibility.adult;

    const visible = (saved: StoredTitle) => {
      const source = sources.find((source) => source.key === saved.account);

      if (!source) return null;
      const { account: _, ...facts } = saved;
      const identity = { ...facts, sourceId: source.id };

      if (!allows(identity)) return null;
      const title = catalogue.get(collectionKey(identity));

      if (!adult && (saved.adult !== false || title?.adult === true)) return null;

      return { ...(title ?? identity), available: title !== undefined };
    };

    const smart = new Map(
      [...(visibility.smart ?? [])].map(([id, { total, titles }]) => {
        const members = titles
          .filter((title) => allows(title) && (adult || title.adult === false))
          .map((title) => ({
            ...title,
            available: true,
            ...defined({ title: catalogue.get(collectionKey(title))?.title }),
          }));

        return [id, { total: total - (titles.length - members.length), members }];
      }),
    );

    return { allows, catalogue, stored, visible, adult, smart };
  };

  const attempt = <A>(run: () => A) =>
    Effect.try({ try: run, catch: (cause) => (cause instanceof Failed ? cause : refused()) });

  const read = (visibility: CollectionVisibility) =>
    Effect.gen(function* () {
      const captured = yield* attempt(() => capture(visibility));
      const lists = yield* store.read;
      yield* attempt(() => {
        if (!current()) throw refused();
      });

      return lists.map((list) => {
        // A smart collection's members are the page asked for already, not all it holds.
        if (list.rules)
          return { ...list, ...(captured.smart.get(list.id) ?? { total: 0, members: [] }) };

        const members = list.members.flatMap((saved) => {
          const member = captured.visible(saved);

          return member ? [member] : [];
        });

        return { ...list, total: members.length, members };
      });
    });

  return {
    list: (visibility: CollectionVisibility) =>
      Effect.map(read(visibility), (lists) =>
        lists.map(({ id, name, total, rules, withheld }) => ({
          id,
          name,
          ...defined({ rules, withheld }),
          total,
        })),
      ),
    page: (
      visibility: CollectionVisibility,
      id: string,
      offset = 0,
      limit = 48,
    ): Effect.Effect<CollectionPage, Failed> =>
      Effect.gen(function* () {
        yield* checkPage(offset, limit);
        const lists = yield* read(visibility);
        const list = lists.find((list) => list.id === id);

        if (!list) return yield* new Failed({ error: { kind: "no-list" } });

        return {
          total: list.total,
          members: list.rules ? list.members : list.members.slice(offset, offset + limit),
        };
      }),
    /** The manual lists that hold `title`. */
    memberships: (visibility: CollectionVisibility, title: CollectionIdentity) =>
      Effect.map(read(visibility), (lists) =>
        lists.flatMap((list) =>
          isManual(list) &&
          list.members.some((member) => collectionKey(member) === collectionKey(title))
            ? [list.id]
            : [],
        ),
      ),
    change: (visibility: CollectionVisibility, change: CollectionChange) =>
      Effect.gen(function* () {
        const captured = yield* attempt(() => capture(visibility));
        // Snapshot command data too; queued callers cannot retarget a member across an await.
        const command = structuredClone(change);

        if (command.kind === "member" && !captured.allows(command.title))
          return yield* new Failed({
            error: { kind: "title-not-found", titleId: command.title.titleId },
          });

        if (
          command.kind === "order-members" &&
          command.titles.some((title) => !captured.allows(title))
        )
          return yield* new Failed({ error: { kind: "list-changed" } });

        // The store checks the guard inside its transaction; once committed, the change is stored.
        if (command.kind === "member") {
          const known = captured.catalogue.get(collectionKey(command.title));

          // Display fields in a command cannot authorize or lower a saved restriction.
          if (command.present && (!known || (!captured.adult && known.adult !== false)))
            return yield* new Failed({
              error: { kind: "title-not-found", titleId: command.title.titleId },
            });

          const title = known ?? command.title;
          yield* store.change(
            {
              ...command,
              title: {
                ...captured.stored(command.title),
                name: title.name,
                year: title.year,
                adult: title.adult !== false,
              },
            },
            current,
          );
        } else if (command.kind === "order-members") {
          yield* store.change(
            {
              ...command,
              titles: command.titles.map(captured.stored),
              visible: (title) => captured.visible(title) !== null,
            },
            current,
          );
        } else yield* store.change(command, current);
      }),
  };
}

/** Durable policy guard captured by the public handler, never resolved from the active profile. */
export class CollectionCurrent extends Context.Service<
  CollectionCurrent,
  { readonly check: Effect.Effect<void, Failed> }
>()("mrstreamer/CollectionCurrent") {}

/** Public personal collections. Requires the real admitted context, including for adult requests. */
export class Collections extends Context.Service<
  Collections,
  {
    readonly list: Effect.Effect<readonly CollectionSummary[], Failed>;
    readonly page: (
      id: string,
      offset: number,
      limit: number,
    ) => Effect.Effect<CollectionPage, Failed>;
    readonly memberships: (title: CollectionIdentity) => Effect.Effect<readonly string[], Failed>;
    readonly change: (change: CollectionChange) => Effect.Effect<void, Failed>;
    /** Subscribes in the caller's scope; later changes are buffered until consumed. */
    readonly profileChanges: Effect.Effect<Stream.Stream<ActiveProfile>, never, Scope.Scope>;
  }
>()("mrstreamer/Collections") {
  static readonly layer = Layer.effect(
    Collections,
    Effect.gen(function* () {
      const store = yield* CollectionsStore;
      const subscriptions = yield* Subscriptions;
      const onDemand = yield* OnDemand;
      const settings = yield* Settings;
      const changes = yield* PubSub.unbounded<ActiveProfile>();

      const unavailable = () =>
        new Failed({
          error: {
            kind: "unexpected",
            detail: t("Collection catalogue is unavailable; retry the request."),
          },
        });

      /**
       * What a request may see of the lists: the `extra` titles, and for the collections it `reads`
       * each manual one's members and a `page` of each smart one's matches, which by default counts
       * them without any. Nothing is looked up for the other collections.
       */
      const request = (
        reads: (list: PersonalCollection) => boolean,
        {
          extra = [],
          page = { offset: 0, limit: 0 },
        }: {
          readonly extra?: readonly CollectionIdentity[];
          readonly page?: { readonly offset: number; readonly limit: number };
        } = {},
      ) =>
        Effect.gen(function* () {
          const policy = yield* Effect.serviceOption(CollectionCurrent);

          if (policy._tag === "None") return yield* unavailable();
          yield* policy.value.check;
          const admission = yield* Effect.serviceOption(AdmittedSettings);
          const kids = yield* Effect.serviceOption(AdmittedKids);
          const erasure = yield* Effect.serviceOption(ViewingErasure);

          if (admission._tag === "None" || kids._tag === "None" || erasure._tag === "None")
            return yield* unavailable();
          const { owner, current } = admission.value;
          const approved = kids.value.approved;
          // Before the subscriptions are read, so none can join unnoticed in between.
          const joinedOrLeft = subscriptions.changesNow();
          const sources = yield* subscriptions.saved;

          let catalogueCurrent: Effect.Effect<void, Failed> = Effect.void;

          const stands = () =>
            current() &&
            Exit.isSuccess(Effect.runSyncExit(catalogueCurrent)) &&
            // The admitted policy read is synchronous. Recheck it inside the SQLite write
            // transaction too, under the existing profile permit, after suspended catalogue work.
            Exit.isSuccess(Effect.runSyncExit(policy.value.check)) &&
            sources.every(
              (source) => subscriptions.standsNow(source) && erasure.value.current(source.key),
            );

          if (!stands()) return yield* unavailable();
          const saved = yield* store.read;
          const read = saved.filter(reads);

          const identities = [
            ...extra,
            ...read.flatMap((list) =>
              list.members.flatMap((member) => {
                const source = sources.find((source) => source.key === member.account);

                return source
                  ? [{ sourceId: source.id, kind: member.kind, titleId: member.titleId }]
                  : [];
              }),
            ),
          ];

          const permitted = identities.filter((identity) =>
            allowsApproval(approved, {
              kind: identity.kind,
              subscriptionId: identity.sourceId,
              id: identity.titleId,
            }),
          );

          const adult = approved === null && ((yield* settings.get).adultTitles ?? false);
          const catalogue: (CollectionTitle & { readonly title: Title })[] = [];

          // Each exact saved version is read alone. The existing catalogue admission filters before
          // grouping and artwork; a sibling version must never become this member's primary.
          const statuses = yield* onDemand.status;

          const loadedSources = loadedIn(statuses);

          const evaluating = read.filter((list) => list.rules);

          const snapshot = yield* onDemand.catalogueSnapshot(
            evaluating.length > 0
              ? [...permitted.map((identity) => identity.sourceId), ...loadedSources]
              : permitted.map((identity) => identity.sourceId),
          );

          catalogueCurrent = snapshot.current;

          const wanted = [
            ...new Map(permitted.map((item) => [collectionKey(item), item])).values(),
          ].map((identity) => ({
            identity,
            version: { subscriptionId: identity.sourceId, id: identity.titleId },
          }));

          if (wanted.some(({ version }) => !loadedSources.includes(version.subscriptionId)))
            return yield* unavailable();

          for (const kind of ["movie", "series"] as const) {
            const asked = wanted.filter(({ identity }) => identity.kind === kind);
            const versions = asked.map(({ version }) => version);

            const titles = yield* onDemand.titles(kind, versions, true).pipe(
              Effect.provideService(AdmittedKids, {
                approved: versions.map((version) => ({ kind, ...version })),
              }),
            );

            const found = new Map(titles.map((title) => [ownedKey(title), title]));

            // Exact adult rows stand alone in the unrestricted catalogue. Only a genuinely
            // admitted adult with adult titles enabled may read these otherwise filtered facts.
            if (adult) {
              const rest = versions.filter((version) => !found.has(ownedKey(version)));

              for (const title of yield* onDemand.titles(kind, rest))
                if (title.adult) found.set(ownedKey(title), title);
            }

            for (const { identity, version } of asked) {
              const title = found.get(ownedKey(version));

              if (title)
                catalogue.push({
                  ...identity,
                  name: title.title,
                  year: title.year,
                  adult: title.adult,
                  title,
                });
            }
          }

          const smart = new Map<string, SmartPage>();

          for (const list of evaluating) {
            if (!list.rules) continue;
            const matches: CollectionTitle[] = [];

            const found = yield* onDemand.collection({
              kind: list.rules.kind,
              id: "all",
              ...page,
              filters: {
                ...list.rules.filters,
                sourceIds: loadedSources.filter(
                  (id) =>
                    !list.rules?.filters.sourceIds || list.rules.filters.sourceIds.includes(id),
                ),
              },
            });

            for (const title of found.titles) {
              const member = {
                sourceId: title.subscriptionId,
                kind: title.kind,
                titleId: title.id,
                name: title.title,
                year: title.year,
                adult: title.adult,
                title,
              };

              catalogue.push(member);
              matches.push(member);
            }

            smart.set(list.id, { total: found.total, titles: matches });
          }

          // The lists gather a title's versions across every loaded source before rules pick any, so
          // one that came in since this request began, even if it left again, would name and order
          // matches it has no part in; one left out for a while would take its matches with it. A
          // status that couldn't be read says no source is loaded, not that nothing matches.
          if (evaluating.length > 0) {
            const now = loadedIn(yield* onDemand.status);

            if (
              (now.length === 0 && statuses.lists.length > 0) ||
              now.length !== loadedSources.length ||
              now.some((id, at) => id !== loadedSources[at]) ||
              subscriptions.changesNow() !== joinedOrLeft
            )
              return yield* unavailable();
          }

          if (!stands()) return yield* unavailable();

          const visibility: CollectionVisibility = {
            owner,
            sources,
            adult,
            // An omitted row can be newly adult as well as unavailable. Without permission to
            // read adult facts, no saved label or count can stand in for current admission.
            approved: adult ? "all" : catalogue,
            catalogue,
            smart,
          };

          yield* policy.value.check;

          // The module answers from the collections read above, rather than reading them again.
          const module = makeCollections({ ...store, read: Effect.succeed(saved) }, owner, stands);

          return { module, visibility, owner };
        });

      return {
        list: Effect.flatMap(
          request(() => true),
          ({ module, visibility }) => module.list(visibility),
        ),
        page: (id, offset, limit) =>
          Effect.gen(function* () {
            yield* checkPage(offset, limit);

            const { module, visibility } = yield* request((list) => list.id === id, {
              page: { offset, limit },
            });

            return yield* module.page(visibility, id, offset, limit);
          }),
        memberships: (title) =>
          Effect.gen(function* () {
            const { module, visibility } = yield* request(() => false, { extra: [title] });

            return yield* module.memberships(visibility, title);
          }),
        change: (input) =>
          Effect.gen(function* () {
            // Copied before the first await, like the module's other caller-owned input.
            const change = structuredClone(input);

            const { module, visibility, owner } = yield* request(isManual, {
              extra: changedTitles(change),
            });

            yield* module.change(visibility, change);
            yield* PubSub.publish(changes, owner);
          }),
        profileChanges: Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
      } satisfies Collections["Service"];
    }),
  );
}
