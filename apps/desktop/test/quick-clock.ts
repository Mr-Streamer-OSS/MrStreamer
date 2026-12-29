// A clock the test moves on, for waits the app sets itself: a stream that goes silent, a retry in
// ten seconds, a recording held back to its playing time. From `quickClock()` until the test ends,
// setTimeout, Date.now and performance.now go at their usual pace plus what the test skipped, so
// what was to happen after a wait happens in the order it would, without the wait.
//
// Everything in the test's process shares it, the fake hosts too. setInterval, setImmediate,
// AbortSignal.timeout and the timers Node keeps for itself stay real, as do other processes: skip
// no wait that ffmpeg or ffprobe has to beat.
import { onTestFinished } from "vitest";

const STEP_MS = 50;

/** What setTimeout gives here, to clear the wait by. */
interface Handle {
  ref(): Handle;
  unref(): Handle;
  hasRef(): boolean;
}

interface Wait {
  readonly due: number;
  readonly run: () => void;
  timer: NodeJS.Timeout;
}

export function quickClock() {
  const real = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    date: Date.now,
    elapsed: performance.now.bind(performance),
  };

  let skipped = 0;
  const now = () => real.elapsed() + skipped;
  const waits = new Map<Handle | NodeJS.Timeout, Wait>();

  const start = (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const handle: Handle = { ref: () => handle, unref: () => handle, hasRef: () => true };

    const end = () => {
      if (waits.delete(handle)) run(...args);
    };

    waits.set(handle, { due: now() + ms, run: end, timer: real.setTimeout(end, ms) });

    return handle;
  };

  const stop = (handle?: Handle | NodeJS.Timeout) => {
    if (!handle) return;
    // A wait from before the clock is a timer of Node's.
    real.clearTimeout(waits.get(handle)?.timer ?? (handle as NodeJS.Timeout));
    waits.delete(handle);
  };

  Object.assign(globalThis, { setTimeout: start, clearTimeout: stop });
  Date.now = () => real.date() + Math.floor(skipped);
  performance.now = now;

  onTestFinished(() => {
    Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout });
    Date.now = real.date;
    Reflect.deleteProperty(performance, "now");
  });

  /** Moves on `ms`: every wait begun since the clock that is over by then ends, the first first. */
  const skip = (ms: number) => {
    skipped += ms;

    for (const wait of [...waits.values()].toSorted((a, b) => a.due - b.due)) {
      real.clearTimeout(wait.timer);
      wait.timer = real.setTimeout(wait.run, Math.max(0, wait.due - now()));
    }
  };

  return {
    skip,
    /**
     * What `work` resolves with, while the clock moves on STEP_MS about every millisecond, by
     * `most` in all: a wait that grew past it is waited out in real time and fails the test. It
     * counts turns of the event loop, so a process kept waiting finds it one step on and not at
     * its deadline.
     */
    async hurry<T>(most: number, work: () => Promise<T>): Promise<T> {
      const end = skipped + most;

      const moving = setInterval(() => {
        if (skipped < end) skip(STEP_MS);
      }, 1);

      try {
        return await work();
      } finally {
        clearInterval(moving);
      }
    },
  };
}
