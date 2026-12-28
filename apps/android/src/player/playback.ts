import { useSyncExternalStore } from "react";
import { holds } from "../platform/store.ts";
import { player } from "./instance.ts";
import type { Playback } from "./player.ts";

const idle = { kind: "idle" } as const;
let last: Playback | null = null;

function playback() {
  const now = player.state.get();

  if (now.kind === "idle") return idle;
  const { positionMs: _positionMs, bufferedMs: _bufferedMs, ...next } = now;

  if (!last || !holds(last, next)) last = next;

  return last;
}

/**
 * What plays, rendering again when anything about it changes but how far it is: that changes every
 * second, so only what shows it reads it (`player.state`), as does a press that needs it.
 */
export const usePlayback = () => useSyncExternalStore(player.state.subscribe, playback);
