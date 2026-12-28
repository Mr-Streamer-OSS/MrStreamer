import type { SavedChannels } from "../src/connect/saved-channels.ts";

/** A phone that keeps no channel list: every launch waits for the provider's. */
export const nothingSaved: SavedChannels = {
  read: async () => false,
  list: async () => null,
  same: async () => false,
  save: async () => {},
  drop: async () => {},
};
