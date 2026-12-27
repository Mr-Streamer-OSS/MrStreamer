// The viewer's followed series as the main process answers them: whether the version shown in a
// series' details is followed, with what its refreshes listed since, and Home's new-episode
// alerts. Every read is the viewer's own; a switch of profile clears them all (see
// features/profiles), and a change sent for the viewer before fails rather than reach another.
import { queryOptions, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { IpcInput } from "@mrstreamer/contracts/ipc";
import type { NewEpisode } from "@mrstreamer/contracts/ondemand";
import { ownedKey, type OwnedId } from "@mrstreamer/contracts/subscription";
import { episodeLabel } from "@mrstreamer/core/ondemand/names";
import { call, callForProfile, currentProfile, listen, profileOwner } from "../../lib/ipc.ts";

export const followQueries = {
  /** The follow of this exact version, or null. */
  state: (series: OwnedId) =>
    queryOptions({
      queryKey: ["follows", "state", ownedKey(series)],
      queryFn: () => call("follows.state", { series }),
    }),
  /** Followed series with new episodes, the latest news first, as Home shows them. */
  alerts: () =>
    queryOptions({ queryKey: ["follows", "alerts"], queryFn: () => call("follows.alerts") }),
};

async function reread(client: QueryClient, owner: ReturnType<typeof profileOwner>): Promise<void> {
  if (!currentProfile(owner)) return;
  await client.cancelQueries({ queryKey: ["follows"] });

  if (currentProfile(owner)) await client.invalidateQueries({ queryKey: ["follows"] });
}

/**
 * Follows or stops following, and marks news seen, as the viewer these controls were drawn for.
 * Each reads the follows again once stored, so the controls show it from their next props.
 */
export function useFollowCommands() {
  const client = useQueryClient();
  const [owner] = useState(profileOwner);
  const settle = () => reread(client, owner);

  const set = useMutation({
    mutationFn: ({ series, following }: { series: OwnedId; following: boolean }) =>
      callForProfile(owner, "follows.set", { series, following }),
    onSettled: settle,
  });

  const seen = useMutation({
    mutationFn: (input: IpcInput<"follows.seen">) => callForProfile(owner, "follows.seen", input),
    onSettled: settle,
  });

  return { set, seen };
}

/** Keeps a view's follow reads current while it is mounted. Catalogue privacy lives in syncOnDemand. */
export function useFollowUpdates(): void {
  const client = useQueryClient();
  useEffect(
    () =>
      listen("follows.changed", ({ owner }) => {
        void reread(client, owner);
      }),
    [client],
  );
}

/** "S2 E5, S2 E6": the new episodes by their numbers. */
export function newEpisodeLabels(episodes: readonly NewEpisode[]): string {
  return episodes
    .map((episode) =>
      episode.number > 0 ? episodeLabel(episode.season, episode.number) : episode.title,
    )
    .join(", ");
}
