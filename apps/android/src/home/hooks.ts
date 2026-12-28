import { preview } from "../preview/session.ts";
import { channels, titles } from "../preview/catalogue.ts";
import { type } from "arktype";
import { useRootNavigationState } from "expo-router";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { sources } from "../bootstrap/sources.ts";
import type { ChannelRow } from "../connect/sources.ts";
import { guide } from "../guide/guide.ts";
import { useAwake, useGuideStart, useListingRevision } from "../guide/hooks.ts";
import type { MetadataLookupState } from "../library/model.ts";
import { useLibraryModel } from "../library/runtime.ts";
import { lists } from "../live/runtime.ts";
import { useLocale } from "../platform/locale.ts";
import { useStore } from "../platform/store.ts";
import { homeModel } from "./model.ts";
import { viewing } from "./index.ts";

interface NavigationTree {
  readonly routes: readonly {
    readonly name: string;
    readonly params?: object | undefined;
    readonly state?: NavigationTree | undefined;
  }[];
}

/** Live keeps its country on its index route while another tab is showing. */
function liveCountry(state: NavigationTree | undefined, inLive = false): string | undefined {
  for (const route of state?.routes ?? []) {
    const live = inLive || route.name === "(live)";

    if (
      live &&
      route.params &&
      "country" in route.params &&
      type.keywords.string.root.allows(route.params.country)
    )
      return route.params.country;
    const found = liveCountry(route.state, live);

    if (found !== undefined) return found;
  }

  return undefined;
}

/** React screens follow the same pure Home model, including source removal and metadata updates. */
export function useHome() {
  const browsing = useStore(preview);
  const locale = useLocale();
  const navigation = useRootNavigationState();
  const library = useLibraryModel();
  const catalogue = useStore(library.state);
  const state = useStore(viewing.state);
  const accounts = useStore(sources.state);
  const saved = useStore(lists.state);

  const metadataRevision = library.metadata?.revision() ?? 0;

  const metadataStatus = useSyncExternalStore(
    library.metadata?.subscribe ?? noSubscription,
    library.metadata?.lookupState ?? noLookupState,
  );

  const country = liveCountry(navigation);

  const model = useMemo(
    () =>
      homeModel(
        state,
        accounts,
        library,
        saved.lists.find((list) => list.id === "favourites"),
        country,
      ),
    [state, accounts, library, catalogue, saved, country, locale, metadataRevision],
  );

  return browsing
    ? {
        ...model,
        stage: null,
        onNow: channels,
        favourites: [],
        favouriteCount: 0,
        continuing: [],
        watchlist: [],
        watchlistCount: 0,
        movies: titles.filter((t) => t.kind === "movie"),
        moviesTab: "all",
        metadataStatus: "idle" as const,
        loading: [],
        failures: [],
        restoring: false,
      }
    : { ...model, metadataStatus };
}

const noSubscription = () => () => {};
const noLookupState = (): MetadataLookupState => "idle";

/** Missing guide facts leave the channel's own name; they never invent a programme or rating. */
export function useOnNow(rows: readonly ChannelRow[]) {
  useGuideStart();
  const revision = useListingRevision();
  const awake = useAwake();

  // Home's model hands over fresh rows on every render; the channels they name decide the read.
  const names = rows
    .slice(0, 20)
    .map((row) => row.key)
    .join("\n");

  const wanted = useMemo(() => rows.slice(0, 20), [names]);

  const [read, setRead] = useState<{
    readonly revision: number;
    readonly listings: Awaited<ReturnType<typeof guide.listings>>;
  }>({ revision, listings: new Map() });

  useEffect(() => {
    if (!awake) return;
    const controller = new AbortController();
    void guide
      .listings(
        wanted.map((row) => row.key),
        { signal: controller.signal },
      )
      .then((found) => {
        if (controller.signal.aborted || !guide.awake.get()) return;

        // A channel whose read failed is left out, and keeps what it showed until the guide changes.
        setRead((before) => {
          const listings = new Map(found);

          if (before.revision === revision)
            for (const { key } of wanted) {
              const kept = before.listings.get(key);

              if (kept && !listings.has(key)) listings.set(key, kept);
            }

          return { revision, listings };
        });
      })
      .catch(() => undefined);

    return () => controller.abort();
  }, [wanted, revision, awake]);

  return wanted.map((row) => {
    const programme = read.listings.get(row.key)?.now;

    return { row, programme: programme && programme.stop > Date.now() ? programme : null };
  });
}
