// What the players of every app agree on: how a Live stream recovers and the speeds a title plays
// at.

/** Waits before each reconnect; their number is the reconnect limit. */
export const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000] as const;

/** This much actual playback earns every reconnect back, excluding pause and buffering. */
export const STABLE_PLAYBACK_MS = 30_000;

/** A Live stream with no picture or sound this long after it was opened counts as a failed start. */
export const START_TIMEOUT_MS = 20_000;

/** A Live stream whose clock stands still this long after it played, not paused, is broken. */
export const STALL_TIMEOUT_MS = 15_000;

/** The speeds a movie or an episode plays at, slowest first; 1 is its own. */
export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export type Speed = (typeof SPEEDS)[number];
