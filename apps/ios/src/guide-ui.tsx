import type { Listing, Programme } from "@mrstreamer/contracts/guide";
import { defined } from "@mrstreamer/core/defined";
import { formatDate } from "@mrstreamer/core/i18n";
import { router, useIsFocused } from "expo-router";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { StyleSheet, Text, View, type StyleProp, type TextStyle } from "react-native";
import { guide, type Day, type DayPage, type GuideStatus, type ScheduleItem } from "./guide.ts";
import { t } from "./i18n/live.ts";
import { usePlayback } from "./playback.ts";
import type { Library } from "./library.ts";
import { currentSource, onSignedIn } from "./sources.ts";
import { colors } from "./ui.tsx";

export type GuideOrigin = "home" | "live";

/** Routes carry only owned channel keys and the owner's opaque detail token. */
export function openSchedule(origin: GuideOrigin, channel: string) {
  router.push({
    pathname: origin === "home" ? "/schedule" : "/live/schedule",
    params: { channel },
  });
}

export function openProgramme(origin: GuideOrigin, channel: string, detail: string) {
  router.push({
    pathname: origin === "home" ? "/programme" : "/live/programme",
    params: { channel, detail },
  });
}

/** A calendar day's first valid instant, including a DST transition that skips midnight. */
export function localDay(at: number, offset = 0): Day {
  const date = new Date(at);
  const from = new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);
  const until = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1);

  return { from: from.getTime(), until: until.getTime() };
}

/** A day's heading over a Schedule or the Guide grid: Today, else its short date, as "Fri 2 Oct". */
export const dayLabel = (day: Day, now: number) =>
  day.from === localDay(now).from ? t("Today") : formatDate(day.from, "weekdayDay");

/** A moment's time of day in the interface language: "21:00", "09:00 PM". */
export const programmeTime = (at: number) => formatDate(at, "time");

export const programmeRange = (programme: Pick<Programme, "start" | "stop">) =>
  `${programmeTime(programme.start)}–${programmeTime(programme.stop)}`;

const nothing = () => () => {};

const authorityOf = (ids: readonly string[], snapshot: ReturnType<typeof guide.getSnapshot>) =>
  ids
    .map((id) => {
      const status = snapshot.get(id);

      return status?.availability === "none"
        ? "none"
        : status?.fetchedAt == null
          ? "cold"
          : "cache";
    })
    .join(":");

const revisionOf = (ids: readonly string[]) =>
  JSON.stringify(ids.map((id) => guide.getSnapshot().get(id)?.fetchedAt ?? null));

/** Focus owns subscriptions, not settled presentation. Source revisions contain no private inputs. */
export function useGuideOwner(subscriptionIds: readonly string[] = []) {
  const inStack = useIsFocused();
  const { watch } = usePlayback();
  const focused = inStack && !watch;
  const signature = JSON.stringify([...new Set(subscriptionIds)]);
  const ids = useMemo(() => JSON.parse(signature) as string[], [signature]);

  const getSources = useCallback(
    () => JSON.stringify(ids.map((id) => currentSource(id)?.revision ?? null)),
    [ids],
  );

  const subscribe = useCallback(
    (listener: () => void) => (focused ? guide.subscribe(listener) : nothing()),
    [focused],
  );

  const subscribeSources = useCallback(
    (listener: () => void) => (focused ? onSignedIn(listener) : nothing()),
    [focused],
  );

  const snapshot = useSyncExternalStore(subscribe, guide.getSnapshot);
  const sources = useSyncExternalStore(subscribeSources, getSources);
  const authority = authorityOf(ids, snapshot);
  const identity = useMemo(() => ({ sources, authority }), [sources, authority]);

  const valid = useCallback(
    () => getSources() === sources && authorityOf(ids, guide.getSnapshot()) === authority,
    [getSources, sources, ids, authority],
  );

  return { snapshot, focused, now: Date.now(), identity, valid, revision: revisionOf(ids) };
}

/** Every read answers in whole: nothing of the one before it stays. */
const whole = <T,>(value: T) => value;

/**
 * Keep the same authorized presentation mounted while its next read is pending or fails. `keep`
 * fills in what a read answered in part from the one shown before it.
 */
export function useGuideRead<T>(
  load: (signal: AbortSignal) => Promise<T>,
  subscriptionIds: readonly string[],
  keep: (value: T, before: T) => T = whole,
) {
  const { snapshot, focused, now, identity, valid } = useGuideOwner(subscriptionIds);
  const request = useMemo(() => ({ load, identity }), [load, identity]);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);

  const [result, setResult] = useState<{
    request: typeof request;
    snapshot: typeof snapshot;
    attempt: number;
    value: T | undefined;
    failed: boolean;
  } | null>(null);

  useEffect(() => {
    if (!focused) return;
    const controller = new AbortController();
    void load(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted && valid())
          setResult((before) => ({
            request,
            snapshot,
            attempt,
            value:
              before?.request === request && before.value !== undefined
                ? keep(value, before.value)
                : value,
            failed: false,
          }));
      },
      () => {
        if (!controller.signal.aborted && valid())
          setResult((before) => ({
            request,
            snapshot,
            attempt,
            value: before?.request === request ? before.value : undefined,
            failed: true,
          }));
      },
    );

    return () => controller.abort();
  }, [request, load, snapshot, attempt, focused, valid, keep]);
  const current = result?.request === request ? result : null;

  return {
    value: current?.value,
    failed: current?.failed ?? false,
    pending: focused && (!current || current.snapshot !== snapshot || current.attempt !== attempt),
    retry,
    request,
    snapshot,
    now,
  };
}

type Listings = ReadonlyMap<string, Listing>;

/** A channel that couldn't be read has no entry (guide.ts `listings`): its last one still stands. */
const keepListings = (value: Listings, before: Listings): Listings =>
  new Map([...before, ...value]);

export function useGuideListings(keys: readonly string[], catalogue: Library | null) {
  const signature = JSON.stringify(keys.slice(0, 40));
  const requested = useMemo(() => JSON.parse(signature) as string[], [signature]);

  const load = useCallback(
    (signal: AbortSignal) =>
      guide.listings(
        requested.filter((key) => catalogue?.byKey.has(key)),
        { signal },
      ),
    [requested, catalogue],
  );

  return useGuideRead(
    load,
    requested.flatMap((key) => catalogue?.byKey.get(key)?.subscriptionId ?? []),
    keepListings,
  );
}

/** Caps the Guide grid rows read for a day; they are read two channels at a time. */
export const GRID_ROWS = 24;

/**
 * A channel's programmes on a day, in the grid: at most this many of the owner's day pages of
 * 128, so the rows in view mint fewer detail tokens than the owner keeps (guide.ts) and a row
 * read again never evicts another's.
 */
const GRID_PAGES = 2;

/**
 * Programmes kept of the grid's rows out of view, about 32 channels of 48. With the pages and
 * cursors of GRID_ROWS in view they are fewer than the owner's 8192 detail tokens (guide.ts). As
 * rows in view renew theirs, the owner evicts those of rows no longer kept first.
 */
const GRID_KEPT = 1536;

/** A channel's day as the grid shows it; `more` when it has programmes past the pages read. */
export interface GridDay {
  readonly programmes: readonly ScheduleItem[];
  readonly more: boolean;
  /** The guide that answered (`DayPage.guide`), whose status its notices follow. */
  readonly guide?: string;
  readonly failed?: true;
}

interface GridRead extends GridDay {
  /** Whether a page after the first was refused, so it is read again in the next minute. */
  readonly refused: boolean;
  /** The provider's login, guide and generation it was read under (`versionOf`). */
  readonly version: string;
  /** The minute it landed in: an empty day is read again in the next. */
  readonly minute: number;
}

const NO_ROWS: ReadonlyMap<string, GridDay> = new Map();

/** Whether a row stands for as long as its version does: an empty or refused one is tried again. */
const complete = (row: GridRead) => row.programmes.length > 0 && !row.refused;

/** The rows read on a day, by channel key: those out of view, the last seen last, then `view`'s. */
interface GridRows {
  readonly from: number;
  readonly catalogue: Library;
  /** The keys in view. */
  readonly view: readonly string[];
  readonly rows: ReadonlyMap<string, GridRead>;
}

/** What a row shows on: its provider's login, and whether that provider has a guide. */
const standingOf = (
  key: string,
  snapshot: ReturnType<typeof guide.getSnapshot>,
  catalogue: Library,
) => {
  const id = catalogue.byKey.get(key)?.subscriptionId ?? "";

  return JSON.stringify([currentSource(id)?.revision ?? null, authorityOf([id], snapshot)]);
};

// With the owner's tokens for the day, which going to the background or eviction withdraws, so a
// row's cells still open.
const versionOf = (
  key: string,
  from: number,
  snapshot: ReturnType<typeof guide.getSnapshot>,
  catalogue: Library,
) => {
  const id = catalogue.byKey.get(key)?.subscriptionId ?? "";

  return JSON.stringify([
    standingOf(key, snapshot, catalogue),
    snapshot.get(id)?.fetchedAt ?? null,
    guide.withdrawn(key, from),
  ]);
};

/**
 * `read` with the rows it keeps: every one in view, and of the rest the complete ones still under
 * their version, from the last seen, up to GRID_KEPT programmes.
 */
function keepSeen(
  { from, catalogue, view, rows }: GridRows,
  snapshot: ReturnType<typeof guide.getSnapshot>,
): GridRows {
  const kept: [string, GridRead][] = [];
  let room = GRID_KEPT;

  for (const [key, row] of [...rows].reverse()) {
    if (
      view.includes(key) ||
      !complete(row) ||
      row.version !== versionOf(key, from, snapshot, catalogue)
    )
      continue;
    room -= row.programmes.length;

    if (room < 0) break;
    kept.push([key, row]);
  }

  const next = new Map(kept.reverse());

  for (const key of view) {
    const row = rows.get(key);

    if (row) next.set(key, row);
  }

  return { from, catalogue, view, rows: next };
}

/** Runs reads `width` at a time, in the order asked for; an aborted one gives way at once. */
function lanes(width: number) {
  let free = width;
  const waiting: (() => void)[] = [];

  return async <T,>(signal: AbortSignal, read: () => Promise<T>) => {
    if (free > 0) free--;
    else await new Promise<void>((go) => waiting.push(go));

    try {
      if (signal.aborted) return undefined;

      const aborted = new Promise<undefined>((stop) =>
        signal.addEventListener("abort", () => stop(undefined), { once: true }),
      );

      return await Promise.race([read(), aborted]);
    } finally {
      const next = waiting.shift();

      if (next) next();
      else free++;
    }
  };
}

/** Reads `key`'s day, up to GRID_PAGES pages; undefined when aborted, `failed` on first-page error. */
async function readRow(key: string, day: Day, signal: AbortSignal) {
  const programmes: ScheduleItem[] = [];
  let cursor: string | undefined;
  let refused = false;
  let answering: string | undefined;

  for (let page = 0; page < GRID_PAGES && !signal.aborted; page++) {
    try {
      const got = await guide.schedule(key, day, cursor, { signal });
      programmes.push(...got.programmes);
      answering ??= got.guide;
      // A page after a cursor has programmes, so an empty one was refused.
      refused = cursor !== undefined && got.programmes.length === 0;
      cursor = got.cursor ?? undefined;

      if (!cursor) break;
    } catch {
      // First page failed: mark failed so the row says so and retries next minute;
      // keep earlier pages when a later page failed.
      if (page === 0)
        return signal.aborted
          ? undefined
          : { programmes: [], more: false, refused: true, failed: true as const };
      refused = true;
      break;
    }
  }

  return signal.aborted
    ? undefined
    : {
        programmes,
        more: cursor !== undefined || refused,
        refused,
        ...defined({ guide: answering }),
      };
}

/**
 * The Guide grid's days on a local day, by channel key, for the first GRID_ROWS of `keys`: those
 * in view, two at a time, as listings are read. A row shows once it is read and stays while it is
 * in view, and a complete one is kept past it while among the last GRID_KEPT programmes seen, so
 * scrolling back shows it without a read. A day is the same all through a guide's generation,
 * so a row is read again when its provider's login or guide changes, which first takes it away,
 * when its tokens are withdrawn, or, when it came back empty or with a page refused, in the next
 * minute or once back in view. Such a change aborts only that row's read in progress.
 */
export function useGuideGrid(keys: readonly string[], day: Day, catalogue: Library) {
  const signature = JSON.stringify(keys.slice(0, GRID_ROWS));
  const requested = useMemo(() => JSON.parse(signature) as string[], [signature]);
  // Every provider's, so each row's provider is followed.
  const ids = useMemo(() => [...catalogue.labels.keys()], [catalogue]);
  const { snapshot, focused: ownerFocused, now, identity } = useGuideOwner(ids);
  // Going to the background withdraws every token, so rows are read again only once back.
  const focused = useSyncExternalStore(guide.awake.subscribe, guide.awake.get) && ownerFocused;

  // Eviction withdraws tokens with no owner notification, so the rows that lost theirs follow this.
  const withdrawals = useSyncExternalStore(
    useCallback(
      (listener: () => void) => (focused ? guide.withdrawals.subscribe(listener) : nothing()),
      [focused],
    ),
    guide.withdrawals.get,
  );

  const [stored, setStored] = useState<GridRows>(() => ({
    from: day.from,
    catalogue,
    view: requested,
    rows: new Map(),
  }));

  // As the view changes, before anything is drawn, so a row that left it incomplete, or is past
  // those kept, never shows again before it is read.
  const settled =
    stored.view === requested ? stored : keepSeen({ ...stored, view: requested }, snapshot);

  if (settled !== stored) setStored(settled);

  const latest = useRef(settled);
  useLayoutEffect(() => {
    latest.current = settled;
  }, [settled]);

  // Each row's read in progress, under what it was started, so only a change to that aborts it.
  type Reading = { from: number; catalogue: Library; version: string; controller: AbortController };

  const reading = useRef(new Map<string, Reading>());
  const [lane] = useState(() => lanes(2));
  useEffect(() => {
    const running = reading.current;

    return () => {
      for (const read of running.values()) read.controller.abort();
      running.clear();
    };
  }, []);
  // Only what a row is read under starts reads, not every notification, which ingestion sends
  // often and would abort each read in progress.
  const minute = Math.floor(now / 60_000);

  const versioned = JSON.stringify(
    requested.map((key) => versionOf(key, day.from, snapshot, catalogue)),
  );

  useEffect(() => {
    const running = reading.current;
    const listed = JSON.parse(versioned) as string[];
    const versions = new Map(requested.map((key, index) => [key, listed[index] ?? ""] as const));

    // A read stops once its row leaves the view, or what it is read under changes.
    for (const [key, read] of running)
      if (
        !focused ||
        !versions.has(key) ||
        read.from !== day.from ||
        read.catalogue !== catalogue ||
        read.version !== versions.get(key)
      ) {
        read.controller.abort();
        running.delete(key);
      }

    if (!focused) return;

    const before =
      latest.current.from === day.from && latest.current.catalogue === catalogue
        ? latest.current.rows
        : null;

    // Rows shown without a read keep their tokens as long as those read now.
    guide.renew(
      requested.filter((key) => before?.get(key)?.version === versions.get(key)),
      day.from,
    );

    for (const key of requested) {
      const row = before?.get(key);
      const version = versions.get(key) ?? "";

      if (
        running.has(key) ||
        !catalogue.byKey.has(key) ||
        (row && row.version === version && (complete(row) || row.minute === minute))
      )
        continue;

      const read: Reading = {
        from: day.from,
        catalogue,
        version,
        controller: new AbortController(),
      };

      running.set(key, read);
      const { signal } = read.controller;
      void lane(signal, () => readRow(key, { from: day.from, until: day.until }, signal)).then(
        (got) => {
          if (running.get(key) === read) running.delete(key);

          // A read that a login or guide change or a withdrawal overtook is left out: each of
          // those notifies, so the row is read again under what changed.
          if (
            !got ||
            signal.aborted ||
            versionOf(key, day.from, guide.getSnapshot(), catalogue) !== version
          )
            return;
          const landed: GridRead = { ...got, version, minute: Math.floor(Date.now() / 60_000) };
          setStored((prior) => {
            const same = prior.from === day.from && prior.catalogue === catalogue;
            const existing = same ? prior.rows.get(key) : undefined;

            const nextRow: GridRead =
              landed.failed &&
              existing &&
              existing.version === version &&
              existing.programmes.length > 0
                ? { ...existing, refused: true, minute: landed.minute }
                : landed;

            const rows = new Map(same ? prior.rows : []).set(key, nextRow);

            return keepSeen(
              { from: day.from, catalogue, view: prior.view, rows },
              guide.getSnapshot(),
            );
          });
        },
      );
    }
  }, [day.from, day.until, catalogue, requested, versioned, minute, focused, lane]);

  const rows = useMemo(() => {
    if (settled.from !== day.from || settled.catalogue !== catalogue) return NO_ROWS;
    const shown = new Map<string, GridDay>();

    for (const [key, row] of settled.rows)
      if (row.version === versionOf(key, day.from, snapshot, catalogue)) shown.set(key, row);

    return shown;
    // `identity` and `withdrawals` follow each provider's login and tokens, as `versionOf` reads.
  }, [settled, day.from, catalogue, snapshot, identity, withdrawals]);

  return { rows, snapshot, now };
}

interface ListingRead {
  readonly listing: Listing;
  /** What every row in view was read under: once any of it changes, all are read again. */
  readonly footing: { readonly catalogue: Library };
  /** The provider's login and authority it was read under (`standingOf`). */
  readonly standing: string;
  /** The minute its read began in. */
  readonly minute: number;
}

const minuteOf = (at: number) => Math.floor(at / 60_000);

/** Whether `row` still says what is on at `at`: read this minute, and nothing began or ended since. */
const answers = (row: ListingRead | undefined, footing: ListingRead["footing"], at: number) =>
  row !== undefined &&
  row.footing === footing &&
  row.minute === minuteOf(at) &&
  (row.listing.now === null || row.listing.now.stop > at) &&
  (row.listing.next === null || row.listing.next.start > at);

/**
 * What is on now and next on the channels a Live list shows, by channel key. Scrolling reads only
 * the rows new to the view, two at a time and shown together: the others stay as they are, and
 * their reads under way go on. Every row in view is read again when the guide's status, contents
 * or mappings, a login or the catalogue changes, and on return to the screen or the app. A scroll
 * also reads again each row that failed, was read in an earlier minute, or whose programme ended
 * or next one began. A row keeps what it shows meanwhile, and goes blank at once only when its
 * provider's login or guide standing (`standingOf`) or any provider's channel list changes.
 */
export function useLiveListings(keys: readonly string[], catalogue: Library) {
  const signature = JSON.stringify([...new Set(keys)].slice(0, 40));
  const requested = useMemo(() => JSON.parse(signature) as string[], [signature]);
  // Every provider's, so scrolling to another provider's rows changes nothing of these.
  const ids = useMemo(() => [...catalogue.labels.keys()], [catalogue]);
  const { snapshot, focused: ownerFocused, now, identity } = useGuideOwner(ids);
  const focused = useSyncExternalStore(guide.awake.subscribe, guide.awake.get) && ownerFocused;

  // Mappings and added guides change what a channel answers, not always its provider's status.
  const revision = useSyncExternalStore(
    useCallback(
      (listener: () => void) => (focused ? guide.listingRevision.subscribe(listener) : nothing()),
      [focused],
    ),
    guide.listingRevision.get,
  );

  const footing = useMemo(
    () => ({ catalogue, snapshot, revision, identity, focused }),
    [catalogue, snapshot, revision, identity, focused],
  );

  const [rows, setRows] = useState<ReadonlyMap<string, ListingRead>>(() => new Map());
  // `rows` as last set, and the listings read under `footing` that wait for the rest of their
  // batch to be shown: a scroll reads neither again, and a change drops those waiting.
  const latest = useRef(rows);
  const landed = useRef({ footing, rows: new Map<string, ListingRead>() });
  const committed = useRef({ requested, footing });
  useLayoutEffect(() => {
    committed.current = { requested, footing };
  }, [requested, footing]);

  type Reading = { footing: ListingRead["footing"]; controller: AbortController };

  const reading = useRef(new Map<string, Reading>());
  const [lane] = useState(() => lanes(2));
  useEffect(() => {
    const running = reading.current;

    return () => {
      for (const read of running.values()) read.controller.abort();
      running.clear();
    };
  }, []);

  useEffect(() => {
    const running = reading.current;
    const visible = new Set(requested);

    for (const [key, read] of running)
      if (read.footing !== footing || !visible.has(key)) {
        read.controller.abort();
        running.delete(key);
      }

    if (landed.current.footing !== footing) landed.current = { footing, rows: new Map() };
    const waiting = landed.current.rows;

    if (!focused) return;
    const at = Date.now();

    const missing = requested.filter(
      (key) =>
        !running.has(key) &&
        catalogue.byKey.has(key) &&
        !answers(waiting.get(key) ?? latest.current.get(key), footing, at),
    );

    if (missing.length === 0) return;

    const reads = missing.map(async (key) => {
      const read: Reading = { footing, controller: new AbortController() };
      const { signal } = read.controller;
      const standing = standingOf(key, snapshot, catalogue);
      let minute = 0;
      running.set(key, read);
      // Out of date, so an earlier batch that ends first doesn't show it.
      waiting.delete(key);

      const got = await lane(signal, () => {
        minute = minuteOf(Date.now());

        return guide.listings([key], { signal });
      }).catch(() => undefined);

      // A scroll or a change stopped it, and may have begun another.
      if (running.get(key) !== read) return;
      // Before the rest of the batch, so a scroll can read a row that failed or expired again.
      running.delete(key);
      const listing = got?.get(key);

      // A channel that couldn't be read has no listing: its last one stays.
      if (listing) waiting.set(key, { listing, footing, standing, minute });
    });

    void Promise.all(reads).then(() => {
      // A change reads every row again, so none shows what was read before it. The change may not
      // be drawn yet, as while the screen is suspended, and can leave a read with an empty answer.
      if (
        waiting.size === 0 ||
        committed.current.footing !== footing ||
        guide.getSnapshot() !== snapshot ||
        guide.listingRevision.get() !== revision ||
        !guide.awake.get()
      )
        return;

      const next = new Map<string, ListingRead>();

      for (const key of committed.current.requested) {
        const read = waiting.get(key);

        const row =
          read?.standing === standingOf(key, snapshot, catalogue) ? read : latest.current.get(key);

        if (row?.footing.catalogue === catalogue) next.set(key, row);
      }

      waiting.clear();
      latest.current = next;
      setRows(next);
    });
  }, [requested, footing, catalogue, snapshot, revision, focused, lane]);

  const value = useMemo(() => {
    const shown = new Map<string, Listing>();

    for (const [key, row] of rows)
      if (
        row.footing.catalogue === catalogue &&
        row.standing === standingOf(key, snapshot, catalogue)
      )
        shown.set(key, row.listing);

    return shown;
    // `identity` follows each provider's login, as `standingOf` reads it.
  }, [rows, catalogue, snapshot, identity]);

  return { value, now };
}

/** Reload the represented page span atomically; never append with a prior generation's cursor. */
export function useGuideSchedule(key: string, day: Day, catalogue: Library) {
  const provider = catalogue.byKey.get(key)?.subscriptionId ?? "";
  const ids = useMemo(() => [provider], [provider]);
  const { snapshot, focused, identity, valid, revision } = useGuideOwner(ids);

  const request = useMemo(
    () => ({ key, day: { from: day.from, until: day.until }, catalogue, identity }),
    [key, day.from, day.until, catalogue, identity],
  );

  type Page = {
    request: typeof request;
    page: DayPage;
    pages: number;
    revision: string;
    failed: boolean;
    failedAppend: boolean;
  };

  type Work = { controller: AbortController; busy: boolean };

  const [result, setResult] = useState<Page | null>(null);
  const settled = useRef(result);
  settled.current = result;
  const active = useRef<Work | null>(null);
  const [busy, setBusy] = useState<Work | null>(null);

  const read = useCallback(
    (append = false) => {
      const work = active.current;

      if (!work || work.busy || work.controller.signal.aborted) return;
      const before = settled.current?.request === request ? settled.current : null;
      const version = revisionOf(ids);
      const notification = guide.getSnapshot();

      if (append && (!before?.page.cursor || before.revision !== version)) return;
      work.busy = true;
      setBusy(work);

      const wanted = () =>
        guide.getSnapshot() === notification &&
        active.current === work &&
        !work.controller.signal.aborted &&
        valid() &&
        revisionOf(ids) === version;

      const commit = (page: Page) => {
        settled.current = page;
        setResult(page);
      };

      void (async () => {
        try {
          let cursor = append ? (before?.page.cursor ?? undefined) : undefined;
          const programmes = append && before ? [...before.page.programmes] : [];
          let pages = append && before ? before.pages : 0;
          const count = append ? 1 : (before?.pages ?? 1);
          let answering = append ? before?.page.guide : undefined;

          for (let index = 0; index < count; index++) {
            const page = await guide.schedule(request.key, request.day, cursor, {
              signal: work.controller.signal,
            });

            if (!wanted()) return;
            programmes.push(...page.programmes);
            answering ??= page.guide;
            pages++;
            cursor = page.cursor ?? undefined;

            if (!cursor) break;
          }

          // An immutable day cannot become empty during a routine read refusal. Keep known rows.
          if (!append && programmes.length === 0 && before?.page.programmes.length) {
            commit({ ...before, failed: true, failedAppend: false });
          } else
            commit({
              request,
              page: {
                programmes,
                cursor: cursor ?? null,
                ...defined({ guide: answering }),
              },
              pages,
              revision: version,
              failed: false,
              failedAppend: false,
            });
        } catch {
          if (wanted())
            commit({
              request,
              page: before?.page ?? { programmes: [], cursor: null },
              pages: before?.pages ?? 1,
              revision: before?.revision ?? version,
              failed: true,
              failedAppend: append,
            });
        } finally {
          work.busy = false;
          setBusy((current) => (current === work ? null : current));
        }
      })();
    },
    [request, ids, valid],
  );

  useEffect(() => {
    if (!focused) return;
    const work = { controller: new AbortController(), busy: false };
    active.current = work;
    read();

    return () => {
      work.controller.abort();

      if (active.current === work) active.current = null;
    };
  }, [request, snapshot, focused, read]);
  const current = result?.request === request ? result : null;
  const loading = focused && (!current || (busy !== null && active.current === busy));
  const stale = current !== null && current.revision !== revision;

  return {
    page: current?.page,
    failed: current?.failed ?? false,
    loading,
    stale,
    retry: () => {
      const latestPage = settled.current?.request === request ? settled.current : null;

      const retryAppend =
        Boolean(latestPage?.failedAppend && latestPage.page.cursor) &&
        latestPage?.revision === revisionOf(ids);

      read(retryAppend);
    },
    more: () => read(true),
    canLoadMore: focused && !loading && !stale,
    snapshot,
  };
}

/**
 * Safe, deliberately small status copy, as live.ts's key: callers compare the key and show its
 * `t`. Recovery uses the existing account/settings path.
 */
export function guideMessage(status: GuideStatus | undefined) {
  if (!status) return null;

  if (status.availability === "available")
    return status.stale || status.error ? "Guide may be out of date" : null;

  if (status.error) return "Guide unavailable";

  if (status.activity === "loading") return "Loading guide…";

  if (status.availability === "none") return "No programme information";

  return null;
}

/** The owner decides now/next; the UI only formats them and clamps an ongoing programme. */
export function programmePresentation(listing: Listing | undefined, at: number) {
  const current = listing?.now;
  const ongoing = current && current.start <= at && current.stop > at ? current : null;

  return {
    line: ongoing ? `${ongoing.title} · ${programmeRange(ongoing)}` : null,
    next:
      listing?.next && listing.next.start > at
        ? t("Next {time} · {title}", {
            time: programmeTime(listing.next.start),
            title: listing.next.title,
          })
        : null,
    progress: ongoing
      ? Math.max(0, Math.min(1, (at - ongoing.start) / (ongoing.stop - ongoing.start)))
      : null,
  };
}

export function ProgrammeProgress({ value }: { value: number | null }) {
  return value === null ? null : (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={t("Programme progress")}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(value * 100) }}
      style={styles.track}
    >
      <View style={[styles.progress, { width: `${value * 100}%` }]} />
    </View>
  );
}

export function ProgrammeLines({
  listing,
  fallback,
  at,
  textStyle,
}: {
  listing: Listing | undefined;
  fallback: string;
  at: number;
  textStyle?: StyleProp<TextStyle>;
}) {
  const shown = programmePresentation(listing, at);

  return (
    <>
      {shown.line || fallback ? (
        <Text style={[styles.line, textStyle]} numberOfLines={2}>
          {shown.line ?? fallback}
        </Text>
      ) : null}
      {shown.next ? (
        <Text style={[styles.line, textStyle]} numberOfLines={1}>
          {shown.next}
        </Text>
      ) : null}
      <ProgrammeProgress value={shown.progress} />
    </>
  );
}

const styles = StyleSheet.create({
  line: { color: colors.text, fontSize: 13, marginTop: 2 },
  track: { height: 2, backgroundColor: colors.line, marginTop: 5 },
  progress: { height: 2, backgroundColor: colors.text },
});
