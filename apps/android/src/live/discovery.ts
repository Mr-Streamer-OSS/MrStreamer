import { preview } from "../preview/session.ts";
import { channels } from "../preview/catalogue.ts";
import {
  leadingFlag,
  regionForCode,
  regionForName,
  isBroadRegion,
} from "@mrstreamer/core/catalogue/regions";
import { normalize } from "@mrstreamer/core/text";
import type { ChannelRow, Sources } from "../connect/sources.ts";

export interface Group {
  readonly name: string;
  readonly rows: readonly ChannelRow[];
}

const cache = new WeakMap<Sources, ReturnType<typeof collect>>();

/** Only loaded rows contribute counts. Loading and failed providers remain separate, even with results. */
export function discover(sources: Sources) {
  if (preview.get())
    return {
      rows: channels,
      loading: [],
      failed: [],
      restoring: false,
      countries: [],
      categories: ["Culture", "Science"].map((name) => ({
        name,
        rows: channels.filter((r) => r.category === name),
      })),
    };
  const cached = cache.get(sources);

  if (cached) return cached;
  const view = collect(sources);
  cache.set(sources, view);

  return view;
}

/** The country a category's name starts with, as a flag, a name or a code; a broad region is none. */
function countryOf(category: string) {
  const prefix = category.split(/[|:]/)[0]!.trim();

  const region =
    leadingFlag(category)?.region ??
    regionForName(prefix) ??
    regionForCode(prefix) ??
    regionForCode(category.match(/^[[(]?([A-Z]{2,3})\s*[-|:]/)?.[1] ?? "");

  return region && !isBroadRegion(region) ? region : null;
}

function collect(sources: Sources) {
  const rows: ChannelRow[] = [];
  const loading: string[] = [];
  const failed: string[] = [];
  const countries = new Map<string, ChannelRow[]>();
  const categories = new Map<string, ChannelRow[]>();
  /** The lists a category's channels join: its own, and its country's when its name tells one. */
  const joined = new Map<string, readonly ChannelRow[][]>();

  function listOf(map: Map<string, ChannelRow[]>, name: string) {
    let list = map.get(name);

    if (!list) map.set(name, (list = []));

    return list;
  }

  if (sources.kind === "ready")
    for (const source of sources.sources) {
      if (source.channels.kind === "loading") loading.push(source.label);
      else if (source.channels.kind === "failed") failed.push(source.label);
      else
        for (const row of source.channels.rows) {
          rows.push(row);

          if (!row.category) continue;
          let lists = joined.get(row.category);

          if (!lists) {
            // Read once from the name, which thousands of channels can share.
            const country = countryOf(row.category);
            lists = [
              listOf(categories, row.category),
              ...(country ? [listOf(countries, country)] : []),
            ];
            joined.set(row.category, lists);
          }

          for (const list of lists) list.push(row);
        }
    }

  const groups = (map: Map<string, ChannelRow[]>): Group[] =>
    [...map].map(([name, rows]) => ({ name, rows })).sort((a, b) => a.name.localeCompare(b.name));

  return {
    rows,
    loading,
    failed,
    restoring: sources.kind === "restoring",
    countries: groups(countries),
    categories: groups(categories),
  };
}

export function findGroups(groups: readonly Group[], query: string) {
  const folded = normalize(query);

  return groups.filter((group) => normalize(group.name).includes(folded));
}
