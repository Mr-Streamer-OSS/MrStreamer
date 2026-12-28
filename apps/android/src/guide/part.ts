import type { LiveCatalogue } from "@mrstreamer/core/provider";
import { adultIn } from "@mrstreamer/core/adult";
import { normalizeSteps, type NormalizedCatalogue } from "@mrstreamer/core/catalogue/normalize";
import { liveChannelSteps } from "@mrstreamer/core/catalogue/variants";
import { pacer, type Steps } from "@mrstreamer/core/steps";
import type { GuideChannel, Part } from "./guide.ts";

// One provider list worked out for both who show it: the channel lists' rows
// (connect/sources.ts `rowsOf`) and the guide's channels (`partSteps`).

/** A provider's list, named as the app shows it. */
export interface Listed extends NormalizedCatalogue {
  /** The ids of its streams for adults. */
  readonly adult: ReadonlySet<string>;
}

export function* listedSteps(catalogue: LiveCatalogue): Steps<Listed> {
  const adult = new Set(
    catalogue.channels.filter(adultIn(catalogue.categories)).map((each) => each.id),
  );

  return { ...(yield* normalizeSteps(catalogue)), adult };
}

/** Canonical channels and trusted ids use the same normalization as the mobile catalogue. */
export function* partSteps(
  subscriptionId: string,
  { streams, adult }: Pick<Listed, "streams" | "adult">,
): Steps<Part> {
  const due = pacer();
  const normalized = yield* liveChannelSteps(streams);
  const byId = new Map<string, GuideChannel>();
  const guideIds = new Map<string, readonly string[]>();

  for (const channel of normalized.channels) {
    if (due()) yield;

    if (channel.variants.some((v) => adult.has(v.id))) continue;
    const row = { id: channel.id, key: `${subscriptionId}:${channel.id}`, title: channel.title };
    byId.set(channel.id, row);

    for (const variant of channel.variants) {
      if (due()) yield;
      byId.set(variant.id, row);
    }

    guideIds.set(channel.id, normalized.guideIds.get(channel.id) ?? []);
  }

  return { subscriptionId, byId, guideIds };
}
