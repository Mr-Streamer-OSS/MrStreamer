// Typing a channel number jumps to it, as on a TV remote: the digits show at once and the channel
// tunes after a short pause, or straight away on Enter or with as many digits as numbers have.
import { useEffect } from "react";
import { create } from "zustand";
import type { LiveChannel } from "@mrstreamer/contracts/library";
import { t } from "@mrstreamer/core/i18n";
import { useUi } from "../../app/ui-store.ts";
import { player } from "../../player/player.ts";
import { useListChannels } from "../live/lists.ts";
import { behindLive } from "./multiview/state.ts";

/** How long the entry waits for another digit before it tunes. */
const COMMIT_MS = 1200;
const MAX_DIGITS = 5;

/** After a number tuned at once, keys this soon after its last digit were typed for it too. */
const QUIET_MS = 500;

const useDigits = create<{ digits: string; held: boolean; committing: boolean }>(() => ({
  digits: "",
  held: false,
  committing: false,
}));

let typedAt = 0;

/** The last number tuned at once, and nothing else happened since. */
let tuned = false;

const quiet = () => tuned && performance.now() - typedAt < QUIET_MS;

/**
 * Whether a channel is on at its live edge. Catch-up, a paused or rewound channel and a film on the
 * TV, where no channel is on, have a place that a mistyped number would lose.
 */
function atLiveEdge(): boolean {
  const { phase, archive, paused, timeline } = player.state();

  return phase.kind !== "idle" && !archive && !paused && behindLive(timeline) === null;
}

/** How many digits the longest channel number has. */
function mostDigits(channels: readonly LiveChannel[]): number {
  return String(channels.reduce((most, { number }) => Math.max(most, number ?? 0), 0)).length;
}

export const numberEntry = {
  /** Adds a digit. A key held down (`repeat`) goes on with a number and never starts one. */
  type(digit: string, repeat: boolean): void {
    const { digits } = useDigits.getState();

    if (repeat && !digits) return;

    const ignored = quiet();
    typedAt = performance.now();

    if (ignored) return;
    tuned = false;
    useDigits.setState({
      digits: (digits + digit).slice(-MAX_DIGITS),
      held: repeat,
      committing: false,
    });
  },
  /** Tunes the typed number now. Returns false when there is none, nor one that just tuned. */
  commit(): boolean {
    if (!useDigits.getState().digits) {
      const taken = quiet();
      tuned = false;

      return taken;
    }

    useDigits.setState({ committing: true });

    return true;
  },
  cancel(): void {
    tuned = false;
    useDigits.setState({ digits: "", held: false, committing: false });
  },
  /** Whether the keys are the number's: one is typed, or just tuned. */
  active(): boolean {
    return useDigits.getState().digits.length > 0 || quiet();
  },
};

/** Shows the typed number and hands over the channel it names, once typing stops. */
export function NumberEntry({ onChannel }: { onChannel: (channel: LiveChannel) => void }) {
  const digits = useDigits((state) => state.digits);
  const held = useDigits((state) => state.held);
  const committing = useDigits((state) => state.committing);
  const all = useListChannels({ kind: "all" });

  const match = digits
    ? all.channels?.find((channel) => channel.number === Number(digits))
    : undefined;

  useEffect(() => {
    // Any other key is about the channel on screen. Some keyboards type digits with Shift.
    const onKey = ({ key }: KeyboardEvent) => {
      if (!/^(\d|Enter|Backspace|Escape|Shift|CapsLock)$/.test(key)) tuned = false;
    };

    window.addEventListener("keydown", onKey, true);

    return () => {
      window.removeEventListener("keydown", onKey, true);

      // Digits typed in one view don't carry into the next, except after the number that opened Watch.
      if (!tuned || !useUi.getState().watching) numberEntry.cancel();
    };
  }, []);

  useEffect(() => {
    if (!digits) return;
    const timer = setTimeout(() => numberEntry.commit(), COMMIT_MS);

    return () => clearTimeout(timer);
  }, [digits]);

  // A number with as many digits as the longest one is whole. A shorter one waits, also when none
  // goes on from it: it may be the start of one no channel has. So does 0, which digits can follow.
  useEffect(() => {
    if (held || !all.channels || !match?.number || !atLiveEdge()) return;

    if (String(match.number).length < mostDigits(all.channels)) return;
    numberEntry.cancel();
    tuned = true;
    onChannel(match);
  }, [held, match, all.channels, onChannel]);

  // A number typed before Settings, search or a title opened over this view doesn't act behind it.
  const covered = useUi(
    (state) =>
      state.settings !== null || state.searchOpen || state.details !== null || state.playingTitle,
  );

  useEffect(() => {
    if (covered) numberEntry.cancel();
  }, [covered]);

  useEffect(() => {
    if (!committing || !all.channels) return;

    if (match) onChannel(match);
    numberEntry.cancel();
  }, [committing, match, all.channels, onChannel]);

  if (!digits) return null;

  return (
    <div className="pointer-events-none fixed top-12 right-12 z-40 min-w-[9rem] rounded-3xl bg-black/80 px-6 py-4 text-right ring-1 ring-white/10">
      <div className="text-5xl font-semibold tracking-tight tabular-nums">{digits}</div>
      <div className="mt-1 max-w-[16rem] truncate text-sm text-muted-foreground">
        {match ? match.title : all.channels ? t("No channel") : ""}
      </div>
    </div>
  );
}
