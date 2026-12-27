import type { CollectionId } from "@mrstreamer/contracts/ondemand";
import type { Collections } from "@mrstreamer/core/ondemand/collections";
import type { FilterFiles } from "@mrstreamer/core/ondemand/filters";
import {
  browseCollection as buildCollection,
  type BrowseChoices,
  type BrowsedCollection,
} from "@mrstreamer/mobile/library/browse";

export type { BrowseChoices, BrowsedCollection };

const cached = new WeakMap<
  Collections,
  Map<
    string,
    {
      choices: string;
      files: FilterFiles | undefined;
      value: BrowsedCollection;
    }
  >
>();

/** The shared browse result, kept per collection until its choices or file facts change. */
export function browseCollection(
  made: Collections,
  id: CollectionId,
  choices: BrowseChoices,
  files?: FilterFiles,
): BrowsedCollection {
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
