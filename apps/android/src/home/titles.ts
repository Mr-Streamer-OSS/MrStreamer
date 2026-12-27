import type { Title } from "@mrstreamer/contracts/ondemand";
import type { OwnedId } from "@mrstreamer/contracts/subscription";
import type { Collections } from "@mrstreamer/core/ondemand/collections";
import { factsOf, sameTitle } from "@mrstreamer/core/ondemand/watchlist";
import type { SavedTitle } from "./viewing.ts";

interface TitleIndex {
  /** By the subscription that lists a version, then by its provider's id. */
  readonly versions: ReadonlyMap<string, ReadonlyMap<string, Title>>;
  readonly tmdbIds: ReadonlyMap<string, Title>;
}

// By the collections themselves, which the library makes anew for other lists, another language
// or newer metadata: an index goes with the titles it was made from.
const indexes = new WeakMap<Collections, TitleIndex>();

function indexOf(made: Collections): TitleIndex {
  const kept = indexes.get(made);

  if (kept) return kept;
  const versions = new Map<string, Map<string, Title>>();
  const tmdbIds = new Map<string, Title>();

  // The All tab's own order, so this list is sorted once for both.
  for (const title of made.list("all", "added")) {
    if (title.tmdbId) tmdbIds.set(title.tmdbId, title);

    for (const { subscriptionId, id } of title.versions) {
      let listed = versions.get(subscriptionId);

      if (!listed) versions.set(subscriptionId, (listed = new Map()));
      listed.set(id, title);
    }
  }

  const index = { versions, tmdbIds };
  indexes.set(made, index);

  return index;
}

/** The title that has `version`, as the collections show it. */
export const titleWith = (made: Collections, { subscriptionId, id }: OwnedId) =>
  indexOf(made).versions.get(subscriptionId)?.get(id);

/** The title a saved one is now, by the watchlist's own rule (`sameTitle`). */
export function titleSavedAs(made: Collections, saved: SavedTitle): Title | undefined {
  const { versions, tmdbIds } = indexOf(made);

  if (saved.tmdbId) {
    const title = tmdbIds.get(saved.tmdbId);

    return title && sameTitle(saved, factsOf(title, saved.sourceId)) ? title : undefined;
  }

  const listed = versions.get(saved.sourceId);
  const found = new Set(saved.versionIds.flatMap((id) => listed?.get(id) ?? []));

  // Versions saved as one title can be titles of their own now: the first by name stands for it.
  return found.size > 1
    ? made.list("all", "title").find((title) => found.has(title))
    : [...found][0];
}
