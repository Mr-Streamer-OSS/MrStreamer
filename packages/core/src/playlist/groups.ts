// A playlist's groups in words, as message keys: what a group can import as, and why an entry
// stays out of the lists.
import type { PlaylistMode, PlaylistOmissionReason } from "@mrstreamer/contracts/playlist";
import type { PlainKey } from "../i18n.ts";

export const PLAYLIST_MODES = [
  { mode: "live", label: "Live TV" },
  { mode: "movie", label: "Movies" },
  { mode: "series", label: "Series" },
  { mode: "skip", label: "Skip" },
] as const satisfies readonly { mode: PlaylistMode; label: PlainKey }[];

/** Why an entry stays out of the lists. */
export const PLAYLIST_OMISSIONS = {
  unmapped: "Group needs mapping",
  "conflicting-groups": "Groups have different mappings",
  "unsupported-address": "Unsupported stream address",
  "missing-name": "No title name",
  "invalid-episode": "No unambiguous episode number",
  skip: "Skipped by mapping",
} as const satisfies Record<PlaylistOmissionReason, PlainKey>;
