import { GUIDE_DAY_MS, type Listing, type Programme } from "@mrstreamer/contracts/guide";
import type { Provider } from "@mrstreamer/core/provider";
import { searchWords } from "@mrstreamer/core/text";
import { store } from "../store.ts";
import {
  GuideFault,
  ingest,
  type Activation,
  type Generation,
  type GuidePort,
  type GuideProblem,
  type Match,
  type Query,
  type Result,
  type SourceLogin,
} from "./native.ts";

// The one JS owner of a phone's native guide store, which both apps build over their own module
// and sign-ins (each app's guide.ts). Where the phones behave differently, `GuidePlatform` says so.

/** A guide attached, with why its saved one couldn't be read where the phone opens it empty. */
type Attached = Activation & { readonly error?: GuideProblem | null };

/** A saved guide restored, or why it couldn't be where the phone opens none for it. */
type Restored =
  | { readonly subscriptionId: string; readonly activation: Attached }
  | { readonly subscriptionId: string; readonly error: GuideProblem };

type GuideNative = GuidePort<Attached, Restored>;

/** What each app gives its guide owner, and where the phones differ. */
export interface GuidePlatform {
  /** The native module, asked for each time: it throws while the app has none. */
  readonly port: () => GuideNative;
  readonly now: () => number;
  /** What the subscription `key` signs in with now. */
  readonly sourceOf: (key: string) => GuideOrigin | undefined;
  /**
   * Whether a read may begin in the background and an answer that lands there stands. Without it,
   * every read the background overtakes is stale. One that fails there is stale either way.
   */
  readonly readsInBackground: boolean;
  /** Whether following `listingRevision` or `awake` keeps the owner's minute, as status does. */
  readonly readsKeepMinute: boolean;
  /**
   * Whether `attach` first erases a guide the disk refused to erase on `forget`. Without it, that
   * guide stays unavailable until it is forgotten again or the app relaunches.
   */
  readonly erasesForgotten: boolean;
  /**
   * Whether `foreground()` while already in the foreground leaves reads under way standing. Without
   * it, every notice begins a new cycle, and a read begun before it that then fails is stale.
   */
  readonly ignoresRepeatedForeground: boolean;
}

export interface GuideChannel {
  readonly id: string;
  readonly key: string;
  readonly title: string;
}

/** A subscription's channels as the guide reads them, from its catalogue. */
export interface Part {
  readonly subscriptionId: string;
  readonly guideIds: ReadonlyMap<string, readonly string[]>;
  readonly byId: ReadonlyMap<string, GuideChannel>;
}

/**
 * What a guide downloads with: a subscription's Source, or an external guide's link
 * (sources.ts), its `login` the parts of the link no saved programme may hold.
 */
export interface GuideOrigin extends SourceLogin {
  readonly revision: number;
  readonly provider: Pick<Provider, "liveGuideRequest">;
}

export interface GuideStatus {
  readonly availability: "unknown" | "none" | "available";
  readonly activity: "idle" | "loading";
  readonly fetchedAt: number | null;
  readonly stale: boolean;
  readonly error: GuideProblem | null;
}

export interface Day {
  readonly from: number;
  readonly until: number;
}

export interface ScheduleItem extends Omit<Programme, "description"> {
  readonly detail: string;
}

export interface DayPage {
  readonly programmes: readonly ScheduleItem[];
  readonly cursor: string | null;
  /** The subscription or external guide that answered. */
  readonly guide?: string;
}

/** A programme `search` found, on channel `key` (`Channel.key`). */
export interface FoundProgramme {
  readonly key: string;
  readonly programme: ScheduleItem;
}

/** What `search` found, and whether a guide could not be searched. */
export interface ProgrammeSearch {
  readonly found: readonly FoundProgramme[];
  readonly unsearched: boolean;
}

interface Entry {
  activation: Activation;
  /** Cached reads may stand while attach is pending, but its old lease cannot refresh. */
  activating?: true;
  readonly source: GuideOrigin | undefined;
  generation: Generation | null;
  /** When the provider last answered that it has no guide, fresh for FRESH. */
  noneAt: number;
  failedAt: number;
  refresh?: Promise<void>;
  refreshAbort?: AbortController;
  readonly jobs: Set<string>;
}

interface Token {
  /** The subscription or external guide whose guide `entry` is. */
  readonly owner: string;
  readonly entry: Entry;
  readonly part: Part;
  readonly generation: Generation;
  readonly ids: readonly string[];
  readonly key: string;
  readonly start: number;
  readonly day?: Day;
  /** The `configure` it was read under: new guides or mappings withdraw it. */
  readonly layout: number;
}

/** A token schedule() handed out, with the start of the day read that minted it. */
interface Minted extends Token {
  readonly on: number;
}

/** Which guide answers each of `keys`, by what every guide's `current` said at `at`. */
interface Routing {
  readonly at: number;
  /** Which search made it: a later one began later, whatever the clock says. */
  readonly turn: number;
  readonly keys: readonly string[];
  /** The guides, sources, catalogues and mappings it was made from. */
  readonly ground: readonly unknown[];
  /** By guide, the first of `keys` that reads each of its guide ids. */
  readonly guides: ReadonlyMap<
    string,
    { readonly asking: Token; readonly by: ReadonlyMap<string, Token> }
  >;
  /** Where in `keys` each channel a guide answers is first. */
  readonly places: ReadonlyMap<string, number>;
}

const same = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((value, n) => value === b[n]);

const minuteOf = (at: number) => Math.floor(at / 60_000);

const listingOf = (rows: readonly Programme[], at: number): Listing => ({
  now: rows.find((row) => row.start <= at && row.stop > at) ?? null,
  next: rows.find((row) => row.start > at) ?? null,
});

/** The local day `at` is in, `offset` days on: calendar arithmetic keeps 23 and 25 hour days. */
export function localDay(at: number, offset = 0): Day {
  const date = new Date(at);

  return {
    from: new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime(),
    until: new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset + 1).getTime(),
  };
}

const FRESH = 6 * 3600_000;
const BACKOFF = 15 * 60_000;

/**
 * Channel days whose withdrawals `withdrawn` tells apart: a week of the Guide grid's 24 rows
 * several times over. Past it, a screen's rows of the rest read again once.
 */
const WITHDRAWALS = 2048;
const MAX_AGE = 7 * 86400_000;

const EMPTY: GuideStatus = {
  availability: "unknown",
  activity: "idle",
  fetchedAt: null,
  stale: true,
  error: null,
};

/**
 * Sole JS owner. Each app supplies lifecycle and Parts, sources.ts the external guides and
 * mappings (`configure`); screens only read this service. A channel's programmes come from the
 * first guide with current ones for the guide id it is mapped to, then for its own guide ids: its
 * subscription's guide first, then each external guide in order.
 */
export function createGuide({
  port,
  now,
  sourceOf,
  readsInBackground,
  readsKeepMinute,
  erasesForgotten,
  ignoresRepeatedForeground,
}: GuidePlatform) {
  const entries = new Map<string, Entry>();
  const parts = new Map<string, Part>();
  /** Each part's channels once each, kept from `channels`'s first pass until the part is set again. */
  const listed = new WeakMap<Part, readonly GuideChannel[]>();
  const state = store<ReadonlyMap<string, GuideStatus>>(new Map());
  const tokens = new Map<string, Minted>();
  const versions = new Map<string, number>();
  const attachFailedAt = new Map<string, number>();
  const attaching = new Map<string, GuideOrigin>();
  /** Keys whose native store was revoked and isn't erased yet: `attach` erases it first. */
  const pendingForget = new Set<string>();
  let sequence = 0;
  let era = 0;
  let foreground = true;
  let foregroundCycle = 0;
  let listeners = 0;
  let clock: ReturnType<typeof setInterval> | undefined;
  let lifecycle: readonly { remove(): void }[] = [];
  /** Undefined for one whose link the phone didn't give back: its saved guide still reads. */
  let externals: ReadonlyMap<string, GuideOrigin | undefined> = new Map();
  /** Guide ids by `Channel.key`, which a channel's programmes are read by before its own. */
  let mappings: ReadonlyMap<string, string> = new Map();
  let layout = 0;
  const revision = store(0);
  /** The last one `search` made, which the next letters of its query read by too. */
  let routed: Routing | null = null;
  const originOf = (key: string) => sourceOf(key) ?? externals.get(key);
  const id = () => `g${++sequence}`;

  const cancel = async (job: string) => {
    try {
      await port().cancel(job);
    } catch {
      /* A missing binding cannot have an active local job. */
    }
  };

  const stands = (key: string, entry: Entry) =>
    entries.get(key) === entry && originOf(key) === entry.source;

  const usable = (g: Generation | null) =>
    g !== null &&
    g.until > now() &&
    now() - g.fetchedAt <= MAX_AGE &&
    g.fetchedAt - now() <= 600_000;

  const freshNone = (at: number) => at !== -Infinity && now() - at < FRESH && at - now() <= 600_000;

  const status = (key: string) => state.get().get(key) ?? EMPTY;

  const update = (key: string, change: Partial<GuideStatus> = {}) => {
    const entry = entries.get(key);
    const g = entry?.generation ?? null;

    const fresh =
      (usable(g) && g !== null && now() - g.fetchedAt < FRESH) ||
      (entry !== undefined && freshNone(entry.noneAt));

    state.set(
      new Map(state.get()).set(key, {
        ...status(key),
        fetchedAt: g?.fetchedAt ?? null,
        stale: !fresh,
        ...change,
      }),
    );
  };

  /** Each token by what it names, so reading the same programme or page again reuses it. */
  const minted = new Map<string, string>();

  const named = (value: Minted) =>
    JSON.stringify([
      value.generation.id,
      value.key,
      value.ids,
      value.start,
      value.day?.from ?? null,
      value.on,
    ]);

  const drop = (key: string) => {
    const value = tokens.get(key);

    if (value && minted.get(named(value)) === key) minted.delete(named(value));
    tokens.delete(key);
  };

  /**
   * By channel and day read, the last withdrawal of its tokens, numbered across all of them, so a
   * screen reads again. The least recently withdrawn half goes past WITHDRAWALS; one gone answers
   * `floor`, the last number it held or later, so it never answers what a screen read before.
   */
  const withdrawals = new Map<string, number>();
  let withdrawn = 0;
  let floor = 0;
  /** Changes once after a run of withdrawals, which evictions make without another notification. */
  const withdrawing = store(0);
  /** Whether the app is in the foreground, as foreground() and background() last said. */
  const awake = store(true);
  let announced = false;
  const read = (key: string, on: number) => JSON.stringify([key, on]);

  const withdraw = (value: Minted) => {
    const at = read(value.key, value.on);
    withdrawals.delete(at);
    withdrawals.set(at, ++withdrawn);

    if (withdrawals.size > WITHDRAWALS)
      for (const [each, number] of withdrawals) {
        if (withdrawals.size <= WITHDRAWALS / 2) break;
        withdrawals.delete(each);
        floor = number;
      }

    if (announced) return;
    announced = true;
    queueMicrotask(() => {
      announced = false;
      withdrawing.set((count) => count + 1);
    });
  };

  /**
   * What reads stand on changed, which screens hear. The routing `search` kept no longer answers,
   * and goes at once, as it holds the catalogues and logins it was made from.
   */
  const revise = () => {
    routed = null;
    revision.set((value) => value + 1);
  };

  const invalidate = (entry: Entry) => {
    revise();

    for (const [key, value] of tokens)
      if (value.entry === entry) {
        withdraw(value);
        drop(key);
      }
  };

  // The least recently minted, read or renewed goes first, withdrawn, once 8192 different
  // programmes and pages are held: 32 Guide grid rows of 256 programmes, or about 170 of 48. The
  // grid's 24 rows of two native pages of 128 (each phone's GuideIndex) mint fewer, so rows never
  // evict each other.
  const token = (value: Minted) => {
    const name = named(value);
    const known = minted.get(name);
    const held = known === undefined ? undefined : tokens.get(known);

    if (
      known !== undefined &&
      held?.entry === value.entry &&
      held.part === value.part &&
      held.generation === value.generation
    ) {
      tokens.delete(known);
      tokens.set(known, held);

      return known;
    }

    const oldest = tokens.entries().next().value;

    if (tokens.size >= 8192 && oldest) {
      withdraw(oldest[1]);
      drop(oldest[0]);
    }

    const key = id();
    tokens.set(key, value);
    minted.set(name, key);

    return key;
  };

  const validToken = (value: Token) =>
    value.layout === layout &&
    stands(value.owner, value.entry) &&
    parts.get(value.part.subscriptionId) === value.part &&
    value.entry.generation === value.generation &&
    usable(value.generation);

  /** Withdraws the reads of a subscription's channels, from external guides too. */
  const withdrawChannels = (subscriptionId: string) => {
    revise();

    for (const [key, value] of tokens)
      if (value.part.subscriptionId === subscriptionId) {
        withdraw(value);
        drop(key);
      }
  };

  /** Withdraws every read handed out, and refuses those under way. */
  const withdrawAll = () => {
    revise();
    layout++;

    for (const value of tokens.values()) withdraw(value);
    tokens.clear();
    minted.clear();
  };

  const cancelEntry = (entry: Entry) => {
    entry.refreshAbort?.abort();
    invalidate(entry);

    for (const job of entry.jobs) void cancel(job);
  };

  const connect = () => {
    if (lifecycle.length) return;
    const native = port();

    if (native.addListener)
      lifecycle = [
        native.addListener("foreground", () => service.foreground()),
        native.addListener("background", () => service.background()),
      ];
  };

  async function refresh(key: string, explicit = true): Promise<void> {
    if (!foreground) return;
    let entry = entries.get(key);

    // A failed activation has no usable lease. The public Retry action must acquire one.
    if (!entry && explicit && originOf(key)) {
      await service.attach(key);
      entry = entries.get(key);
    }

    if (!entry || entry.activating || !entry.source || !stands(key, entry) || !foreground) return;

    if (entry.refresh) return entry.refresh;

    if (!explicit && now() - entry.failedAt < BACKOFF) return;
    const source = entry.source;
    const lease = entry.activation.lease;
    const job = id();
    entry.jobs.add(job);
    const controller = new AbortController();
    const startedCycle = foregroundCycle;
    entry.refreshAbort = controller;
    entry.refresh = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let expired = false;

      try {
        const native = port();

        if (!native.begin(entry.activation.lease, job)) throw new GuideFault("busy");
        timer = setTimeout(() => {
          expired = true;
          entry.failedAt = now();

          if (stands(key, entry) && foreground) update(key, { error: "time" });
          controller.abort();
          void cancel(job);
        }, 180_000);
        const wanted = () => !controller.signal.aborted && foreground && stands(key, entry);
        update(key, { activity: "loading", error: null });

        if (!source.provider.liveGuideRequest) throw new GuideFault("unavailable");
        const request = await source.provider.liveGuideRequest(controller.signal);

        if (!wanted()) return;

        if (request.kind === "none") {
          // Only an authoritative provider answer clears availability.
          if (entry.generation !== null || entry.noneAt === -Infinity) {
            pendingForget.add(key);
            native.revoke(key);
            const forgotten = await native.forget(key).catch(() => false);

            if (forgotten) pendingForget.delete(key);

            if (!stands(key, entry)) return;

            try {
              // A withdrawn guide still on disk never opens again: attach() erases it first.
              if (!forgotten) throw new GuideFault("disk");
              entry.activation = await native.attach(key, source.revision);
            } catch {
              if (stands(key, entry)) {
                cancelEntry(entry);
                entries.delete(key);
                attachFailedAt.set(key, now());
                // Once erased, the provider's answer stands: it has no guide, though its store
                // couldn't be opened again (`error`).
                update(key, {
                  availability: forgotten ? "none" : "unknown",
                  activity: "idle",
                  error: "unavailable",
                });
              }

              return;
            }

            if (!stands(key, entry)) return;
            entry.generation = null;
            invalidate(entry);
          }

          entry.noneAt = now();
          entry.failedAt = -Infinity;
          update(key, { availability: "none", error: null });

          return;
        }

        // The provider now names a guide address, so a failed download must stay stale for backoff.
        entry.noneAt = -Infinity;

        const result = await ingest(
          native,
          entry.activation.lease,
          job,
          request,
          source,
          now(),
          wanted,
        );

        // An ok publish is already committed. Background/deadline cannot roll it back.
        // Source/entry replacement still rejects the receipt, including remove/re-add.
        if (!stands(key, entry) || entry.activation.lease !== lease) return;

        if (result.kind === "ok") {
          entry.generation = result.value;

          // An external guide can now answer channels another guide answered before.
          if (externals.has(key)) withdrawAll();
          else withdrawChannels(key);

          entry.failedAt = -Infinity;
          update(key, { availability: "available", error: null });
        } else if (wanted() && result.kind === "failed") throw new GuideFault(result.error);
      } catch (cause) {
        if (stands(key, entry) && foreground && (!controller.signal.aborted || expired)) {
          entry.failedAt = now();
          update(key, {
            error: expired ? "time" : cause instanceof GuideFault ? cause.problem : "network",
          });
        }
      } finally {
        clearTimeout(timer);
        await cancel(job);
        entry.jobs.delete(job);
        delete entry.refresh;
        delete entry.refreshAbort;

        if (stands(key, entry)) {
          update(key, { activity: "idle" });

          // A foreground event while cancellation drained gets one fresh attempt.
          if (
            foreground &&
            foregroundCycle !== startedCycle &&
            controller.signal.aborted &&
            !expired &&
            status(key).stale
          )
            void refresh(key, false);
        }
      }
    })();

    return entry.refresh;
  }

  /** The channel an owned key names, by its canonical key, with its subscription's Part. */
  const channelOf = (key: string) => {
    // One subscription's id can begin another's: the longest that lists the channel owns it.
    const named = [...parts.values()]
      .filter((part) => key.startsWith(`${part.subscriptionId}:`))
      .sort((a, b) => b.subscriptionId.length - a.subscriptionId.length);

    for (const part of named) {
      const channel = part.byId.get(key.slice(part.subscriptionId.length + 1));

      if (channel) return { part, channel };
    }

    return null;
  };

  /** The guide ids to read a channel by, a pass over every guide each: its mapped id, then its own. */
  const passesOf = ({ part, channel }: NonNullable<ReturnType<typeof channelOf>>) => {
    const own = part.guideIds.get(channel.id) ?? [];
    const mapped = mappings.get(channel.key);

    return (mapped ? [[mapped], own.filter((id) => id !== mapped)] : [own]).filter(
      (ids) => ids.length > 0,
    );
  };

  /**
   * What to read a channel by, in order, from each guide with a usable generation: its mapped id,
   * then its own ids, or only `trying`.
   */
  const candidates = (key: string, trying?: string): Token[] => {
    const found = channelOf(key);

    if (!found) return [];
    const { part, channel } = found;

    const guides = [part.subscriptionId, ...externals.keys()].flatMap((owner) => {
      const entry = entries.get(owner);

      return entry?.generation && stands(owner, entry) && usable(entry.generation)
        ? [{ owner, entry, generation: entry.generation }]
        : [];
    });

    return (trying ? [[trying]] : passesOf(found)).flatMap((ids) =>
      guides.map((read) => ({ ...read, part, ids, key: channel.key, start: -1, layout })),
    );
  };

  type Asked<T> =
    | { readonly kind: "ok"; readonly value: T }
    | { readonly kind: "stale" }
    | { readonly kind: "failed"; readonly error: GuideProblem };

  type First =
    | { readonly kind: "ok"; readonly captured: Token; readonly answer: Query }
    | { readonly kind: "none" }
    | { readonly kind: "stale" }
    | { readonly kind: "failed"; readonly error: GuideProblem };

  /**
   * The first candidate whose guide has the channel, with its answer; keeps trying remaining
   * guides if one fails or goes stale, returning the first failure only when none answers.
   */
  async function first(
    key: string,
    mode: "listing" | "day",
    day: Day,
    signal?: AbortSignal,
    trying?: string,
  ): Promise<First> {
    let failed: Extract<Asked<Query>, { readonly kind: "failed" }> | null = null;
    let stale = false;

    for (const captured of candidates(key, trying)) {
      const outcome = await query(captured, mode, day, signal);

      if (signal?.aborted) return { kind: "stale" };

      if (outcome.kind === "failed") {
        failed ??= outcome;
        continue;
      }

      if (outcome.kind === "stale") {
        stale = true;
        continue;
      }

      if (outcome.value.guideId) return { kind: "ok", captured, answer: outcome.value };
    }

    return failed ?? (stale ? { kind: "stale" } : { kind: "none" });
  }

  function query(
    value: Token,
    mode: "listing" | "day" | "detail",
    day: Day,
    signal?: AbortSignal,
  ): Promise<Asked<Query>> {
    return ask(value, signal, (native, lease, job) =>
      native.query(
        lease,
        value.generation.id,
        job,
        value.ids,
        now(),
        mode,
        day.from,
        day.until,
        value.start,
      ),
    );
  }

  /**
   * Runs `read` as a job of `value`'s guide within its 2 second budget: its answer, `stale` where
   * `value` no longer stands, `signal` aborted or the background overtook it (`readsInBackground`),
   * or `failed` where a standing guide could not be read in the foreground (disk error, timeout,
   * refusal, rejection).
   */
  async function ask<T>(
    value: Token,
    signal: AbortSignal | undefined,
    read: (native: GuideNative, lease: string, job: string) => Promise<Result<T>>,
  ): Promise<Asked<T>> {
    if (signal?.aborted || (!foreground && !readsInBackground) || !validToken(value))
      return { kind: "stale" };
    const startedCycle = foregroundCycle;
    let native: GuideNative;

    try {
      native = port();
    } catch (cause) {
      return {
        kind: "failed",
        error: cause instanceof GuideFault ? cause.problem : "unavailable",
      };
    }

    const job = id();
    value.entry.jobs.add(job);

    if (!native.begin(value.entry.activation.lease, job)) {
      value.entry.jobs.delete(job);

      if (
        signal?.aborted ||
        !foreground ||
        foregroundCycle !== startedCycle ||
        !validToken(value) ||
        value.entry.activating
      )
        return { kind: "stale" };

      return { kind: "failed", error: "busy" };
    }

    const stop = () => void cancel(job);

    signal?.addEventListener("abort", stop, { once: true });
    let expired = false;

    const timeout = setTimeout(() => {
      expired = true;
      stop();
    }, 2000);

    let result: Result<T> | undefined;
    let thrown = false;
    let caught: unknown;

    try {
      result = await read(native, value.entry.activation.lease, job);
    } catch (cause) {
      thrown = true;
      caught = cause;
    } finally {
      await cancel(job);
      clearTimeout(timeout);
      signal?.removeEventListener("abort", stop);
      value.entry.jobs.delete(job);
    }

    // Cleanup is an asynchronous boundary too. Validate at the final public return.
    if (signal?.aborted || !validToken(value)) return { kind: "stale" };
    const answered = !expired && result?.kind === "ok";

    if ((!foreground || foregroundCycle !== startedCycle) && !(readsInBackground && answered))
      return { kind: "stale" };

    if (expired) return { kind: "failed", error: "time" };

    if (thrown)
      return {
        kind: "failed",
        error: caught instanceof GuideFault ? caught.problem : "reply",
      };

    if (result?.kind === "ok") return { kind: "ok", value: result.value };

    if (result?.kind === "failed") return { kind: "failed", error: result.error };

    if (result?.kind === "changed" && value.entry.activating) return { kind: "stale" };

    return { kind: "failed", error: result?.kind === "cancelled" ? "busy" : "unavailable" };
  }

  /**
   * The owner's minute: a guide that couldn't be opened is tried again after BACKOFF, or at once
   * when `returning` to the app.
   */
  const tick = (returning = false) => {
    for (const key of entries.keys()) {
      update(key);

      if (status(key).stale) void refresh(key, false);
    }

    if (!foreground) return;

    for (const [key, current] of state.get()) {
      if (entries.has(key) || current.error !== "unavailable") continue;
      const source = originOf(key);

      if (!source || attaching.get(key) === source) continue;

      if (!returning && now() - (attachFailedAt.get(key) ?? -Infinity) < BACKOFF) continue;
      void service.attach(key);
    }
  };

  /** The owner's minute runs in the foreground while anything follows it. */
  const followed = (subscribe: (listener: () => void) => () => void) => (listener: () => void) => {
    const stop = subscribe(listener);
    let following = true;
    listeners++;

    if (listeners === 1 && foreground) clock = setInterval(() => tick(), 60_000);

    return () => {
      if (!following) return;
      following = false;
      stop();

      if (--listeners === 0) {
        clearInterval(clock);
        clock = undefined;
      }
    };
  };

  /** Follows what reads stand on, which keeps the minute where `readsKeepMinute`. */
  const reading = readsKeepMinute ? followed : (subscribe: typeof state.subscribe) => subscribe;

  const service = {
    status,
    /** Immutable owner snapshot for React; notifications also carry the foreground minute tick. */
    getSnapshot: state.get,
    /** Changes when guide contents, channel ids or mappings invalidate listing answers, not status. */
    listingRevision: { get: revision.get, subscribe: reading(revision.subscribe) },
    /**
     * Changes as the detail tokens schedule() handed out for a channel's own key (`Channel.key`)
     * on the day from `on` are withdrawn, as by background() or eviction, and may change as other
     * channel days are; it never changes back.
     */
    withdrawn: (key: string, on: number) => withdrawals.get(read(key, on)) ?? floor,
    /**
     * Makes the tokens held for `keys`, each a channel's own (`Channel.key`), on the day from `on`
     * the last to be evicted, page cursors too, as reading their days again would: a screen calls
     * it for rows it goes on showing without a read.
     */
    renew(keys: readonly string[], on: number) {
      const shown = new Set(keys);
      const held: [string, Minted][] = [];

      for (const entry of tokens)
        if (entry[1].on === on && shown.has(entry[1].key)) held.push(entry);

      for (const [key, value] of held) {
        tokens.delete(key);
        tokens.set(key, value);
      }
    },
    /** Notifies, once a run of them is over, that `withdrawn` changed. */
    withdrawals: { get: withdrawing.get, subscribe: withdrawing.subscribe },
    /** Whether the app is in the foreground: screens read, and show what they read, only then. */
    awake: { get: awake.get, subscribe: reading(awake.subscribe) },
    subscribe: followed(state.subscribe),
    /**
     * At launch: restores the saved guides of `ids` and erases the rest, keeping unread those
     * whose id starts with one of `kept` (native.ts `restore`).
     */
    async restore(ids: readonly string[], kept: readonly string[] = []) {
      const cycle = ++era;

      for (const entry of entries.values()) cancelEntry(entry);
      entries.clear();
      attachFailedAt.clear();
      attaching.clear();
      pendingForget.clear();
      withdrawAll();

      try {
        connect();
        const restored = await port().restore(ids, kept);

        if (cycle !== era) return;

        for (const value of restored) {
          if (!ids.includes(value.subscriptionId)) continue;

          if ("error" in value) {
            update(value.subscriptionId, {
              availability: "unknown",
              activity: "idle",
              error: value.error,
            });
            continue;
          }

          const entry: Entry = {
            activation: value.activation,
            source: undefined,
            generation: value.activation.generation,
            noneAt: -Infinity,
            failedAt: -Infinity,
            jobs: new Set(),
          };

          entries.set(value.subscriptionId, entry);
          update(value.subscriptionId, {
            availability: usable(entry.generation) ? "available" : "unknown",
            activity: "idle",
            error: value.activation.error ?? null,
          });
        }
      } catch {
        for (const key of ids) update(key, { error: "unavailable" });
      }
    },
    async attach(key: string) {
      const source = originOf(key);
      const cycle = era;

      if (!source) return;
      const before = entries.get(key);

      if (before?.source === source) return;
      let pending: Entry | undefined;

      if (before) {
        cancelEntry(before);
        pending = {
          activation: before.activation,
          activating: true,
          source,
          generation: before.generation,
          noneAt: -Infinity,
          failedAt: -Infinity,
          jobs: new Set(),
        };
        entries.set(key, pending);
      }

      const version = (versions.get(key) ?? 0) + 1;
      versions.set(key, version);
      attaching.set(key, source);

      try {
        connect();
        const native = port();

        if (pendingForget.has(key)) {
          if (!(await native.forget(key))) throw new GuideFault("disk");
          pendingForget.delete(key);

          if (originOf(key) !== source || versions.get(key) !== version || cycle !== era) return;
        }

        const activation = await native.attach(key, source.revision);

        if (originOf(key) !== source || versions.get(key) !== version || cycle !== era) return;

        const entry: Entry = pending ?? {
          activation,
          source,
          generation: activation.generation,
          noneAt: -Infinity,
          failedAt: -Infinity,
          jobs: new Set(),
        };

        invalidate(entry);
        entry.activation = activation;
        entry.generation = activation.generation;
        delete entry.activating;
        entries.set(key, entry);
        attachFailedAt.delete(key);
        update(key, {
          availability: usable(entry.generation) ? "available" : "unknown",
          activity: "idle",
          error: activation.error ?? null,
        });

        if (status(key).stale) void refresh(key, false);
      } catch {
        if (pending && entries.get(key) === pending) {
          cancelEntry(pending);
          entries.delete(key);
        }

        if (originOf(key) === source && versions.get(key) === version && cycle === era) {
          attachFailedAt.set(key, now());
          update(key, { availability: "unknown", activity: "idle", error: "unavailable" });
        }
      } finally {
        if (attaching.get(key) === source && versions.get(key) === version && cycle === era)
          attaching.delete(key);
      }
    },
    setPart(part: Part) {
      // The same part may come back filled in. Its list goes before screens hear and read again.
      listed.delete(part);
      parts.set(part.subscriptionId, part);
      withdrawChannels(part.subscriptionId);
    },
    /** Forgets a subscription's channels, as those of a login it no longer has: not its saved guide. */
    clearPart(key: string) {
      parts.delete(key);
      withdrawChannels(key);
    },
    /**
     * The external guides, in the order channels read them after their subscription's own, and
     * guide ids by `Channel.key`. Every read handed out before is withdrawn and screens told, so
     * they read again. A guide given a new link needs `attach` again.
     */
    configure(
      guides: ReadonlyMap<string, GuideOrigin | undefined>,
      mapped: ReadonlyMap<string, string>,
    ) {
      externals = guides;
      mappings = mapped;
      withdrawAll();
      state.set(new Map(state.get()));
    },
    /**
     * Each subscription's channels whose catalogue is read, once each (a variant's id names its
     * channel), in catalogue order. `listingRevision` changes as a catalogue is read or forgotten.
     * A subscription's list is the same array until its catalogue is set again.
     */
    channels(): ReadonlyMap<string, readonly GuideChannel[]> {
      return new Map(
        [...parts.values()].map((part) => {
          const channels = listed.get(part) ?? [...new Set(part.byId.values())];
          listed.set(part, channels);

          return [part.subscriptionId, channels];
        }),
      );
    },
    /** The channel `key` names, a variant's key its channel's, or null before its catalogue is read. */
    channel(key: string): GuideChannel | null {
      return channelOf(key)?.channel ?? null;
    },
    /** The guide ids channel `key`'s provider names it by, as its own guide is read. */
    guideIdsOf(key: string): readonly string[] {
      const found = channelOf(key);

      return found?.part.guideIds.get(found.channel.id) ?? [];
    },
    /**
     * What channel `key` shows now and next when mapped to `guideId`, and from which guide: its
     * subscription's or an external guide's id. Null where no guide has current programmes for it.
     */
    async preview(
      key: string,
      guideId: string,
      options?: { readonly signal?: AbortSignal },
    ): Promise<{ readonly guide: string; readonly listing: Listing } | null> {
      const outcome = await first(key, "listing", { from: 0, until: 0 }, options?.signal, guideId);

      if (outcome.kind === "failed") throw new GuideFault(outcome.error);

      if (outcome.kind !== "ok" || options?.signal?.aborted || !validToken(outcome.captured))
        return null;

      return { guide: outcome.captured.owner, listing: listingOf(outcome.answer.rows, now()) };
    },
    /**
     * Up to 20 programmes on now or later whose title has every word of `text`, from every guide:
     * on now first, then by start. Each is on the first of `keys` (`Channel.key`, in the order
     * Search lists channels) whose programmes are read from the guide and id it was found by, as
     * `listings` reads them, and its `detail` reads it with `programme`. Nothing is found once guides,
     * sources, catalogues or mappings change during it. `unsearched` where a standing guide could
     * not be read in the foreground: its channels find nothing, and the rest find what they do.
     */
    async search(
      text: string,
      keys: readonly string[],
      options?: { readonly signal?: AbortSignal },
    ): Promise<ProgrammeSearch> {
      const signal = options?.signal;
      const none = { found: [], unsearched: false };
      const words = [...new Set(searchWords(text))];

      // Past what the native reader takes, as no title of its 300 characters folds to more.
      if (
        words.length === 0 ||
        words.length > 160 ||
        words.some((word) => new TextEncoder().encode(word).length > 32768)
      )
        return none;

      // What every answer stands on, which a change during the search leaves it none of.
      const footing = () => [
        layout,
        foregroundCycle,
        revision.get(),
        ...[...entries].flatMap(([key, entry]) => [key, entry, entry.generation, originOf(key)]),
        ...parts.values(),
      ];

      const before = footing();
      const at = now();
      const turn = ++sequence;
      let unsearched = false;

      /** Runs `read` on `value`'s guide; `unsearched` where that guide stands but didn't answer. */
      const asked = async <T>(
        value: Token,
        read: (native: GuideNative, lease: string, job: string) => Promise<Result<T>>,
      ) => {
        const outcome = await ask(value, signal, read);

        if (outcome.kind === "failed") unsearched = true;

        return outcome.kind === "ok" ? outcome.value : null;
      };

      /** The guides that can be read, which one starts or stops being as time passes alone. */
      const readable = () =>
        [...entries].flatMap(([owner, entry]) =>
          stands(owner, entry) && usable(entry.generation) ? [entry] : [],
        );

      const standing = readable();
      const ground = [...before, ...standing];

      /** Asks every guide what it has now, or null with none to ask or no one waiting. */
      const route = async (): Promise<Routing | null> => {
        // The caller may change its own, now or once this is kept.
        const listed = [...keys];

        // The guide ids each guide has programmes for now, which tell which guide answers a
        // channel, or null for one that didn't say.
        const current = new Map<string, ReadonlySet<string> | null>();

        for (const key of listed) {
          if (current.size >= standing.length || signal?.aborted) break;

          for (const value of candidates(key))
            if (!current.has(value.owner)) {
              const answer = await asked(value, (native, lease, job) =>
                native.current(lease, value.generation.id, job, at),
              );

              current.set(value.owner, answer && new Set(answer.ids));
            }
        }

        // With no guide to read or no one waiting, no channel is worth a pass. A guide that failed
        // is in `current` as null, so `unsearched` still says so.
        if (current.size === 0 || signal?.aborted) return null;

        const guides = new Map<string, { asking: Token; by: Map<string, Token> }>();
        const places = new Map<string, number>();

        // Whether a channel has another guide or id to be read by once its first runs out.
        let handsOver = false;

        for (const [place, key] of listed.entries()) {
          let answered = false;

          for (const value of candidates(key)) {
            const ids = current.get(value.owner);

            // Which guide answers it is unknown past one that didn't say.
            if (ids === null) break;
            const guideId = value.ids.find((id) => ids?.has(id));

            if (!guideId) continue;

            if (answered) {
              handsOver = true;
              break;
            }

            if (places.has(value.key)) break;
            places.set(value.key, place);
            const read = guides.get(value.owner) ?? { asking: value, by: new Map() };
            guides.set(value.owner, read);

            if (!read.by.has(guideId)) read.by.set(guideId, value);
            answered = true;
            handsOver ||= value.ids.some((id) => id !== guideId && ids?.has(id));

            if (handsOver) break;
          }
        }

        const made = { at, turn, keys: listed, ground, guides, places };

        // Kept only where every guide answered, so one that failed is asked again, where no channel
        // hands over, which can be at any moment, while what it stands on does, and never in place
        // of a later search's.
        if (
          foreground &&
          !handsOver &&
          ![...current.values()].includes(null) &&
          (!routed || routed.turn < turn) &&
          same([...footing(), ...readable()], ground)
        )
          routed = made;

        return made;
      };

      // Time alone only takes guide ids from what a guide has now, and no channel of one kept has
      // another to go to, so it still answers as asking every guide again would.
      const kept =
        routed &&
        routed.at <= at &&
        minuteOf(routed.at) === minuteOf(at) &&
        same(routed.ground, ground) &&
        same(routed.keys, keys)
          ? routed
          : null;

      const routing = kept ?? (await route());

      if (!routing || signal?.aborted) return none;
      const { guides, places } = routing;

      const found: { captured: Token; match: Match }[] = [];

      for (const { asking, by } of guides.values()) {
        const answer = await asked(asking, (native, lease, job) =>
          native.search(lease, asking.generation.id, job, [...by.keys()], words, at, 20),
        );

        for (const match of answer?.rows ?? []) {
          const captured = by.get(match.guideId);

          if (captured) found.push({ captured, match });
        }
      }

      if (signal?.aborted || !foreground || !same(footing(), before)) return none;
      const rank = ({ match }: (typeof found)[number]) => (match.start <= at ? 0 : 1);

      const programmes = found
        .filter(({ captured }) => validToken(captured))
        .sort(
          (a, b) =>
            rank(a) - rank(b) ||
            a.match.start - b.match.start ||
            places.get(a.captured.key)! - places.get(b.captured.key)!,
        )
        .slice(0, 20)
        .map(({ captured, match: { guideId, start, stop, title } }) => ({
          key: captured.key,
          programme: {
            start,
            stop,
            title,
            detail: token({ ...captured, ids: [guideId], start, on: localDay(start).from }),
          },
        }));

      return { found: programmes, unsearched };
    },
    async forget(key: string): Promise<boolean> {
      withdrawChannels(key);
      const version = (versions.get(key) ?? 0) + 1;
      versions.set(key, version);
      const entry = entries.get(key);
      entries.delete(key);
      attachFailedAt.delete(key);
      attaching.delete(key);

      if (erasesForgotten) pendingForget.add(key);
      else pendingForget.delete(key);
      parts.delete(key);
      state.set(new Map([...state.get()].filter(([id]) => id !== key)));

      try {
        port().revoke(key);

        if (entry) cancelEntry(entry);

        const forgotten = await port().forget(key);

        // A later removal or attach still waits for its own erasure.
        if (forgotten && versions.get(key) === version) pendingForget.delete(key);

        return forgotten;
      } catch {
        return false;
      }
    },
    refresh,
    foreground() {
      if (!foreground || !ignoresRepeatedForeground) foregroundCycle++;
      foreground = true;
      awake.set(true);

      if (listeners && !clock) clock = setInterval(() => tick(), 60_000);
      tick(true);
    },
    background() {
      foreground = false;
      awake.set(false);
      clearInterval(clock);
      clock = undefined;

      for (const entry of entries.values()) cancelEntry(entry);
    },
    /** Failed channel reads have no map entry; other channels still answer. */
    async listings(
      keys: readonly string[],
      options?: { readonly signal?: AbortSignal },
    ): Promise<ReadonlyMap<string, Listing>> {
      if (keys.length > 40) throw new GuideFault("reply");
      const answers = new Map<string, First>();

      // Retain each requested alias independently. Later batches must not hide earlier captures.
      for (let offset = 0; offset < keys.length; offset += 2)
        await Promise.all(
          keys.slice(offset, offset + 2).map(async (key) => {
            answers.set(key, await first(key, "listing", { from: 0, until: 0 }, options?.signal));
          }),
        );
      const result = new Map<string, Listing>();
      const at = now();

      for (const [key, outcome] of answers) {
        if (outcome.kind === "failed" && !options?.signal?.aborted) continue;

        const rows =
          !options?.signal?.aborted && outcome.kind === "ok" && validToken(outcome.captured)
            ? outcome.answer.rows
            : undefined;

        result.set(key, listingOf(rows ?? [], at));
      }

      return result;
    },
    async schedule(
      key: string,
      day: Day,
      cursor?: string,
      options?: { readonly signal?: AbortSignal },
    ): Promise<DayPage> {
      if (
        !Number.isFinite(day.from) ||
        !Number.isFinite(day.until) ||
        day.until <= day.from ||
        day.until - day.from > GUIDE_DAY_MS
      )
        throw new GuideFault("time");
      const whole = localDay(day.from);

      if (whole.from !== day.from || whole.until !== day.until) throw new GuideFault("time");
      let read: { readonly captured: Token; readonly answer: Query } | null = null;

      if (cursor) {
        const captured = tokens.get(cursor);

        if (
          captured &&
          validToken(captured) &&
          captured.day?.from === day.from &&
          captured.day.until === day.until &&
          channelOf(key)?.channel.key === captured.key
        ) {
          const outcome = await query(captured, "day", day, options?.signal);

          if (outcome.kind === "failed") throw new GuideFault(outcome.error);

          if (outcome.kind === "ok") read = { captured, answer: outcome.value };
        }
      } else {
        const outcome = await first(key, "day", day, options?.signal);

        if (outcome.kind === "failed") throw new GuideFault(outcome.error);

        if (outcome.kind === "ok") read = { captured: outcome.captured, answer: outcome.answer };
      }

      const guideId = read?.answer.guideId;

      if (!read || !guideId || options?.signal?.aborted || !validToken(read.captured))
        return { programmes: [], cursor: null };
      const { captured, answer } = read;
      const ids = [guideId];

      const programmes = answer.rows.map(({ start, stop, title }) => ({
        start,
        stop,
        title,
        detail: token({ ...captured, ids, start, on: day.from }),
      }));

      const last = programmes.at(-1);

      return {
        programmes,
        guide: captured.owner,
        cursor:
          answer.more && last
            ? token({ ...captured, ids, start: last.start, day, on: day.from })
            : null,
      };
    },
    /** The status of the guide that minted a programme token, including custom guides. */
    programmeStatus(key: string, start: number, detail?: string): GuideStatus | null {
      const byDetail = detail ? tokens.get(detail) : undefined;

      // The latest read's: a guide that answered before may still stand once another does again.
      const captured =
        byDetail && validToken(byDetail)
          ? byDetail
          : [...tokens.values()].findLast(
              (value) => value.key === key && value.start === start && validToken(value),
            );

      return captured ? status(captured.owner) : null;
    },
    async programme(
      detail: string,
      options?: { readonly signal?: AbortSignal },
    ): Promise<Programme | null> {
      const captured = tokens.get(detail);

      if (!captured || !validToken(captured)) return null;
      const outcome = await query(captured, "detail", { from: 0, until: 0 }, options?.signal);

      if (outcome.kind === "failed") throw new GuideFault(outcome.error);

      if (options?.signal?.aborted || outcome.kind !== "ok" || !validToken(captured)) return null;

      // Newest again once read, so a programme read as it shows outlasts the day pages minted after
      // it. One evicted meanwhile stays withdrawn.
      if (tokens.delete(detail)) tokens.set(detail, captured);

      return outcome.value.rows[0] ?? null;
    },
    /**
     * The programme channel `key` (`Channel.key`) has starting exactly at `start`, from the
     * first guide with current programmes for it, as `listings` reads it: null where that guide
     * lists nothing starting then. A guide before it that couldn't be read or isn't ready ends the
     * search, as a later one never answers for it; only one its provider says it has none of, and
     * that isn't opening or downloading again, is passed over. Throws `GuideFault` where that
     * guide failed, and answers undefined where nothing is known yet: no guide lists the channel,
     * one is still loading, or the read was aborted or withdrawn.
     */
    async programmeAt(
      key: string,
      start: number,
      options?: { readonly signal?: AbortSignal },
    ): Promise<Programme | null | undefined> {
      const found = channelOf(key);

      if (!found) return undefined;

      for (const ids of passesOf(found))
        for (const owner of [found.part.subscriptionId, ...externals.keys()]) {
          if (options?.signal?.aborted) return undefined;
          const entry = entries.get(owner);
          const standing = entry && stands(owner, entry) ? entry : null;
          const generation = standing?.generation ?? null;

          if (!standing || !generation || !usable(generation)) {
            const { availability, activity, error } = status(owner);

            if (error) throw new GuideFault(error);

            // While it opens or downloads again, its provider's last answer may no longer hold.
            if (
              standing &&
              !standing.activating &&
              !generation &&
              availability === "none" &&
              activity === "idle"
            )
              continue;

            return undefined;
          }

          const captured: Token = {
            owner,
            entry: standing,
            generation,
            part: found.part,
            ids,
            key: found.channel.key,
            start,
            layout,
          };

          const outcome = await query(captured, "detail", { from: 0, until: 0 }, options?.signal);

          if (options?.signal?.aborted || outcome.kind === "stale") return undefined;

          if (outcome.kind === "failed") throw new GuideFault(outcome.error);

          if (outcome.value.guideId) {
            token({ ...captured, ids: [outcome.value.guideId], on: localDay(start).from });

            return outcome.value.rows[0] ?? null;
          }
        }

      return undefined;
    },
  };

  return service;
}
