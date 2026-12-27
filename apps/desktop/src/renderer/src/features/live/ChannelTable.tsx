// The guide's channel list: a row per channel with its number, logo and name, and under the name
// what tells its stream apart: the source where another's channel is called the same, the country
// and the qualities of a channel with several streams. Then what's on now with progress and time
// left, and what's next. The chevron opens the rest of the day under the row,
// after today's programmes so far that the provider's catch-up keeps, which play from their start.
// A later programme opens to its description and Remind me, and one with a reminder set shows a
// bell at the end of its line (../reminders/). Rows ask the guide for programmes only as they
// come into view.
//   A search shows the same rows for the channels it found, with what matched underlined: the
// name, the programme on now, or a later one, which then stands where what's next does, in white
// and at every width. The rest of the day opens on that programme.
//   While the favourites, or a list of the viewer's, are being put in another order, the same rows
// stand in the order being made. Each has an Up and a Down button where its star and its arrows
// were, and plays nothing. One row holds the focus, the one the keys move, and keeps it wherever
// it goes: its row stays in the page while the list draws only the rows in view.
//   Beside its star, a row's lists button opens the viewer's lists, each ticked where it holds
// the channel. A list's channels its subscription no longer lists follow the others, dimmed.
//   Then its options (Paper A5): the viewer's own name and number for it, hiding it from lists,
// the fallback channels to try when it doesn't play, the sound and subtitles kept for it, and
// Restore channel. A renamed channel says the provider's name and number under its own. A kids
// profile has no options: the main process refuses them its channel choices.
import { Popover } from "@base-ui/react/popover";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import {
  ArrowDown,
  ArrowUp,
  Bell,
  Check,
  ChevronDown,
  Plus,
  SlidersHorizontal,
  Star,
  X,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import {
  GUIDE_SCHEDULE,
  type Listing,
  type ListingMatch,
  type Programme,
} from "@mrstreamer/contracts/guide";
import type { CustomList } from "@mrstreamer/contracts/custom-lists";
import type { Category, LiveChannel } from "@mrstreamer/contracts/library";
import {
  CHANNEL_NAME_MAX,
  CHANNEL_NUMBER_MAX,
  FALLBACKS_MAX,
  RESTORE_CHANNEL,
  type ChannelChoicesChange,
} from "@mrstreamer/contracts/preferences";
import { ownedId, ownedKey, sameOwned, type OwnedId } from "@mrstreamer/contracts/subscription";
import { archiveHolds } from "@mrstreamer/core/catchup";
import { matchRanges } from "@mrstreamer/core/text";
import { t } from "@mrstreamer/core/i18n";
import { ChannelLogo } from "../../components/ChannelLogo.tsx";
import { Input } from "../../components/ui/input.tsx";
import { menuSurface } from "../../components/ui/menu.ts";
import { Tooltip } from "../../components/ui/tooltip.tsx";
import { Progress } from "../../components/Progress.tsx";
import { useNow } from "../../lib/clock.ts";
import { clockTime, endOfDay, pastTime, progressOf, timeLeft } from "../../lib/format.ts";
import { useOutput } from "../../player/output.ts";
import { qualitiesLine } from "../../lib/quality.ts";
import { appError, describeError } from "../../lib/errors.ts";
import { call } from "../../lib/ipc.ts";
import {
  queries,
  useSearchSubscriptionNames,
  useSourceOf,
  useSubscriptionNames,
} from "../../lib/queries.ts";
import { reminderAt, useReminders } from "../../lib/reminders.ts";
import { useRem } from "../../lib/use-rem.ts";
import { cn } from "../../lib/utils.ts";
import { profileListQuery, profileStatus, subscribeProfiles } from "../profiles/profiles.ts";
import { ReminderButton } from "../reminders/ReminderButton.tsx";
import { useVisibleListings } from "./lists.ts";
import { rowPlays, searchQualities, type SearchChannelRow } from "./search-rows.ts";
import type { RowPart } from "./reorder.ts";
import { holds } from "./custom-lists.ts";
import { ListMenu, UnlistedRows, type UnlistedChannel } from "./CustomListControls.tsx";
import { defined } from "@mrstreamer/core/defined";
import { useKeptScroll, type KeptSpot } from "../../lib/use-kept-scroll.ts";

/** Fixed unexpanded row height: `h-[3.5rem]` row plus `pb-1` (`0.25rem`). */
const ROW_REM = 3.75;
const NONE: readonly string[] = [];

/** The list while its channels are being put in another order. */
export interface TableOrder {
  /** What the list is called for assistive technology: "Favourites, in the order to save". */
  readonly label: string;
  /** The channels in their saved order, which programmes are asked for by: moving a row asks none. */
  readonly saved: readonly LiveChannel[];
  /** The part of the selected row that holds the focus, and how often the viewer chose it. */
  readonly focus: { readonly part: RowPart; readonly asked: number };
  /** Nothing moves: the order is being saved, or can't be. */
  readonly locked: boolean;
  /** A click on a row, which gives it the keys. */
  onSelect(channel: OwnedId): void;
  /** The focus went to a row's part by itself, as with Tab. */
  onFocused(channel: OwnedId, part: RowPart): void;
  /** Moves a channel `by` places, keeping the focus on `part` of its row. */
  onMove(channel: OwnedId, by: number, part: RowPart): void;
}

/** The viewer's lists, for each row's lists menu. */
export interface TableLists {
  readonly lists: readonly CustomList[];
  /** Puts a channel in a list, or takes it out. */
  onSet(list: CustomList, channel: LiveChannel, member: boolean): void;
  /** New list, from a row's menu: the list made holds that row's channel. */
  onNew(channel: LiveChannel): void;
}

/**
 * One list's channels, or what a search found of them. Give each its own, by key: the list
 * before, its scroll position and what the virtualiser measured of it, would move this one when
 * a row opens. It opens on the playing channel, or scrolled as `restore` says it was.
 */
export function ChannelTable({
  channels,
  searchRows = null,
  searchFocus = 0,
  categories,
  expandedCopies = new Set<string>(),
  onToggleCopies,
  onSelectSearch,
  selected,
  covered,
  playingKey,
  expandedKey,
  favourites,
  words,
  matches,
  order = null,
  lists = null,
  unlisted = [],
  onRemoveUnlisted,
  onWatch,
  onWatchArchive,
  onToggleSchedule,
  onToggleFavourite,
  restore,
}: {
  channels: readonly LiveChannel[];
  searchRows?: readonly SearchChannelRow[] | null;
  /** Changes when a result-navigation key explicitly asks the selected row to take focus. */
  searchFocus?: number;
  categories?: ReadonlyMap<string, Category>;
  expandedCopies?: ReadonlySet<string>;
  onToggleCopies?: (key: string) => void;
  onSelectSearch?: (index: number) => void;
  /**
   * The keyboard selection, or null while the pointer is in use. While `order` is set, the row
   * that holds the focus, whichever is in use.
   */
  selected: number | null;
  /** Something covers the list, as Watch or Settings do: no row shows a cut name in full. */
  covered: boolean;
  /** The channel that plays and the one whose schedule is open, each by its `ownedKey`. */
  playingKey: string | null;
  expandedKey: string | null;
  /** The favourite channels, by `ownedKey`. */
  favourites: ReadonlySet<string>;
  /** The words of the search the channels were found by; none without one. */
  words: readonly string[];
  /** What that search found in each channel's programmes, by the channel's `ownedKey`. */
  matches: Readonly<Record<string, ListingMatch>>;
  /** Set while `channels` are the favourites, or a list of the viewer's, in an order being made. */
  order?: TableOrder | null;
  /** The viewer's lists for the rows' lists menus; none while an order is being made. */
  lists?: TableLists | null;
  /** A list's channels its saved subscription no longer lists, after the others. */
  unlisted?: readonly UnlistedChannel[];
  onRemoveUnlisted?: (member: string) => void;
  onWatch: (channel: LiveChannel, index: number) => void;
  /** A programme of the channel's schedule that aired, to play from its catch-up archive. */
  onWatchArchive: (channel: LiveChannel, index: number, programme: Programme) => void;
  onToggleSchedule: (channelKey: string) => void;
  onToggleFavourite: (channel: LiveChannel) => void;
  restore?: KeptSpot;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  useKeptScroll(
    scroller,
    restore && {
      from: restore.from?.top ?? null,
      keep: (top) => restore.keep({ key: null, index: 0, top }),
    },
    channels.length > 0,
  );
  const asked = useRef(searchFocus);
  const focusedRow = useRef<HTMLElement | null>(null);
  const [listMenuOpen, setListMenuOpen] = useState(false);
  // Selection can show because Tab enabled keyboard mode. Only navigation or focus already
  // owned by a result row moves DOM focus; disclosure buttons keep their own Tab position.
  useLayoutEffect(() => {
    const requested = asked.current !== searchFocus;
    asked.current = searchFocus;
    const focused = document.activeElement;

    const ownsFocus =
      (focused?.hasAttribute("data-search-row") && scroller.current?.contains(focused)) ||
      // A regroup replaces the focused row's node. Keep its focus on the selected exact copy.
      (focused === document.body && focusedRow.current !== null && !focusedRow.current.isConnected);

    if (!searchRows || selected === null || (!requested && !ownsFocus)) return;
    scroller.current
      ?.querySelector<HTMLElement>(`[data-index="${selected}"] [data-search-row]`)
      ?.focus({ preventScroll: true });
  }, [selected, searchRows, searchFocus]);
  const rem = useRem();
  const now = useNow();
  const sourceOf = useSourceOf();
  const subscriptionName = useSearchSubscriptionNames();
  const organizes = useChannelChoicesAllowed();

  const callbacks = useRef({
    onToggleCopies,
    onSelectSearch,
    onWatch,
    onWatchArchive,
    onToggleSchedule,
    onToggleFavourite,
  });

  useLayoutEffect(() => {
    callbacks.current = {
      onToggleCopies,
      onSelectSearch,
      onWatch,
      onWatchArchive,
      onToggleSchedule,
      onToggleFavourite,
    };
  });

  const rowActions = useMemo(
    () => ({
      onToggleCopies: (groupKey: string) => callbacks.current.onToggleCopies?.(groupKey),
      onSelectSearch: (index: number) => callbacks.current.onSelectSearch?.(index),
      onWatch: (channel: LiveChannel, index: number) => callbacks.current.onWatch(channel, index),
      onWatchArchive: (channel: LiveChannel, index: number, programme: Programme) =>
        callbacks.current.onWatchArchive(channel, index, programme),
      onToggleSchedule: (channelKey: string) => callbacks.current.onToggleSchedule(channelKey),
      onToggleFavourite: (channel: LiveChannel) => callbacks.current.onToggleFavourite(channel),
    }),
    [],
  );

  // The row with the focus stays in the page when it scrolls out of view, so it keeps the focus.
  const kept = order || searchRows ? selected : null;

  const rangeExtractor = useCallback(
    (range: Range) => {
      const drawn = defaultRangeExtractor(range);

      if (kept === null || kept >= range.count || drawn.includes(kept)) return drawn;

      return [...drawn, kept].sort((a, b) => a - b);
    },
    [kept],
  );

  // Whole pixels, as the virtualizer measures a row: one scrolling in measures as estimated, and
  // the thousands after it aren't placed again.
  const rowPx = Math.round(ROW_REM * rem);

  // The virtualizer places every row again when this changes: once per list or search, not on
  // each render while it scrolls.
  const getItemKey = useCallback(
    (index: number) => {
      const channel = channels[index];

      return searchRows?.[index]?.key ?? (channel ? ownedKey(channel) : index);
    },
    [channels, searchRows],
  );

  const virtualizer = useVirtualizer({
    count: channels.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowPx,
    getItemKey,
    overscan: 8,
    rangeExtractor,
  });

  useEffect(() => {
    virtualizer.measure();
  }, [rem, virtualizer]);

  // Unexpanded rows match `rowPx` exactly; only expanded rows register with `measureElement`, so
  // collapsing or moving an open schedule resets the cached heights once.
  const previousExpanded = useRef(expandedKey);
  useEffect(() => {
    if (previousExpanded.current !== null && previousExpanded.current !== expandedKey)
      virtualizer.measure();
    previousExpanded.current = expandedKey;
  }, [expandedKey, virtualizer]);

  // The list opens on the playing channel, unless it was kept.
  useEffect(() => {
    if (restore?.from) return;

    const index = channels.findIndex((channel, at) =>
      rowPlays(channel, searchRows?.[at], playingKey),
    );

    virtualizer.scrollToIndex(Math.max(index, 0), { align: index > 0 ? "center" : "start" });
    // Only once its channels are in, not when another channel starts.
  }, [channels.length > 0]);

  // Only the keyboard scrolls the list, and a channel moved in it by either.
  useEffect(() => {
    if (selected !== null) virtualizer.scrollToIndex(selected, { align: "auto" });
  }, [selected, virtualizer]);

  const items = virtualizer.getVirtualItems();
  const saved = order?.saved;

  const savedAt = useMemo(
    () => new Map(saved?.map((channel, index) => [ownedKey(channel), index])),
    [saved],
  );

  const listings = useVisibleListings(
    saved ?? channels,
    items.flatMap((item) => {
      if (!saved) return item.index;
      const channel = channels[item.index];

      return (channel && savedAt.get(ownedKey(channel))) ?? [];
    }),
  );

  return (
    <div
      ref={scroller}
      onFocusCapture={(event) => {
        focusedRow.current = event.target.hasAttribute("data-search-row") ? event.target : null;
      }}
      onBlurCapture={(event) => {
        if (event.target.isConnected) focusedRow.current = null;
      }}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-8"
    >
      <div
        className="relative"
        style={{ height: virtualizer.getTotalSize() }}
        {...(order ? { role: "list", "aria-label": order.label } : {})}
      >
        {items.map((item) => {
          const channel = channels[item.index];

          if (!channel) return null;
          const key = ownedKey(channel);
          const searchRow = searchRows?.[item.index] ?? null;

          const expanded =
            key === expandedKey &&
            !(searchRow && !searchRow.copy && searchRow.group.copies.length > 1);

          return (
            <div
              key={item.key}
              ref={expanded ? virtualizer.measureElement : undefined}
              data-index={item.index}
              className="absolute inset-x-0"
              style={{ transform: `translateY(${item.start}px)` }}
            >
              <ChannelRow
                index={item.index}
                channelKey={key}
                channel={channel}
                source={
                  searchRow?.copy ? subscriptionName(channel.subscriptionId) : sourceOf(channel)
                }
                subscription={subscriptionName(channel.subscriptionId)}
                searchRow={searchRow}
                category={channelCategory(channel, categories)}
                copiesOpen={searchRow ? expandedCopies.has(searchRow.group.key) : false}
                onToggleCopies={rowActions.onToggleCopies}
                onSelectSearch={rowActions.onSelectSearch}
                listing={listings.get(key) ?? null}
                now={now}
                playing={rowPlays(channel, searchRow ?? undefined, playingKey)}
                selected={item.index === selected}
                covered={covered || listMenuOpen}
                expanded={expanded}
                favourite={favourites.has(key)}
                organizes={organizes}
                words={words}
                match={matches[key] ?? null}
                order={
                  order && {
                    position: item.index + 1,
                    count: channels.length,
                    focus: item.index === selected ? order.focus : null,
                    locked: order.locked,
                    onSelect: () => order.onSelect(channel),
                    onFocused: (part) => order.onFocused(channel, part),
                    onMove: (by, part) => order.onMove(channel, by, part),
                  }
                }
                lists={lists}
                onListMenuOpenChange={setListMenuOpen}
                onWatch={rowActions.onWatch}
                onWatchArchive={rowActions.onWatchArchive}
                onToggleSchedule={rowActions.onToggleSchedule}
                onToggleFavourite={rowActions.onToggleFavourite}
              />
            </div>
          );
        })}
      </div>
      <UnlistedRows channels={unlisted} onRemove={(member) => onRemoveUnlisted?.(member)} />
    </div>
  );
}

function channelCategory(
  channel: LiveChannel,
  categories: ReadonlyMap<string, Category> | undefined,
): Category | null {
  if (!categories) return null;

  for (const id of channel.categoryIds) {
    const found = categories.get(ownedKey({ subscriptionId: channel.subscriptionId, id }));

    if (found) return found;
  }

  return null;
}

const ChannelRow = memo(function ChannelRow({
  index,
  channelKey,
  channel,
  source,
  subscription,
  searchRow,
  category,
  copiesOpen,
  onToggleCopies,
  onSelectSearch,
  listing,
  now,
  playing,
  selected,
  covered,
  expanded,
  favourite,
  organizes,
  words,
  match,
  order,
  lists,
  onListMenuOpenChange,
  onWatch,
  onWatchArchive,
  onToggleSchedule,
  onToggleFavourite,
}: {
  index: number;
  channelKey: string;
  channel: LiveChannel;
  /** The subscription it is from, by name, where another's channel is called the same. */
  source: string | null;
  subscription: string | null;
  searchRow: SearchChannelRow | null;
  category: Category | null;
  copiesOpen: boolean;
  onToggleCopies: (groupKey: string) => void;
  onSelectSearch: (index: number) => void;
  listing: Listing | null;
  now: number;
  playing: boolean;
  selected: boolean;
  covered: boolean;
  expanded: boolean;
  favourite: boolean;
  organizes: boolean;
  words: readonly string[];
  match: ListingMatch | null;
  /** Set while the list is being put in another order: the row moves, and plays nothing. */
  order: RowOrder | null;
  lists: TableLists | null;
  onListMenuOpenChange: (open: boolean) => void;
  onWatch: (channel: LiveChannel, index: number) => void;
  onWatchArchive: (channel: LiveChannel, index: number, programme: Programme) => void;
  onToggleSchedule: (channelKey: string) => void;
  onToggleFavourite: (channel: LiveChannel) => void;
}) {
  const searching = words.length > 0;
  const grouped = searchRow && !searchRow.copy && searchRow.group.copies.length > 1;

  const subscriptionCount = grouped
    ? new Set(searchRow.group.copies.map((copy) => copy.subscriptionId)).size
    : 0;

  const groupSummary = grouped
    ? `${t("{count} subscriptions", { count: subscriptionCount })} · ${searchQualities(searchRow.group.copies)}`
    : null;

  const copySummary = searchRow?.copy
    ? [source, searchQualities([channel]), category?.group, category?.title]
        .filter(Boolean)
        .join(" · ")
    : null;

  // Under the name: a group's subscriptions and qualities, a copy's source and where it's filed,
  // or else the source where another's channel is called the same, its country and qualities.
  const details =
    groupSummary ??
    copySummary ??
    ([providedLine(channel), source, channel.browse?.country, qualitiesLine(channel)]
      .filter(Boolean)
      .join(" · ") ||
      null);

  const watchRow = () => onWatch(channel, index);

  const current = listing?.now ?? null;
  const next = listing?.next ?? null;
  // A match that began since it was found is the programme on now.
  const later = match?.later && match.later.start > now ? match.later : null;
  const row = useRef<HTMLDivElement>(null);
  // The row the keys move takes the focus when the viewer chooses it, and again after each move,
  // which counts as choosing it: the page puts a moved row's node elsewhere, and that drops the
  // focus it had. So does a page that took no input while the order was saved.
  const part = order?.focus?.part;
  const asked = order?.focus?.asked;
  const locked = order?.locked;
  useLayoutEffect(() => {
    if (!part) return;

    const target =
      part === "row"
        ? row.current
        : row.current?.querySelector<HTMLElement>(`[data-move="${part}"]`);

    if (target && document.activeElement !== target) target.focus({ preventScroll: true });
  }, [part, asked, locked]);

  return (
    <div className="pb-1">
      <div
        ref={row}
        onMouseDown={(event) => event.preventDefault()}
        {...(order
          ? {
              role: "listitem",
              "aria-label": source ? `${channel.title}, ${source}` : channel.title,
              "aria-posinset": order.position,
              "aria-setsize": order.count,
              // Tab stops at the row the keys move, and goes on to its two buttons.
              tabIndex: order.focus ? 0 : -1,
              onClick: order.onSelect,
              onFocus: (event: FocusEvent) => {
                if (event.target === event.currentTarget) order.onFocused("row");
              },
            }
          : {
              role: "button",
              "data-search-row": searchRow ? "" : undefined,
              tabIndex: searchRow && selected ? 0 : -1,
              onClick: watchRow,
              onFocus: searchRow
                ? (event: FocusEvent) => {
                    if (event.target === event.currentTarget && !selected) onSelectSearch(index);
                  }
                : undefined,
              "aria-label": searchRow
                ? [
                    channel.title,
                    grouped ? groupSummary : null,
                    grouped ? t("{count} streams", { count: searchRow.group.streams }) : null,
                    !grouped ? subscription : null,
                    !grouped ? category?.group : null,
                    !grouped ? category?.title : null,
                    !grouped ? channel.number : null,
                    !grouped ? searchQualities([channel]) : null,
                    match?.now ? current?.title : later?.title,
                  ]
                    .filter((part) => part != null && part !== "")
                    .join(", ")
                : undefined,
              ...defined({ "aria-expanded": grouped ? copiesOpen : undefined }),
              onKeyDown: (event) => {
                if (!searchRow || event.target !== event.currentTarget || event.repeat) return;

                // Enter belongs to the page, which also commits a typed channel number.
                if (event.key === " ") {
                  event.preventDefault();
                  event.stopPropagation();
                  watchRow();
                }
              },
            })}
        className={cn(
          "group flex h-[3.5rem] items-center gap-4 rounded-lg px-3 outline-none hover:bg-white/8",
          expanded && "rounded-b-none bg-white/8",
          searchRow && "text-white",
          searchRow?.copy && "ml-8",
          playing && !expanded && "bg-white/5",
          selected && "ring-2 ring-white/70 ring-inset",
        )}
      >
        <span className="w-9 flex-none text-right text-xs text-muted-foreground tabular-nums">
          {grouped ? "" : (channel.number ?? "")}
        </span>
        <ChannelLogo channel={channel} className="h-8 w-12" />
        <ChannelName
          channel={channel}
          words={words}
          playing={playing}
          held={selected && !expanded}
          covered={covered}
          details={details}
          bright={groupSummary !== null || copySummary !== null}
        />
        <span className="flex min-w-0 flex-1 items-center gap-4">
          {current && (
            <>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[0.9375rem]">
                  {match?.now ? <Marked text={current.title} words={words} /> : current.title}
                </span>
                <Progress
                  value={progressOf(current, now)}
                  className="mt-1.5 w-[70%] max-w-[16rem]"
                />
              </span>
              {/* A search keeps the column after this one at every width, which takes its room. */}
              <span
                className={cn(
                  "flex-none text-xs text-muted-foreground",
                  searching && "hidden xl:block",
                )}
              >
                {timeLeft(current, now)}
              </span>
            </>
          )}
        </span>
        <span
          className={cn(
            "flex-none truncate text-sm",
            searching ? "w-[11rem] xl:w-[15rem]" : "hidden w-[15rem] xl:block",
            later ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {later ? (
            <>
              {clockTime(later.start, now)} <Marked text={later.title} words={words} />
            </>
          ) : next ? (
            `${clockTime(next.start, now)} ${next.title}`
          ) : (
            ""
          )}
        </span>
        <span
          className={cn(
            "flex flex-none items-center justify-end gap-1",
            organizes && !order ? "w-[9rem]" : "w-[6.75rem]",
          )}
        >
          {order ? (
            <>
              <MoveButton by={-1} channel={channel} order={order} />
              <MoveButton by={1} channel={channel} order={order} />
            </>
          ) : (
            <>
              {!grouped && (
                <IconButton
                  label={favourite ? t("Remove from favourites") : t("Add to favourites")}
                  onClick={() => onToggleFavourite(channel)}
                  className={cn(!favourite && !selected && "opacity-0 group-hover:opacity-100")}
                >
                  <Star className={cn("size-4", favourite && "fill-current")} />
                </IconButton>
              )}
              {!grouped && lists && (
                <ListMenu
                  channel={channel}
                  lists={lists.lists}
                  shown={selected || lists.lists.some((list) => holds(list, channel))}
                  onSet={(list, member) => lists.onSet(list, channel, member)}
                  onNew={() => lists.onNew(channel)}
                  onOpenChange={onListMenuOpenChange}
                />
              )}
              {!grouped && organizes && (
                <ChannelOptions
                  channel={channel}
                  shown={selected || channel.choices !== undefined}
                  onOpenChange={onListMenuOpenChange}
                />
              )}
              {grouped ? (
                <IconButton
                  label={copiesOpen ? t("Hide copies") : t("Show copies")}
                  onClick={() => onToggleCopies(searchRow.group.key)}
                >
                  <ChevronDown className={cn("size-4", !copiesOpen && "-rotate-90")} />
                </IconButton>
              ) : (
                listing && (
                  <IconButton
                    label={expanded ? t("Hide later programmes") : t("Later programmes")}
                    onClick={() => onToggleSchedule(channelKey)}
                    className={cn(!expanded && !selected && "opacity-0 group-hover:opacity-100")}
                  >
                    <ChevronDown className={cn("size-4", expanded && "rotate-180")} />
                  </IconButton>
                )
              )}
            </>
          )}
        </span>
      </div>
      {expanded && (
        <Schedule
          channel={channel}
          now={now}
          words={words}
          match={match}
          onWatch={watchRow}
          onWatchArchive={(programme) => onWatchArchive(channel, index, programme)}
        />
      )}
    </div>
  );
});

/**
 * A row's name, with the playing dot, over the line that tells its stream apart. Each line ends in
 * "…" where it doesn't fit; then both show in full below it on hover, and while `held`, as the
 * keys select the row with its day shut, unless something covers the list. `bright` sets a
 * search's summary in white.
 */
function ChannelName({
  channel,
  words,
  playing,
  held,
  covered,
  details,
  bright,
}: {
  channel: LiveChannel;
  words: readonly string[];
  playing: boolean;
  held: boolean;
  covered: boolean;
  details: string | null;
  bright: boolean;
}) {
  const name = useRef<HTMLSpanElement>(null);
  const line = useRef<HTMLSpanElement>(null);
  const [hovered, setHovered] = useState(false);
  const [holding, setHolding] = useState(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearHoverTimer = () => {
    if (hoverTimer.current !== null) {
      clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
  };

  const clipped = () =>
    [name.current, line.current].some(
      (text) => text !== null && text.scrollWidth > text.clientWidth,
    );

  const showTooltip = !covered && (hovered || holding);

  // Reattach when the tooltip wrapper mounts or unmounts so the live spans stay observed.
  useLayoutEffect(() => {
    if (!held) {
      setHolding(false);

      return;
    }

    const measure = () => setHolding(clipped());
    measure();
    const observer = new ResizeObserver(measure);

    if (name.current) observer.observe(name.current);

    if (line.current) observer.observe(line.current);

    return () => observer.disconnect();
  }, [held, channel.title, details, playing, showTooltip]);
  // Covered, the pointer can leave unheard: the label waits for the next hover.
  useLayoutEffect(() => {
    if (covered) {
      clearHoverTimer();
      setHovered(false);
    }
  }, [covered]);
  useEffect(() => clearHoverTimer, []);

  const content = (
    <span
      onPointerEnter={() => {
        if (covered || hovered || hoverTimer.current !== null || !clipped()) return;
        hoverTimer.current = setTimeout(() => {
          hoverTimer.current = null;

          if (clipped()) setHovered(true);
        }, 400);
      }}
      onPointerLeave={() => {
        clearHoverTimer();

        if (hovered) setHovered(false);
      }}
      className="flex w-[13rem] min-w-0 flex-none flex-col justify-center gap-0.5"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span
          ref={name}
          data-name={channel.name}
          className={cn(
            "truncate text-[0.9375rem] leading-tight",
            playing && "font-semibold text-white",
          )}
        >
          <Marked text={channel.title} words={words} />
        </span>
        {playing && <span className="size-1.5 flex-none rounded-full bg-white" />}
      </span>
      {details && (
        <span
          ref={line}
          className={cn("truncate text-xs", bright ? "text-white" : "text-muted-foreground")}
        >
          {details}
        </span>
      )}
    </span>
  );

  if (!showTooltip) return content;

  return (
    <Tooltip
      side="bottom"
      disableHoverablePopup
      open
      onOpenChange={(open, change) => {
        // Escape stays the page's, which ends a search or an order with the label up.
        const escape = change.reason === "escape-key";

        if (escape) {
          setHolding(false);
          change.cancel();
          change.allowPropagation();
        }

        if (!open || escape) {
          clearHoverTimer();
          setHovered(false);
        }
      }}
      label={
        <span className="block max-w-[min(24rem,calc(100vw-2rem))] break-words whitespace-normal">
          <span className="block">{channel.title}</span>
          {details && <span className="block text-muted-foreground">{details}</span>}
        </span>
      }
    >
      {content}
    </Tooltip>
  );
}

/** A row of the list while its channels are being put in another order. */
interface RowOrder {
  /** Where the row stands, from 1, among `count`. */
  readonly position: number;
  readonly count: number;
  /** The part of this row that holds the focus; null on every other row. */
  readonly focus: TableOrder["focus"] | null;
  readonly locked: boolean;
  onSelect(): void;
  onFocused(part: RowPart): void;
  onMove(by: number, part: RowPart): void;
}

/**
 * Moves a row one place up or down, or to the top or bottom with Shift. At the end it can't pass
 * it stays in reach of Tab and the focus, dimmed, and does nothing.
 */
function MoveButton({ by, channel, order }: { by: -1 | 1; channel: LiveChannel; order: RowOrder }) {
  const part = by < 0 ? "up" : "down";
  const ended = by < 0 ? order.position === 1 : order.position === order.count;
  const off = ended || order.locked;
  const Icon = by < 0 ? ArrowUp : ArrowDown;

  return (
    <button
      data-move={part}
      aria-label={
        by < 0
          ? t("Move {name} up", { name: channel.title })
          : t("Move {name} down", { name: channel.title })
      }
      title={
        by < 0
          ? t("Move up, or to the top with Shift")
          : t("Move down, or to the bottom with Shift")
      }
      aria-disabled={off}
      tabIndex={order.focus ? 0 : -1}
      onMouseDown={(event) => event.preventDefault()}
      onFocus={() => order.onFocused(part)}
      onClick={(event) => {
        event.stopPropagation();

        if (off) return;
        // Pressed with a key, the button has the focus and keeps it; a click leaves it on the row.
        const held = document.activeElement === event.currentTarget ? part : "row";
        order.onMove(event.shiftKey ? by * Infinity : by, held);
      }}
      className={cn(
        "grid size-8 place-items-center rounded-full text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
        off ? "opacity-35" : "hover:bg-white/10 hover:text-white",
      )}
    >
      <Icon className="size-4" />
    </button>
  );
}

/** `text` with what a search's `words` matched in it underlined. */
export function Marked({ text, words }: { text: string; words: readonly string[] }) {
  const parts: ReactNode[] = [];
  let at = 0;

  for (const [start, end] of matchRanges(text, words)) {
    parts.push(
      text.slice(at, start),
      <mark
        key={start}
        className="bg-transparent text-white underline decoration-white/60 underline-offset-[0.2em]"
      >
        {text.slice(start, end)}
      </mark>,
    );
    at = end;
  }

  return [...parts, text.slice(at)];
}

/**
 * The rest of the day. The programme on now plays; a later one shows its description. It opens
 * on the later programme a search found, with its description, and marks what the search found.
 *
 * Before them, the programmes of today that aired and the provider's catch-up keeps, at least the
 * last few early in the day, each playing from its start. Only those the guide still lists, and
 * none while a receiver has playback: catch-up plays on this computer.
 */
function Schedule({
  channel,
  now,
  words,
  match,
  onWatch,
  onWatchArchive,
}: {
  channel: LiveChannel;
  now: number;
  words: readonly string[];
  match: ListingMatch | null;
  onWatch: () => void;
  onWatchArchive: (programme: Programme) => void;
}) {
  // Today, with what aired for catch-up, and at least a few either side of now when the day has
  // fewer: the main process reads no more than that.
  const today = new Date(now).setHours(0, 0, 0, 0);
  const midnight = endOfDay(now);
  const schedule = useQuery(queries.schedule(channel, today, midnight));
  const remote = useOutput((state) => state.status.output.kind !== "local");
  const reminders = useReminders().data;
  const found = match?.later?.start ?? null;
  const [open, setOpen] = useState(found);

  const programmes = useMemo(() => {
    const all = schedule.data ?? [];

    const aired = remote
      ? []
      : all.filter(
          (programme) =>
            programme.stop <= now && archiveHolds(channel.catchupDays, programme.start, now),
        );

    return [
      ...aired.filter(
        (programme, index) =>
          programme.start >= today || index >= aired.length - GUIDE_SCHEDULE.atLeast,
      ),
      ...all
        .filter((programme) => programme.stop > now)
        .filter((programme, index) => programme.start < midnight || index < GUIDE_SCHEDULE.atLeast),
    ];
  }, [schedule.data, now, today, midnight, remote, channel.catchupDays]);

  return (
    <div className="rounded-b-lg bg-white/5 py-2 pr-4 pl-[17.5rem]">
      {schedule.isError && (
        <p role="alert" className="flex items-baseline gap-3 px-2 py-1.5 text-sm text-destructive">
          <span>
            {t("Later programmes couldn't be read.")} {describeError(appError(schedule.error))}
          </span>
          <button
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              void schedule.refetch();
            }}
            className="flex-none text-foreground underline underline-offset-4 outline-none focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t("Try again")}
          </button>
        </p>
      )}
      {programmes.map((programme) => (
        <ScheduleLine
          key={programme.start}
          channel={channel}
          programme={programme}
          now={now}
          reminded={reminderAt(reminders, channel, programme.start) !== undefined}
          open={open === programme.start}
          found={programme.start === found}
          words={
            programme.stop > now &&
            (programme.start <= now ? match?.now : programme.start === found)
              ? words
              : NONE
          }
          onClick={() =>
            programme.stop <= now
              ? onWatchArchive(programme)
              : programme.start <= now
                ? onWatch()
                : setOpen((current) => (current === programme.start ? null : programme.start))
          }
        />
      ))}
    </div>
  );
}

function ScheduleLine({
  channel,
  programme,
  now,
  reminded,
  open,
  found,
  words,
  onClick,
}: {
  channel: LiveChannel;
  programme: Programme;
  now: number;
  /** A reminder is set for it. */
  reminded: boolean;
  open: boolean;
  /** The later programme a search found, which the day opens on. */
  found: boolean;
  /** The search's words when this programme matched them; none otherwise. */
  words: readonly string[];
  onClick: () => void;
}) {
  const aired = programme.stop <= now;
  const onNow = !aired && programme.start <= now;
  const line = useRef<HTMLButtonElement>(null);
  // The day opens on what's on now, below what aired before it, unless a search found later.
  useEffect(() => {
    if (found || onNow) line.current?.scrollIntoView({ block: "nearest" });
    // Only when it opens, not as the programme on now changes.
  }, [found]);
  const later = !aired && !onNow;

  return (
    <div className={cn("rounded-lg", (found || (open && later)) && "bg-white/6")}>
      <button
        ref={line}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClick}
        aria-expanded={later ? open : undefined}
        className="flex w-full gap-4 rounded-lg px-2 py-1.5 text-left hover:bg-white/8"
      >
        <span className="w-[6.5rem] flex-none text-sm text-muted-foreground tabular-nums">
          {aired
            ? pastTime(programme.start, now)
            : onNow
              ? timeLeft(programme, now)
              : clockTime(programme.start, now)}
        </span>
        <span className="min-w-0 flex-1">
          <span className={cn("block text-sm", onNow && "font-medium text-white")}>
            <Marked text={programme.title} words={words} />
          </span>
          {onNow && <Progress value={progressOf(programme, now)} className="mt-1 w-40" />}
          {(open || onNow) && programme.description && (
            <span className="mt-1 block text-[0.8125rem] leading-relaxed text-muted-foreground select-text">
              {programme.description}
            </span>
          )}
        </span>
        {reminded && (
          <Bell
            role="img"
            aria-label={t("Reminder set")}
            className="mt-0.5 size-3.5 flex-none text-muted-foreground"
          />
        )}
      </button>
      {open && later && (
        <ReminderButton
          key={`${ownedKey(channel)}:${programme.start}`}
          channel={channel}
          start={programme.start}
          className="pb-2 pl-[8rem]"
        />
      )}
    </div>
  );
}

function IconButton({
  label,
  onClick,
  className,
  children,
}: {
  label: string;
  onClick: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      aria-label={label}
      title={label}
      onMouseDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") event.stopPropagation();
      }}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className={cn(
        "grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-white/10 hover:text-white",
        className,
      )}
    >
      {children}
    </button>
  );
}

/** "NPO 1 HD · 101": the provider's name and number of a channel the viewer renamed or renumbered. */
function providedLine(channel: LiveChannel): string | null {
  const { provided } = channel;

  return provided
    ? [provided.title, provided.number].filter((part) => part != null).join(" · ")
    : null;
}

/**
 * Whether the active profile keeps channel choices: not a kids profile, and not while which
 * profile is active isn't known yet. The main process refuses a kids profile both methods, so
 * their controls aren't offered there.
 */
export function useChannelChoicesAllowed(): boolean {
  const owner = useSyncExternalStore(subscribeProfiles, profileStatus).owner;

  return keepsChoices(useQuery(profileListQuery()).data, owner?.id);
}

/** `useChannelChoicesAllowed` for a read of the profiles: false while there is none. */
export function keepsChoices(
  profiles: readonly { readonly id: string; readonly kids?: boolean }[] | undefined,
  owner: string | undefined,
): boolean {
  const active = profiles?.find((profile) => profile.id === owner);

  return active !== undefined && !active.kids;
}

/** Every channel the viewer chose something for, the hidden ones too, to see and undo. */
export const chosenChannelsQuery = () =>
  queryOptions({
    queryKey: ["library", "chosen"],
    queryFn: () => call("library.chosenChannels"),
    staleTime: Infinity,
  });

/**
 * Changes what the viewer chose for one channel (`library.chooseForChannel`), keeps the channel
 * it answers with as that channel's read, and reads the rest of the library again: names,
 * numbers and hidden channels show in every list, search and count. A refusal or a failed write
 * saves nothing and rejects; its caller keeps what it sent, to show and retry.
 */
export async function chooseForChannel(
  client: QueryClient,
  channel: OwnedId,
  change: ChannelChoicesChange,
): Promise<LiveChannel | null> {
  const shown = await call("library.chooseForChannel", { channel: ownedId(channel), change });

  if (shown) client.setQueryData(queries.channel(channel).queryKey, shown);
  void client.invalidateQueries({ queryKey: ["library"] });

  return shown;
}

/** `chooseForChannel` as a mutation, whose state a form shows. */
export function useChooseForChannel() {
  const client = useQueryClient();

  return useMutation({
    mutationFn: ({ channel, change }: { channel: OwnedId; change: ChannelChoicesChange }) =>
      chooseForChannel(client, channel, change),
  });
}

/** What a channel change that saved nothing says, and whether sending it again can help. */
export function choiceFailure(cause: unknown): { readonly text: string; readonly retry: boolean } {
  const error = appError(cause);

  switch (error.kind) {
    case "channel-not-found":
      return { text: t("That channel isn't in your lists now."), retry: false };
    case "invalid-input":
      return { text: error.detail, retry: false };
    default:
      return { text: t("Couldn't save. Nothing changed."), retry: true };
  }
}

const keep = (event: SyntheticEvent) => event.stopPropagation();

/**
 * A row's options button and its popover. Its keys stay its own, so typing a name or a number
 * never jumps to a channel.
 */
function ChannelOptions({
  channel,
  shown,
  onOpenChange,
}: {
  channel: LiveChannel;
  /** Whether the button shows while the pointer isn't on its row. */
  shown: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [engaged, setEngaged] = useState(false);
  const [open, setOpen] = useState(false);
  const opened = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(
    () => () => {
      if (opened.current) onOpenChange(false);
    },
    [onOpenChange],
  );
  useLayoutEffect(() => {
    if (!engaged || !restoreFocus.current) return;
    restoreFocus.current = false;
    triggerRef.current?.focus({ preventScroll: true });
  }, [engaged]);

  const label = t("Options for {name}", { name: channel.title });

  const triggerClass = cn(
    "grid size-8 place-items-center rounded-full text-muted-foreground outline-none hover:bg-white/10 hover:text-white focus-visible:ring-2 focus-visible:ring-ring data-popup-open:bg-white/10 data-popup-open:text-white data-popup-open:opacity-100",
    !shown && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
  );

  if (!engaged) {
    return (
      <span onClick={keep} onKeyDown={keep}>
        <button
          type="button"
          aria-label={label}
          title={t("Channel options")}
          aria-haspopup="dialog"
          aria-expanded={false}
          onMouseDown={(event) => event.preventDefault()}
          onPointerEnter={(event) => {
            if (document.activeElement !== event.currentTarget) setEngaged(true);
          }}
          onFocus={() => {
            restoreFocus.current = true;
            setEngaged(true);
          }}
          onClick={() => {
            opened.current = true;
            setEngaged(true);
            setOpen(true);
            onOpenChange(true);
          }}
          className={triggerClass}
        >
          <SlidersHorizontal className="size-4" />
        </button>
      </span>
    );
  }

  return (
    <span onClick={keep} onKeyDown={keep}>
      <Popover.Root
        open={open}
        onOpenChange={(next) => {
          opened.current = next;
          setOpen(next);
          onOpenChange(next);
        }}
      >
        <Popover.Trigger
          ref={triggerRef}
          aria-label={label}
          title={t("Channel options")}
          onMouseDown={(event) => event.preventDefault()}
          className={triggerClass}
        >
          <SlidersHorizontal className="size-4" />
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner side="bottom" align="end" sideOffset={6} className="z-[60]">
            <Popover.Popup
              aria-label={label}
              className={cn(
                menuSurface,
                "flex max-h-[min(70vh,var(--available-height))] w-[20rem] flex-col gap-3 overflow-y-auto p-3 text-[0.875rem] text-white",
              )}
              onKeyDown={keep}
              onClick={keep}
              onMouseDown={keep}
            >
              {/* A fresh draft each time it opens. */}
              {open && <ChoicesForm channel={channel} onDone={() => setOpen(false)} />}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </span>
  );
}

/**
 * What the viewer chose for a channel, to change. Name and number are a draft until Save or
 * Enter; hiding, a fallback, Forget and Restore channel save at once. A change that saved nothing
 * keeps the draft, says why, and offers Retry where sending it again can help.
 */
function ChoicesForm({ channel, onDone }: { channel: LiveChannel; onDone: () => void }) {
  const choose = useChooseForChannel();
  // The channel as the last change left it, until the lists read it again.
  const now = choose.data ?? channel;
  const choices = now.choices;
  const subscriptionName = useSubscriptionNames();
  const [name, setName] = useState(choices?.name ?? "");
  const [number, setNumber] = useState(choices?.number?.toString() ?? "");
  const [adding, setAdding] = useState(false);
  const [sent, setSent] = useState<ChannelChoicesChange | null>(null);
  const fallbacks = choices?.fallbacks ?? [];
  const named = useQuery(queries.channelsOf(fallbacks)).data;
  const provided = now.provided ?? { title: now.title, number: now.number };
  const failure = choose.isError ? choiceFailure(choose.error) : null;

  const typedNumber = number.trim() === "" ? null : Number(number.trim());

  const numberValid =
    typedNumber === null ||
    (Number.isInteger(typedNumber) && typedNumber >= 1 && typedNumber <= CHANNEL_NUMBER_MAX);

  const edited = name.trim() !== (choices?.name ?? "") || typedNumber !== (choices?.number ?? null);

  const send = (change: ChannelChoicesChange, then?: () => void) => {
    setSent(change);
    choose.mutate({ channel, change }, { onSuccess: () => then?.() });
  };

  const save = () => {
    if (!edited || !numberValid || choose.isPending) return;
    send({ name: name.trim() || null, number: typedNumber });
  };

  const fieldKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      save();
    }
  };

  return (
    <>
      <div className="px-1">
        <p className="font-semibold">{now.title}</p>
        <p className="text-[0.8125rem] text-muted-foreground">
          {t("From {subscription}: {channel}", {
            subscription: subscriptionName(now.subscriptionId) ?? "",
            channel: [provided.title, provided.number].filter((part) => part != null).join(" · "),
          })}
        </p>
      </div>
      <div className="flex gap-2">
        <label className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="pl-1 text-xs text-muted-foreground">{t("Name")}</span>
          <Input
            compact
            autoFocus
            maxLength={CHANNEL_NAME_MAX}
            placeholder={provided.title}
            value={name}
            readOnly={choose.isPending}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={fieldKeys}
          />
        </label>
        <label className="flex w-20 flex-none flex-col gap-1">
          <span className="pl-1 text-xs text-muted-foreground">{t("Number")}</span>
          <Input
            compact
            inputMode="numeric"
            placeholder={provided.number?.toString() ?? ""}
            value={number}
            readOnly={choose.isPending}
            aria-invalid={numberValid ? undefined : true}
            onChange={(event) => setNumber(event.target.value.replace(/\D/g, "").slice(0, 5))}
            onKeyDown={fieldKeys}
          />
        </label>
      </div>
      {failure && (
        <p role="alert" className="flex items-baseline gap-3 px-1 text-[0.8125rem]">
          <span className="min-w-0 flex-1 text-destructive">{failure.text}</span>
          {failure.retry && sent && (
            <button
              onClick={() => send(sent)}
              className="flex-none text-white underline underline-offset-4"
            >
              {t("Retry")}
            </button>
          )}
        </p>
      )}
      <button
        role="checkbox"
        aria-checked={choices?.hidden === true}
        disabled={choose.isPending}
        onClick={() => send({ hidden: choices?.hidden !== true })}
        className="flex h-9 items-center gap-2.5 rounded-lg px-2 text-left outline-none hover:bg-white/8 focus-visible:bg-white/10"
      >
        <span
          className={cn(
            "grid size-4 flex-none place-items-center rounded-[0.25rem]",
            choices?.hidden
              ? "bg-white text-black"
              : "shadow-[inset_0_0_0_1.5px_rgb(255_255_255/45%)]",
          )}
        >
          {choices?.hidden && <Check className="size-3" strokeWidth={3} aria-hidden />}
        </span>
        {t("Hide from lists")}
      </button>
      <div role="separator" className="mx-1 border-t border-white/12" />
      <div role="group" aria-label={t("If it doesn't play, try")} className="flex flex-col gap-0.5">
        <p className="px-2 pb-1 text-[0.8125rem] text-muted-foreground">
          {t("If it doesn't play, try")}
        </p>
        {fallbacks.map((fallback, index) => {
          const found = named?.find((each) => sameOwned(each, fallback));
          const title = found?.title ?? fallback.id;
          const from = subscriptionName(fallback.subscriptionId);

          return (
            <div key={ownedKey(fallback)} className="flex h-9 items-center gap-2 pr-1 pl-2">
              <span className="w-4 flex-none text-xs text-muted-foreground tabular-nums">
                {index + 1}
              </span>
              <span className="min-w-0 flex-1 truncate">
                {title}
                {from && <span className="text-muted-foreground"> · {from}</span>}
              </span>
              <button
                aria-label={t("Remove {name}", { name: title })}
                disabled={choose.isPending}
                onClick={() =>
                  send({ fallbacks: fallbacks.filter((each) => !sameOwned(each, fallback)) })
                }
                className="grid size-7 flex-none place-items-center rounded-full text-muted-foreground outline-none hover:bg-white/10 hover:text-white focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-3.5" />
              </button>
            </div>
          );
        })}
        {adding ? (
          <FallbackSearch
            channel={now}
            taken={fallbacks}
            onPick={(picked) =>
              send({ fallbacks: [...fallbacks, ownedId(picked)] }, () => setAdding(false))
            }
            onCancel={() => setAdding(false)}
          />
        ) : (
          fallbacks.length < FALLBACKS_MAX && (
            <button
              disabled={choose.isPending}
              onClick={() => setAdding(true)}
              className="flex h-9 items-center gap-2 rounded-lg px-2 text-left text-muted-foreground outline-none hover:bg-white/8 hover:text-white focus-visible:bg-white/10"
            >
              <Plus className="size-3.5 flex-none" />
              {t("Add fallback channel")}
            </button>
          )
        )}
      </div>
      {(choices?.audio || choices?.subtitles) && (
        <>
          <div role="separator" className="mx-1 border-t border-white/12" />
          <div className="flex items-center gap-2 pl-2">
            <p className="min-w-0 flex-1 text-[0.8125rem] text-muted-foreground">
              {t("Remembered here: {tracks}", {
                tracks: [choices.audio && t("Sound"), choices.subtitles && t("Subtitles")]
                  .filter(Boolean)
                  .join(", "),
              })}
            </p>
            <button
              disabled={choose.isPending}
              onClick={() => send({ audio: null, subtitles: null })}
              className="h-7 flex-none rounded-full px-2.5 text-[0.8125rem] font-medium outline-none hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t("Forget")}
            </button>
          </div>
        </>
      )}
      <div className="flex items-center justify-end gap-2">
        {(choices || now.provided) && (
          <button
            disabled={choose.isPending}
            onClick={() => send(RESTORE_CHANNEL, onDone)}
            className="h-8 rounded-full bg-white/8 px-3.5 text-[0.8125rem] font-medium outline-none hover:bg-white/12 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
          >
            {t("Restore channel")}
          </button>
        )}
        <button
          disabled={!edited || !numberValid || choose.isPending}
          onClick={save}
          className="h-8 rounded-full bg-white px-3.5 text-[0.8125rem] font-semibold text-black outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        >
          {t("Save")}
        </button>
      </div>
    </>
  );
}

/**
 * Add fallback channel as a search of the viewer's channels. Only a channel the viewer picks is
 * added, never one found by its name alone; the channel itself is listed and can't be picked.
 * Escape puts the button back.
 */
function FallbackSearch({
  channel,
  taken,
  onPick,
  onCancel,
}: {
  channel: LiveChannel;
  taken: readonly OwnedId[];
  onPick: (channel: LiveChannel) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const found = useQuery(queries.search(text));
  const subscriptionName = useSubscriptionNames();
  const box = useRef<HTMLDivElement>(null);

  const results = (found.data ?? [])
    .filter((each) => !taken.some((fallback) => sameOwned(fallback, each)))
    .filter((each, index, all) => all.findIndex((other) => sameOwned(other, each)) === index)
    .slice(0, 8);

  const options = () => [
    ...(box.current?.querySelectorAll<HTMLElement>("[data-option]:not(:disabled)") ?? []),
  ];

  return (
    <div
      ref={box}
      className="flex flex-col gap-0.5"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;

        if (event.key === "Escape") {
          event.preventDefault();
          onCancel();

          return;
        }

        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        const all = options();
        const at = all.findIndex((each) => each === document.activeElement);
        const next = event.key === "ArrowDown" ? all[at + 1] : at > 0 ? all[at - 1] : null;
        event.preventDefault();

        if (next) next.focus();
        else if (event.key === "ArrowUp") box.current?.querySelector("input")?.focus();
      }}
    >
      <Input
        compact
        autoFocus
        aria-label={t("Find a fallback channel")}
        placeholder={t("Find a channel")}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      {found.isError && (
        <p role="alert" className="px-2 pt-1 text-[0.8125rem]">
          {t("Couldn't search channels.")}
        </p>
      )}
      {text.trim() !== "" && found.isSuccess && results.length === 0 && (
        <p role="status" className="px-2 pt-1 text-[0.8125rem] text-muted-foreground">
          {t("No channels match.")}
        </p>
      )}
      {results.map((result) => {
        const itself = sameOwned(result, channel);
        const from = subscriptionName(result.subscriptionId);

        return (
          <button
            key={ownedKey(result)}
            data-option
            disabled={itself}
            onClick={() => onPick(result)}
            className="flex h-9 items-center gap-2 rounded-lg px-2 text-left outline-none hover:bg-white/8 focus-visible:bg-white/10 disabled:opacity-40"
          >
            <span className="min-w-0 flex-1 truncate">
              {result.title}
              <span className="text-muted-foreground">
                {[from, result.number].flatMap((part) => (part == null ? [] : ` · ${part}`))}
              </span>
            </span>
            {itself && (
              <span className="flex-none text-[0.8125rem] text-muted-foreground">
                {t("This channel")}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
