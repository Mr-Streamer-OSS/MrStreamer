import type { CollectionId, CollectionSort, Title } from "@mrstreamer/contracts/ondemand";
import type { TitleFilters } from "@mrstreamer/contracts/title-filters";
import { collectionSort, type Collections } from "@mrstreamer/core/ondemand/collections";
import { filterCounts, filterTitles, type FilterFiles } from "@mrstreamer/core/ondemand/filters";

/** Collection choices live for this route's session, never in saved preferences. */
export interface BrowseChoices {
  readonly sort?: CollectionSort;
  readonly filters: TitleFilters;
}

// Without file facts, core falls back to each listed version's declared tags. Provider language
// labels never become observed audio/subtitles: only the tracks playback found in a file do
// (titles.ts `filterFilesOf`), and core counts them for the one file they were found in.
const declaredFiles: FilterFiles = new Map();

const cached = new WeakMap<
  Collections,
  Map<
    string,
    {
      choices: string;
      files: FilterFiles;
      value: BrowsedCollection;
    }
  >
>();

/**
 * Core owns membership, stable ordering on ties and same-version filter conjunction. `files` are
 * the facts playback found in listed files, by version; without them only declared hints count.
 */
export function browseCollection(
  made: Collections,
  id: CollectionId,
  choices: BrowseChoices,
  files: FilterFiles = declaredFiles,
) {
  const key = JSON.stringify(choices);
  let entries = cached.get(made);

  if (!entries) {
    entries = new Map();
    cached.set(made, entries);
  }

  const previous = entries.get(id);

  if (previous?.choices === key && previous.files === files) return previous.value;
  const value = buildCollection(made, id, choices, files);
  entries.set(id, { choices: key, files, value });

  return value;
}

function buildCollection(
  made: Collections,
  id: CollectionId,
  choices: BrowseChoices,
  files: FilterFiles,
) {
  const titles = made.list(id, choices.sort ?? collectionSort(id));

  // A language filter in 4K must still open a 4K version, as that collection already promises.
  const eligible = (version: Title["versions"][number]) =>
    id !== "4k" || version.tags.some((tag) => tag === "4K" || tag === "UHD");

  return {
    titles: filterTitles(titles, choices.filters, files, eligible),
    total: titles.length,
    sort: choices.sort ?? collectionSort(id),
    ...filterCounts(titles, choices.filters, files, eligible),
  };
}

export type BrowsedCollection = ReturnType<typeof buildCollection>;
