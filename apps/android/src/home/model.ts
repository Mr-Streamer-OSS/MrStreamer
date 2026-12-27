import type { Title, TitleVersion } from "@mrstreamer/contracts/ondemand";
import { sameOwned } from "@mrstreamer/contracts/subscription";
import { continueEntries } from "@mrstreamer/core/viewing/continue";
import { entriesOf, factsOf, sameTitle } from "@mrstreamer/core/ondemand/watchlist";
import type { Sources } from "../connect/sources.ts";
import { discover } from "../live/discovery.ts";
import { identity, resolve, type ChannelList } from "../live/model.ts";
import type { LibraryModel } from "../library/model.ts";
import type { ViewingState, SavedTitle } from "./viewing.ts";

type Unopenable = "loading" | "failed" | "needs-secret" | "not-listed";

function readableSources(sources: Sources, library: LibraryModel): ReadonlySet<string> {
  if (sources.kind !== "ready") return new Set();

  return new Set(
    sources.sources.flatMap((source) =>
      library.reader(source.id) !== undefined ? [source.id] : [],
    ),
  );
}

function eligibleVersion(
  title: Title,
  opens: ReadonlySet<string>,
  preferred?: { subscriptionId: string; id: string },
): TitleVersion | undefined {
  const eligible = title.versions.filter((version) => opens.has(version.subscriptionId));

  return eligible.find((v) => preferred && sameOwned(v, preferred)) ?? eligible[0];
}

export function watchlistRows(
  state: ViewingState,
  sources: Sources,
  library: LibraryModel,
  sort: "saved" | "title" = "saved",
) {
  const ids = new Set(sources.kind === "ready" ? sources.sources.map((s) => s.id) : []);
  const opens = readableSources(sources, library);

  const members = state.watchlist
    .filter((entry) => ids.has(entry.sourceId))
    .map((entry) => ({
      ...entry,
      id: entry.titleId,
      subscriptionId: entry.sourceId,
      sequence: entry.savedAt,
    }));

  return entriesOf(members)
    .map(([first]) =>
      state.watchlist.find(
        (entry) =>
          entry.sourceId === first!.subscriptionId &&
          entry.titleId === first!.id &&
          entry.kind === first!.kind,
      )!,
    )
    .map((saved) => {
      const title = library
        .made(saved.kind)
        .list("all", "title")
        .find((title) => sameTitle(saved, factsOf(title, saved.sourceId)));

      const version = title
        ? eligibleVersion(title, opens, {
            subscriptionId: saved.sourceId,
            id: saved.titleId,
          })
        : undefined;

      const status = library.state.get();
      const label = library.sourceLabel(saved.sourceId);

      const why: Unopenable | null = version
        ? null
        : label && status.needsLogin.includes(label)
          ? "needs-secret"
          : status.loading
            ? "loading"
            : label && status.failures.includes(label)
              ? "failed"
              : "not-listed";

      return { saved, title: title ?? null, version: version ?? null, why };
    })
    .sort((a, b) =>
      sort === "title"
        ? a.saved.name.localeCompare(b.saved.name)
        : b.saved.savedAt - a.saved.savedAt,
    );
}

export type WatchlistRow = ReturnType<typeof watchlistRows>[number];

export const isSaved = (entries: readonly SavedTitle[], title: Title) =>
  entries.some((e) => e.kind === title.kind && sameTitle(e, factsOf(title, e.sourceId)));

/** Shelves use loaded identities only; saved labels never become playback addresses. */
export function homeModel(
  state: ViewingState,
  sources: Sources,
  library: LibraryModel,
  favourites: ChannelList | undefined,
  country?: string,
) {
  const live = discover(sources);

  // A saved channel shows only while its provider still lists it.
  const listed = (entry: Parameters<typeof resolve>[0]) => {
    const found = resolve(entry, sources);

    return found.kind === "listed" ? [found.row] : [];
  };

  const recent =
    state.viewing?.recent.flatMap((owned) =>
      listed({ sourceId: owned.subscriptionId, channelId: owned.id }),
    ) ?? [];

  const favouriteRows = favourites?.entries.flatMap(listed) ?? [];

  const titles = (kind: Title["kind"]) => library.made(kind).list("all", "title");

  const findTitle = (kind: Title["kind"], version: { subscriptionId: string; id: string }) =>
    titles(kind).find((title) => title.versions.some((v) => sameOwned(v, version)));

  const opens = readableSources(sources, library);

  const continuing = state.viewing
    ? continueEntries(
        state.viewing,
        (kind, version) => {
          const title = findTitle(kind, version);
          const eligible = title && eligibleVersion(title, opens, version);

          return eligible && sameOwned(eligible, version) ? title : undefined;
        },
        20,
      )
    : [];

  if (state.viewing)
    for (const entry of continueEntries(state.viewing, findTitle, 20)) {
      if (continuing.some((shown) => shown.key === entry.key)) continue;
      const version = eligibleVersion(entry.title, opens, entry.version);

      if (version) continuing.push({ ...entry, version, progress: null, line: "", done: null });
    }

  const watchlist = watchlistRows(state, sources, library);
  const movies = library.made("movie");

  const eligible = (list: readonly Title[]) => {
    const out: Title[] = [];

    for (const t of list) {
      if (opens.has(t.subscriptionId)) {
        out.push(t);
        continue;
      }

      const version = eligibleVersion(t, opens);

      if (version) {
        out.push({
          ...t,
          subscriptionId: version.subscriptionId,
          id: version.id,
          tags: version.tags,
        });
      }
    }

    return out;
  };

  const recommended = library.metadata ? eligible(movies.list("popular", "popular")) : [];
  // The fallback is the All tab's default addition order, with the same language policy and no ratings.
  const moviesTab = recommended.length ? "popular" : "all";

  const movieShelf = recommended.length
    ? recommended
    : eligible(movies.list("all", "added")).map((t) => ({ ...t, rating: null }));

  const stage =
    recent[0] ?? live.countries.find((group) => group.name === country)?.rows[0] ?? null;

  const status = library.state.get();

  return {
    stage: stage ? { row: stage, intent: { kind: "live" as const, ...identity(stage) } } : null,
    onNow: live.rows,
    favourites: favouriteRows,
    favouriteCount:
      favourites?.entries.filter(
        (e) => sources.kind === "ready" && sources.sources.some((s) => s.id === e.sourceId),
      ).length ?? 0,
    continuing,
    watchlist,
    watchlistCount: watchlist.length,
    moviesTab,
    movies: movieShelf,
    metadataStatus: library.metadata?.lookupState?.() ?? ("idle" as const),
    loading: [
      ...new Set([
        ...live.loading,
        ...(status.loading && sources.kind === "ready"
          ? sources.sources.filter((s) => s.kind === "xtream").map((s) => s.label)
          : []),
      ]),
    ],
    failures: [...new Set([...live.failed, ...status.failures])],
    restoring: live.restoring,
  };
}

export type Continuing = ReturnType<typeof homeModel>["continuing"][number];
