import { AdmittedKids, allowsApproval } from "./profile-policy.ts";
import { t } from "@mrstreamer/core/i18n";
import { Library } from "./library.ts";
import { OnDemand } from "./ondemand.ts";
import { Watchlist } from "./watchlist.ts";
import { CustomLists } from "./custom-lists.ts";
import { Collections } from "./collections.ts";
import { SeriesFollows } from "./series-follows.ts";
import { type } from "arktype";
import {
  KidsProfilePolicySchema,
  isMainProfile,
  type KidsPolicy,
  type KidsApproval,
  type LocalProfile,
  type ProfilePicture,
  type ProfileSession,
} from "@mrstreamer/contracts/profiles";
import { transaction } from "../platform/database.ts";
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { rm } from "node:fs/promises";
import {
  DEFAULT_PROFILE_ID,
  sameProfile,
  type ActiveProfile,
} from "@mrstreamer/contracts/profiles";
import {
  ViewingStore,
  ViewingRecord,
  ViewingProfile,
  ViewingErasure,
  LegacyViewing,
  ViewingAccount,
  ViewingChannels,
  ViewingSeries,
} from "@mrstreamer/core/viewing/service";
import { Failed, failedWith } from "@mrstreamer/core/failure";
import { defined } from "@mrstreamer/core/defined";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { profileDirectory, profileStorage, type PersonalPin } from "../platform/profile-store.ts";
import { WatchlistStore, watchlistStoreLayer } from "../platform/watchlist-store.ts";
import { CustomListStore, customListStoreLayer } from "../platform/custom-lists-store.ts";
import { CollectionsStore, collectionsStoreLayer } from "../platform/collections-store.ts";
import { SeriesFollowsStore, seriesFollowsStoreLayer } from "../platform/series-follows-store.ts";
import {
  Settings,
  AdmittedSettings,
  withInstallationConsent,
  type InstallationConsent,
} from "./preferences.ts";
import { Subscriptions, type SavedSubscription } from "./subscription.ts";
import type { UsageObservers } from "../analytics/observers.ts";
import * as Layer from "effect/Layer";
import { Database, databaseLayer } from "../platform/database.ts";
import { observedViewingStoreLayer } from "../platform/viewing-store.ts";

/**
 * Construct once for an admitted owner and retain the returned services for late reads, writes
 * and retries. No operation looks up the active viewer. This is a storage seam, not permission
 * to activate another profile; playback and event routing must be isolated before enabling it.
 */
export function personalStoresLayer({
  dataDir,
  profileId,
  usage,
  database,
}: {
  readonly dataDir: string;
  readonly profileId: string;
  readonly usage?: UsageObservers;
  /** Reuse the runtime's connection when binding Default's existing state. */
  readonly database?: Layer.Layer<Database>;
}) {
  if (database && profileId !== DEFAULT_PROFILE_ID) {
    throw new Error("Only Default may reuse the installation database.");
  }

  return Layer.mergeAll(
    observedViewingStoreLayer(usage),
    watchlistStoreLayer,
    customListStoreLayer,
    collectionsStoreLayer,
    seriesFollowsStoreLayer,
  ).pipe(Layer.provide(database ?? databaseLayer(profileDirectory(dataDir, profileId))));
}

/** Captured record for receiver callbacks that outlive the request which opened them. */
export class AdmittedViewing extends Context.Service<
  AdmittedViewing,
  {
    readonly record: ViewingRecord["Service"];
    readonly run: ProfileAdmission["run"];
  }
>()("mrstreamer/AdmittedViewing") {}

// Operations each hold one permit. Erasure/deletion take them all after invalidating admissions.
const PROFILE_OPERATIONS = Number.MAX_SAFE_INTEGER;

type ProfileUpdate =
  | { readonly kind: "active"; readonly active: ActiveProfile }
  | { readonly kind: "viewing"; readonly owner: ActiveProfile | null; readonly sequence: number }
  | {
      readonly kind: "watchlist" | "lists" | "collections" | "follows" | "erased";
      readonly owner: ActiveProfile | null;
    };

/** The complete personal service environment an admitted operation may use. */
type PersonalServices =
  | ViewingStore
  | WatchlistStore
  | CustomListStore
  | CollectionsStore
  | Collections
  | SeriesFollowsStore
  | SeriesFollows
  | Settings
  | ViewingRecord
  | Watchlist
  | CustomLists;

export interface ProfileAdmission {
  readonly owner: ActiveProfile;
  readonly current: Effect.Effect<void, Failed>;
  readonly approved: readonly KidsApproval[] | null;
  readonly services: {
    readonly viewing: ViewingRecord["Service"];
    readonly watchlist: Watchlist["Service"];
    readonly lists: CustomLists["Service"];
    readonly collections: Collections["Service"];
    readonly follows: SeriesFollows["Service"];
    readonly settings: Settings["Service"];
  };
  /** A retained admission never resolves the active owner again, even when run much later. */
  readonly run: <A, E>(work: Effect.Effect<A, E, PersonalServices>) => Effect.Effect<A, E | Failed>;
}

/**
 * Backend lifecycle only. Callers must complete playback/event/query isolation before exposing
 * create or switch. Switching requires an explicit interactive cleanup callback and leaves
 * household services and their runtimes alone.
 */
export function makeProfiles({
  dataDir,
  stopInteractive,
  configured,
  usage,
  consent,
}: {
  readonly dataDir: string;
  readonly consent?: InstallationConsent;
  readonly stopInteractive?: () => Effect.Effect<void, Failed>;
  readonly usage?: UsageObservers;
  readonly configured?: (
    settings: Settings["Service"],
    owner: ActiveProfile,
  ) => Effect.Effect<void, Failed>;
}) {
  return Effect.gen(function* () {
    const storage = yield* profileStorage;
    const database = yield* Database;

    const policyFailure = () =>
      new Failed({
        error: {
          kind: "unexpected",
          detail: t("Kids policy could not be read or saved. Try again."),
        },
      });

    const policySchema = type({
      pin: "string",
      salt: "string",
      revision: "number.integer >= 1",
      profiles: KidsProfilePolicySchema().array(),
    });

    const db = () => {
      if (!("db" in database)) throw policyFailure();

      return database.db;
    };

    yield* Effect.try({
      try: () =>
        transaction(db(), () => {
          const existed = db()
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kids_policy'")
            .get();

          db().exec(
            "CREATE TABLE IF NOT EXISTS kids_policy (id INTEGER PRIMARY KEY CHECK(id = 1), value TEXT NOT NULL)",
          );

          if (!existed)
            db()
              .prepare("INSERT INTO kids_policy VALUES (1, ?)")
              .run(JSON.stringify({ pin: "", salt: "", revision: 1, profiles: [] }));
        }),
      catch: policyFailure,
    });

    /** The policy last read and the text saved for it. */
    let lastRead: { readonly text: string; readonly policy: typeof policySchema.infer } | null =
      null;

    /**
     * The policy as saved now: read from the database every time, and the same object while its
     * text is the same. What is made for a viewer goes by their `approved` array, so it is frozen:
     * another approval or revocation always comes as another array.
     */
    const readPolicy = Effect.try({
      try: () => {
        const row = db().prepare("SELECT value FROM kids_policy WHERE id = 1").get();

        if (!row || !type("string").allows(row.value)) throw policyFailure();

        if (lastRead?.text === row.value) return lastRead.policy;
        const parsed = policySchema(JSON.parse(row.value));

        if (
          parsed instanceof type.errors ||
          (parsed.pin === ""
            ? parsed.profiles.length !== 0 || parsed.salt !== ""
            : !/^[0-9a-f]{64}$/.test(parsed.pin) || !parsed.salt) ||
          parsed.profiles.some((row) => row.id === DEFAULT_PROFILE_ID)
        )
          throw policyFailure();

        for (const { approved } of parsed.profiles) Object.freeze(approved);
        lastRead = { text: row.value, policy: parsed };

        return parsed;
      },
      catch: policyFailure,
    });

    type StoredPolicy = Effect.Success<typeof readPolicy>;

    /** Throws on failure; runs inside a caller's transaction when it has one. */
    const writePolicy = (next: StoredPolicy) => {
      const saved = db()
        .prepare("UPDATE kids_policy SET value = ? WHERE id = 1")
        .run(JSON.stringify(next));

      if (saved.changes !== 1) throw policyFailure();
    };

    const savePolicy = (next: StoredPolicy) =>
      Effect.try({ try: () => writePolicy(next), catch: policyFailure });

    const pinRequired = () =>
      new Failed({
        error: { kind: "invalid-input", detail: t("Kids policy: enter the correct PIN.") },
      });

    const checkPin = (policy: Effect.Success<typeof readPolicy>, pin?: string) =>
      Effect.try({
        try: () => {
          if (!policy.pin) return;

          if (!pin || !/^[0-9]{4,12}$/.test(pin)) throw pinRequired();
          const hash = scryptSync(pin, policy.salt, 32);
          const saved = Buffer.from(policy.pin, "hex");

          if (saved.length !== hash.length || !timingSafeEqual(saved, hash)) throw pinRequired();
        },
        catch: pinRequired,
      });

    const validPin = (pin: string | undefined): pin is string =>
      pin !== undefined && /^[0-9]{4,12}$/.test(pin);

    const personalPinRequired = () =>
      new Failed({
        error: { kind: "invalid-input", detail: t("Profile PIN: enter the correct PIN.") },
      });

    /** A fresh salt for every PIN saved, so no two PINs share one. */
    const hashPin = (pin: string): PersonalPin => {
      const salt = randomBytes(16).toString("hex");

      return { hash: scryptSync(pin, salt, 32).toString("hex"), salt };
    };

    /** Checks `id`'s personal PIN; a profile without one refuses, since nothing can prove it. */
    const checkPersonalPin = (id: string, pin?: string) =>
      Effect.flatMap(storage.secret(id), (secret) =>
        Effect.try({
          try: () => {
            if (!secret || !validPin(pin)) throw personalPinRequired();
            const hash = scryptSync(pin, secret.salt, 32);
            const saved = Buffer.from(secret.hash, "hex");

            if (saved.length !== hash.length || !timingSafeEqual(saved, hash))
              throw personalPinRequired();
          },
          catch: personalPinRequired,
        }),
      );

    const notMain = () =>
      new Failed({
        error: { kind: "invalid-input", detail: t("Only the Main profile can do this.") },
      });

    const events = yield* PubSub.unbounded<ProfileUpdate>();
    const scope = yield* Effect.scope;
    const subscriptions = yield* Subscriptions;

    const shared = yield* Effect.context<
      Subscriptions | Library | OnDemand | ViewingAccount | ViewingChannels | ViewingSeries
    >();

    const original = yield* Effect.context<PersonalServices>();
    const one = yield* Semaphore.make(1);
    let active = yield* storage.active;
    // A viewer who asks for their PIN starts every run locked. Unlocking holds for this visit
    // only: any switch replaces it, and a restart starts locked again.
    let locked = (yield* storage.list).some((row) => row.id === active.id && row.requirePin);
    let configuredFor: string | null = active.id === DEFAULT_PROFILE_ID ? active.id : null;
    let configurationFailure: Failed | null = null;

    const handles = new Map<
      string,
      {
        readonly context: Context.Context<PersonalServices>;
        readonly dispose: () => Promise<void>;
        readonly one: Semaphore.Semaphore;
        closed: boolean;
        readonly erased: Map<string, number>;
      }
    >();

    const refused = (detail: string) => new Failed({ error: { kind: "unexpected", detail } });
    /** Whether `owner` is still the active visit; a retained admission answers this later. */
    const isActive = (owner: ActiveProfile) => sameProfile(owner, active);

    const existing = (id: string) =>
      Effect.flatMap(storage.list, (rows) => {
        const found = rows.find((row) => row.id === id);

        return found && !found.deleting
          ? Effect.succeed(found)
          : Effect.fail(refused(t("This viewing profile is unavailable or being deleted.")));
      });

    const opened = (id: string) =>
      Effect.gen(function* () {
        const retained = handles.get(id);

        if (retained) {
          if (retained.closed) return yield* refused(t("This viewing profile is being deleted."));

          return retained;
        }

        yield* existing(id);

        if (id !== DEFAULT_PROFILE_ID && !consent)
          return yield* refused(t("Profile switching requires the installation consent owner."));

        const settings = (
          consent
            ? Settings.profileLayer(dataDir, id, consent, usage)
            : Settings.layer(dataDir, usage)
        ).pipe(Layer.provide(Layer.succeed(Subscriptions, subscriptions)));

        const stores = personalStoresLayer({ dataDir, profileId: id, ...defined({ usage }) });
        const personal = Layer.mergeAll(stores, settings);

        const features = Layer.mergeAll(
          ViewingRecord.layer.pipe(
            Layer.provide(
              Layer.effect(
                LegacyViewing,
                Effect.map(Settings, (settings) => ({
                  take: settings.legacyLists,
                  drop: settings.dropLegacyLists,
                })),
              ),
            ),
          ),
          Watchlist.layer,
          CustomLists.layer,
          Collections.layer,
          SeriesFollows.layer,
        ).pipe(Layer.provideMerge(personal), Layer.provide(Layer.succeedContext(shared)));

        const runtime = id === DEFAULT_PROFILE_ID ? null : ManagedRuntime.make(features);

        const context = runtime
          ? yield* Effect.tryPromise({ try: () => runtime.context(), catch: failedWith }).pipe(
              Effect.onError(() => Effect.promise(() => runtime.dispose())),
            )
          : consent
            ? Context.add(
                original,
                Settings,
                withInstallationConsent(Context.get(original, Settings), consent),
              )
            : original;

        // Owns this handle's collection subscription and forwarder; dispose closes both.
        const collectionScope = yield* Scope.make();

        const handle = {
          context,
          dispose: async () => {
            try {
              await Effect.runPromise(Scope.close(collectionScope, Exit.void));
            } finally {
              await runtime?.dispose();
            }
          },
          one: yield* Semaphore.make(PROFILE_OPERATIONS),
          closed: false,
          erased: new Map<string, number>(),
        };

        // Probe before starting watches, so a failed open remains retryable.
        yield* Context.get(context, CustomListStore).lists.pipe(
          Effect.onError(() => Effect.promise(handle.dispose)),
        );

        // Subscribe before caching, so changes are buffered even before the forwarder consumes.
        // A failed or canceled start disposes the uncached handle.
        yield* Effect.gen(function* () {
          const changes = yield* Scope.provide(collectionScope)(
            Context.get(context, Collections).profileChanges,
          );

          yield* Effect.forkIn(
            Stream.runForEach(changes, (owner) =>
              PubSub.publish(events, { kind: "collections", owner }),
            ),
            collectionScope,
          );
          handles.set(id, handle);
        }).pipe(Effect.onError(() => Effect.promise(handle.dispose)));

        const viewing = Context.get(context, ViewingRecord);
        const watchlist = Context.get(context, Watchlist);
        const lists = Context.get(context, CustomLists);
        const follows = Context.get(context, SeriesFollows);

        const watches = [
          Stream.runForEach(
            viewing.profileChanges ??
              Stream.map(viewing.changes, (sequence) => ({ owner: null, sequence })),
            (change) => PubSub.publish(events, { kind: "viewing", ...change }),
          ),
          Stream.runForEach(
            watchlist.profileChanges ?? Stream.map(watchlist.changes, () => null),
            (owner) => PubSub.publish(events, { kind: "watchlist", owner }),
          ),
          Stream.runForEach(
            lists.profileChanges ?? Stream.map(lists.changes, () => null),
            (owner) => PubSub.publish(events, { kind: "lists", owner }),
          ),
          // Background reconciliation has no request admission; this handle owns its store.
          Stream.runForEach(follows.profileChanges, (owner) =>
            PubSub.publish(events, {
              kind: "follows",
              owner: owner ?? (active.id === id ? { ...active } : null),
            }),
          ),
        ];

        for (const watch of watches) {
          if (runtime) runtime.runFork(watch);
          else yield* Effect.forkIn(watch, scope);
        }

        return handle;
      });

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        for (const handle of handles.values()) handle.closed = true;

        for (const handle of handles.values()) await handle.dispose();
      }),
    );

    const expectedOwner = (expected?: ActiveProfile) =>
      Effect.suspend(() =>
        expected && !isActive(expected)
          ? Effect.fail(refused(t("Viewing profile changed; retry this request.")))
          : Effect.void,
      );

    /** Main is Default, active, and admitted by this run; a known household PIN doesn't make it. */
    const mainOnly = Effect.suspend(() =>
      isMainProfile(active.id) && !locked ? Effect.void : Effect.fail(notMain()),
    );

    /** Nothing personal is answered while the active viewer waits for their PIN. */
    const unlocked = Effect.suspend(() =>
      locked ? Effect.fail(personalPinRequired()) : Effect.void,
    );

    const withKids = (row: LocalProfile, policy: StoredPolicy): LocalProfile => ({
      ...row,
      kids: policy.profiles.some((kids) => kids.id === row.id),
    });

    const admitFor = (expected?: ActiveProfile) =>
      one.withPermits(1)(
        Effect.gen(function* () {
          yield* unlocked;

          if (configuredFor !== active.id)
            return yield* configurationFailure ??
              refused(
                t(
                  "Viewing profile configuration did not finish; select the profile again to retry.",
                ),
              );

          yield* expectedOwner(expected);
          const policy = yield* readPolicy;
          const owner = { ...active };
          const kids = policy.profiles.find((row) => row.id === owner.id);
          const handle = yield* opened(owner.id);
          const erased = new Map(handle.erased);

          const erasure = {
            current: (account: string) =>
              (erased.get(account) ?? 0) === (handle.erased.get(account) ?? 0),
          };

          const run: ProfileAdmission["run"] = (work) =>
            Effect.suspend(() => {
              if (handle.closed)
                return Effect.fail(
                  refused(t("This profile admission has ended; retry the operation.")),
                );

              return handle.one.withPermits(1)(
                Effect.gen(function* () {
                  if (handle.closed)
                    return yield* refused(
                      t("This profile admission has ended; retry the operation."),
                    );

                  return yield* Effect.provideContext(
                    work,
                    Context.add(
                      Context.add(
                        Context.add(
                          Context.add(
                            Context.add(handle.context, AdmittedKids, {
                              approved: kids?.approved ?? null,
                            }),
                            ViewingErasure,
                            erasure,
                          ),
                          ViewingProfile,
                          owner,
                        ),
                        AdmittedViewing,
                        {
                          record: Context.get(handle.context, ViewingRecord),
                          run,
                        },
                      ),
                      AdmittedSettings,
                      {
                        owner,
                        settings: Context.get(handle.context, Settings),
                        current: () => isActive(owner),
                      },
                    ),
                  );
                }),
              );
            });

          return {
            owner,
            current: Effect.gen(function* () {
              if (!isActive(owner))
                return yield* refused(t("Viewing profile changed; retry this request."));
              const now = yield* readPolicy;

              if (
                JSON.stringify(now.profiles.find((row) => row.id === owner.id)) !==
                JSON.stringify(kids)
              )
                return yield* policyFailure();
            }),
            approved: kids?.approved ?? null,
            run,
            services: {
              viewing: Context.get(handle.context, ViewingRecord),
              watchlist: Context.get(handle.context, Watchlist),
              lists: Context.get(handle.context, CustomLists),
              collections: Context.get(handle.context, Collections),
              follows: Context.get(handle.context, SeriesFollows),
              settings: Context.get(handle.context, Settings),
            },
          } satisfies ProfileAdmission;
        }),
      );

    const configure = (context: Context.Context<PersonalServices>, owner: ActiveProfile) =>
      Effect.gen(function* () {
        const catalogue = yield* Effect.exit(
          Effect.provideService(Context.get(shared, OnDemand).reconfigure, AdmittedSettings, {
            owner,
            settings: Context.get(context, Settings),
            current: () => isActive(owner),
          }),
        );

        if (Exit.isFailure(catalogue))
          return yield* Effect.fail(failedWith(Cause.squash(catalogue.cause)));

        // Configuration holds the lifecycle lock: the captured owner and Settings cannot change
        // before this completes. Failure keeps admissions closed for the existing retry path.
        // Failed in the error channel keeps its advice; a thrown callback becomes Failed.
        if (configured)
          yield* Effect.suspend(() =>
            configured(Context.get(context, Settings), { ...owner }),
          ).pipe(Effect.catchDefect((defect) => Effect.fail(failedWith(defect))));
      });

    if (configuredFor === null) {
      yield* Effect.flatMap(opened(active.id), (restored) =>
        configure(restored.context, { ...active }),
      ).pipe(
        Effect.match({
          onFailure: (failure) => {
            configurationFailure = failure;
          },
          onSuccess: () => {
            configuredFor = active.id;
          },
        }),
      );
    }

    const activeRead: Effect.Effect<ActiveProfile, Failed> = Effect.sync(() => ({ ...active }));

    const sessionRead: Effect.Effect<ProfileSession, Failed> = Effect.sync(() => ({
      owner: { ...active },
      locked,
    }));

    return {
      // Each acquisition returns one consumer stream, retained until its caller scope closes.
      changes: Effect.map(PubSub.subscribe(events), Stream.fromSubscription),
      list: Effect.gen(function* () {
        const policy = yield* readPolicy;

        return (yield* storage.list).map((row) => withKids(row, policy));
      }),
      session: sessionRead,
      visibility: Effect.gen(function* () {
        yield* unlocked;
        const policy = yield* readPolicy;
        const owner = { ...active };
        const kids = policy.profiles.find((row) => row.id === owner.id);

        return {
          owner,
          kids: kids !== undefined,
          allows: (approval: KidsApproval) => allowsApproval(kids?.approved ?? null, approval),
          current: Effect.gen(function* () {
            if (
              !isActive(owner) ||
              JSON.stringify((yield* readPolicy).profiles.find((row) => row.id === owner.id)) !==
                JSON.stringify(kids)
            )
              return yield* policyFailure();
          }),
        };
      }),
      policy: (expected: ActiveProfile, pin?: string) =>
        one.withPermits(1)(
          Effect.gen(function* () {
            yield* expectedOwner(expected);
            yield* mainOnly;
            const policy = yield* readPolicy;
            yield* checkPin(policy, pin);

            return { protected: policy.pin !== "", profiles: policy.profiles } satisfies KidsPolicy;
          }),
        ),
      setPolicy: (input: {
        readonly current: ActiveProfile;
        readonly pin?: string;
        readonly newPin?: string;
        readonly profiles: KidsPolicy["profiles"];
      }) =>
        one.withPermits(1)(
          Effect.gen(function* () {
            yield* expectedOwner(input.current);
            yield* mainOnly;
            const policy = yield* readPolicy;
            yield* checkPin(policy, input.pin);

            if (
              (!policy.pin && !input.newPin) ||
              (input.newPin !== undefined && !/^[0-9]{4,12}$/.test(input.newPin))
            )
              return yield* pinRequired();
            const rows = yield* storage.list;

            if (
              new Set(input.profiles.map((row) => row.id)).size !== input.profiles.length ||
              input.profiles.some(
                (row) =>
                  row.id === DEFAULT_PROFILE_ID || !rows.some((profile) => profile.id === row.id),
              )
            )
              return yield* refused(t("This viewing profile is unavailable or being deleted."));

            // Policy changes affect inactive profiles only: active playback must first leave through the lifecycle cleanup.
            if (
              input.profiles.some((row) => row.id === active.id) ||
              policy.profiles.some((row) => row.id === active.id)
            )
              return yield* refused(t("Viewing profile changed; retry this request."));
            const deleting = new Set(rows.filter((row) => row.deleting).map((row) => row.id));

            const profiles = [
              ...input.profiles.filter((row) => !deleting.has(row.id)),
              ...policy.profiles.filter((row) => deleting.has(row.id)),
            ];

            const salt = input.newPin ? randomUUID() : policy.salt;

            const next = {
              pin: input.newPin ? scryptSync(input.newPin, salt, 32).toString("hex") : policy.pin,
              salt,
              revision: policy.revision + 1,
              profiles,
            };

            yield* savePolicy(next);

            return { protected: true, profiles } satisfies KidsPolicy;
          }),
        ),
      active: activeRead,
      create: (
        name: string,
        expected?: ActiveProfile,
        pin?: string,
        options: {
          readonly kids?: boolean;
          readonly newPin?: string;
          readonly picture?: ProfilePicture;
        } = {},
      ) =>
        one.withPermits(1)(
          Effect.gen(function* () {
            yield* expectedOwner(expected);
            yield* mainOnly;
            const policy = yield* readPolicy;
            yield* checkPin(policy, pin);
            const trimmed = name.trim();

            if (trimmed.length === 0 || trimmed.length > 80)
              return yield* new Failed({
                error: {
                  kind: "invalid-input",
                  detail: t("A profile name must contain 1 to 80 characters."),
                },
              });

            // A kids profile needs a household PIN: the existing one, or `newPin` as the first.
            if (options.kids && !policy.pin && !validPin(options.newPin))
              return yield* pinRequired();
            const id = randomUUID();
            const salt = policy.pin ? policy.salt : randomUUID();

            // The profile row and its empty approvals commit together, or neither does: no
            // unrestricted profile appears for a kids profile whose policy didn't save.
            const alongside = options.kids
              ? () =>
                  writePolicy({
                    pin: policy.pin || scryptSync(options.newPin ?? "", salt, 32).toString("hex"),
                    salt,
                    revision: policy.revision + 1,
                    profiles: [...policy.profiles, { id, approved: [] }],
                  })
              : undefined;

            const created = yield* storage.create(
              id,
              trimmed,
              defined({ picture: options.picture, alongside }),
            );

            return { ...created, kids: options.kids === true } satisfies LocalProfile;
          }),
        ),
      edit: (input: {
        readonly id: string;
        readonly current: ActiveProfile;
        readonly picture?: ProfilePicture | null;
        readonly requirePin?: boolean;
        readonly pin?: string;
        readonly newPin?: string | null;
      }) =>
        one.withPermits(1)(
          Effect.gen(function* () {
            yield* expectedOwner(input.current);
            yield* unlocked;
            const policy = yield* readPolicy;
            const target = withKids(yield* existing(input.id), policy);
            const own = input.id === active.id;
            const changesPin = input.newPin !== undefined || input.requirePin !== undefined;

            if (!own) {
              // Main sets a kids profile's PIN settings with the household PIN; nothing else of
              // another viewer is anyone's to edit.
              if (!target.kids || input.picture !== undefined)
                return yield* refused(t("Only this profile can change its own settings."));
              yield* mainOnly;
              yield* checkPin(policy, input.pin);
            } else if (changesPin) {
              // Kids may pick their own picture, never relax how their profile is opened.
              if (target.kids)
                return yield* refused(t("Kids policy: this content or action is not approved."));

              // Changing or removing an existing PIN, or no longer asking for it, needs the PIN.
              if (target.pin && (input.newPin !== undefined || input.requirePin === false))
                yield* checkPersonalPin(input.id, input.pin);
            }

            if (input.newPin !== undefined && input.newPin !== null && !validPin(input.newPin))
              return yield* personalPinRequired();
            const hasPin = input.newPin === undefined ? target.pin === true : input.newPin !== null;

            if (input.requirePin && !hasPin) return yield* personalPinRequired();

            // `null` removes a picture or PIN; leaving a field out keeps it.
            const pin =
              input.newPin === undefined
                ? undefined
                : input.newPin === null
                  ? null
                  : hashPin(input.newPin);

            const saved = yield* storage.edit(
              input.id,
              defined({ picture: input.picture, pin, requirePin: input.requirePin }),
            );

            return withKids(saved, policy);
          }),
        ),
      admit: admitFor(),
      // Old/bootstrap desktop calls can address only the original Default revision. Missing
      // metadata must never retarget a queued request after a switch, including away and back.
      admitFor: (expected?: ActiveProfile) =>
        admitFor(expected ?? { id: DEFAULT_PROFILE_ID, revision: 1 }),
      switch: (id: string, expected?: ActiveProfile, pin?: string) =>
        one.withPermits(1)(
          Effect.gen(function* () {
            // Retrying the same durably selected owner also retries its unfinished configuration.
            yield* expectedOwner(expected);

            const policy = yield* readPolicy;

            if (id === active.id) {
              // The locked active viewer unlocks with their own PIN, keeping this visit.
              if (locked) yield* checkPersonalPin(id, pin);
            } else {
              const target = yield* existing(id);

              const leavingKids =
                policy.profiles.some((row) => row.id === active.id) &&
                !policy.profiles.some((row) => row.id === id);

              // One PIN: the destination's own when it asks for it, or when leaving kids for an
              // adult who has one; otherwise leaving kids takes the household PIN. The household
              // PIN never stands in for an adult's personal PIN.
              if (target.requirePin || (leavingKids && target.pin))
                yield* checkPersonalPin(id, pin);
              else if (leavingKids) yield* checkPin(policy, pin);
            }

            if (id === active.id && configuredFor === id) {
              locked = false;

              return { ...active };
            }

            if (!stopInteractive)
              return yield* refused(
                t("Profile switching is not enabled until interactive isolation is ready."),
              );
            const next = yield* opened(id);

            if (configuredFor !== null) {
              const previous = yield* opened(active.id);
              const leaving = { ...active };
              yield* Effect.provideService(stopInteractive(), AdmittedSettings, {
                owner: leaving,
                settings: Context.get(previous.context, Settings),
                current: () => isActive(leaving),
              });
            }

            // Publish only after the durable selection commits; a failed save leaves the old owner.
            if (id !== active.id) active = yield* storage.select(id);
            // The PIN this visit needed was checked above.
            locked = false;
            configuredFor = null;
            // While the lifecycle lock holds, no new-owner request reaches the shared catalogue
            // before its existing worker has adopted this owner's TMDB configuration.
            yield* configure(next.context, { ...active }).pipe(
              Effect.tapError((failure) =>
                Effect.sync(() => {
                  configurationFailure = failure;
                }),
              ),
            );
            configurationFailure = null;
            configuredFor = id;
            yield* PubSub.publish(events, { kind: "active", active: { ...active } });

            return { ...active };
          }),
        ),
      remove: (id: string, expected?: ActiveProfile, pin?: string) =>
        one.withPermits(1)(
          Effect.gen(function* () {
            yield* expectedOwner(expected);
            yield* mainOnly;
            const policy = yield* readPolicy;
            yield* checkPin(policy, pin);
            // Persist the tombstone before waiting for pending operations or touching files. A failed
            // close keeps both the directory and registry row for retry, including after restart.
            yield* storage.deleting(id);
            const handle = handles.get(id);

            if (handle) {
              handle.closed = true;
              yield* handle.one.withPermits(PROFILE_OPERATIONS)(
                Effect.tryPromise({ try: handle.dispose, catch: failedWith }),
              );
            }

            yield* Effect.tryPromise({
              try: () => rm(profileDirectory(dataDir, id), { recursive: true, force: true }),
              catch: failedWith,
            });

            // Keep the tombstone retryable if its policy cleanup cannot be saved.
            if (policy.profiles.some((row) => row.id === id))
              yield* savePolicy({
                ...policy,
                revision: policy.revision + 1,
                profiles: policy.profiles.filter((row) => row.id !== id),
              });
            yield* storage.removed(id);
            handles.delete(id);
          }),
        ),
      prepareForget: (
        subscription: SavedSubscription,
        defaultForget?: ReturnType<Settings["Service"]["prepareForget"]>,
      ) =>
        one.withPermits(1)(
          Effect.gen(function* () {
            const settled = yield* Effect.forEach(yield* storage.list, (row) =>
              Effect.gen(function* () {
                if (row.deleting) return Effect.void;
                const handle = yield* opened(row.id);

                const settle = yield* row.id === DEFAULT_PROFILE_ID && defaultForget
                  ? defaultForget
                  : Context.get(handle.context, Settings).prepareForget(subscription);

                // Settlement runs after household admission ends; deletion still drains this owner.
                return handle.one.withPermits(1)(
                  Effect.gen(function* () {
                    if (handle.closed) return;
                    yield* settle;
                  }),
                );
              }),
            );

            return Effect.asVoid(Effect.forEach(settled, (settle) => settle));
          }),
        ),
      eraseSource: (account: string, defaultErase?: Effect.Effect<void, Failed>) =>
        one.withPermits(1)(
          Effect.gen(function* () {
            const admitted = { ...active };

            // Invalidate every retained callback before opening or erasing any owner can fail.
            for (const handle of handles.values())
              handle.erased.set(account, (handle.erased.get(account) ?? 0) + 1);
            const rows = yield* storage.list;

            if (rows.some((row) => row.deleting))
              return yield* refused(
                t("Finish deleting the pending profile before erasing a source."),
              );

            // Separate owner databases cannot commit atomically together. Completed erasures remain
            // erased if a later owner fails. Return that failure; retrying erases the entire set again.
            for (const row of rows) {
              const handle = yield* opened(row.id);
              yield* handle.one.withPermits(PROFILE_OPERATIONS)(
                Effect.andThen(
                  row.id === DEFAULT_PROFILE_ID && defaultErase
                    ? defaultErase
                    : Context.get(handle.context, ViewingRecord).erase(account),
                  Context.get(handle.context, CollectionsStore).erase(account),
                ),
              );
              yield* PubSub.publish(events, {
                kind: "erased",
                owner: row.id === admitted.id ? admitted : null,
              });
            }
          }),
        ),
    };
  });
}

export class ProfileSessions extends Context.Service<
  ProfileSessions,
  Effect.Success<ReturnType<typeof makeProfiles>>
>()("mrstreamer/ProfileSessions") {
  static readonly layer = (options: Parameters<typeof makeProfiles>[0]) =>
    Layer.effect(
      ProfileSessions,
      Effect.gen(function* () {
        // Admission retries failed registry initialization. Do not turn a locked database at
        // startup into guessed state, or poison all later calls with a cached failure.
        const context = yield* Effect.context<Effect.Services<ReturnType<typeof makeProfiles>>>();
        const scope = yield* Scope.Scope;
        const one = yield* Semaphore.make(1);
        let current: ProfileSessions["Service"] | undefined;

        const ready = one.withPermits(1)(
          Effect.suspend(() =>
            current
              ? Effect.succeed(current)
              : makeProfiles(options).pipe(
                  Effect.provideContext(Context.add(context, Scope.Scope, scope)),
                  Effect.tap((made) =>
                    Effect.sync(() => {
                      current = made;
                    }),
                  ),
                ),
          ),
        );

        return {
          changes: Effect.flatMap(ready, (profiles) => profiles.changes).pipe(Effect.orDie),
          list: Effect.flatMap(ready, (profiles) => profiles.list),
          active: Effect.flatMap(ready, (profiles) => profiles.active),
          admit: Effect.flatMap(ready, (profiles) => profiles.admit),
          admitFor: (owner?: ActiveProfile) =>
            Effect.flatMap(ready, (profiles) => profiles.admitFor(owner)),
          visibility: Effect.flatMap(ready, (profiles) => profiles.visibility),
          policy: (expected: ActiveProfile, pin?: string) =>
            Effect.flatMap(ready, (profiles) => profiles.policy(expected, pin)),
          setPolicy: (input: Parameters<ProfileSessions["Service"]["setPolicy"]>[0]) =>
            Effect.flatMap(ready, (profiles) => profiles.setPolicy(input)),
          session: Effect.flatMap(ready, (profiles) => profiles.session),
          create: (
            name: string,
            expected?: ActiveProfile,
            pin?: string,
            options?: Parameters<ProfileSessions["Service"]["create"]>[3],
          ) => Effect.flatMap(ready, (profiles) => profiles.create(name, expected, pin, options)),
          edit: (input: Parameters<ProfileSessions["Service"]["edit"]>[0]) =>
            Effect.flatMap(ready, (profiles) => profiles.edit(input)),
          switch: (id: string, expected?: ActiveProfile, pin?: string) =>
            Effect.flatMap(ready, (profiles) => profiles.switch(id, expected, pin)),
          remove: (id: string, expected?: ActiveProfile, pin?: string) =>
            Effect.flatMap(ready, (profiles) => profiles.remove(id, expected, pin)),
          prepareForget: (
            subscription: SavedSubscription,
            defaultForget?: ReturnType<Settings["Service"]["prepareForget"]>,
          ) =>
            Effect.flatMap(ready, (profiles) =>
              profiles.prepareForget(subscription, defaultForget),
            ),
          eraseSource: (account: string, defaultErase?: Effect.Effect<void, Failed>) =>
            Effect.flatMap(ready, (profiles) => profiles.eraseSource(account, defaultErase)),
        };
      }),
    );
}

/** The current viewer as publications filter for them: who, whether kids, and what they may see. */
export type Viewer = Effect.Success<ProfileSessions["Service"]["visibility"]>;
