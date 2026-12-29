// One clock for everything in the test's process: the app, its native models, the fake providers,
// fetch's own deadlines and the test's waits. Importing this moves their setTimeout, setInterval
// and Date.now onto it. It goes on STEP_MS each time the event loop comes round, about every real
// millisecond, so waits take about a tenth of their time and still end in the order they would.
//
// It counts turns of the loop rather than real time: a process that was kept waiting, or that
// worked for a while, finds the clock one step on, not everything overdue at once. Files and
// loopback requests, which are as slow as ever, get the same turns between two timers however
// busy the machine is. AbortSignal.timeout and performance.now stay real.

const STEP_MS = 10;

const timers = new Set<Timer>();
let time = Date.now();
let turnedAt = performance.now();

/** Goes on within a turn too, as far as its step, for work that yields after a few milliseconds. */
const now = () => Math.floor(time + Math.min(performance.now() - turnedAt, STEP_MS));

/** What Node's own fetch asks of the timers it starts, as any other caller may. */
class Timer {
  due = 0;
  readonly run: () => void;
  readonly ms: number;
  readonly repeats: boolean;
  constructor(run: () => void, ms: number, repeats: boolean) {
    this.run = run;
    this.ms = ms;
    this.repeats = repeats;
    this.refresh();
  }
  refresh() {
    this.due = now() + this.ms;
    timers.add(this);

    return this;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
}

/** Those due, each in a task of its own as Node runs them: what one's promises start comes first. */
function turn() {
  time += STEP_MS;
  turnedAt = performance.now();

  for (const timer of [...timers].toSorted((a, z) => a.due - z.due)) {
    if (timer.due > time) break;

    setImmediate(() => {
      // Cleared or put off by one before it.
      if (!timers.has(timer) || timer.due > time) return;

      if (timer.repeats) timer.refresh();
      else timers.delete(timer);
      timer.run();
    });
  }
}

setInterval(turn, 1);

const start =
  (repeats: boolean) =>
  <Args extends unknown[]>(run: (...args: Args) => void, ms?: number, ...args: Args) =>
    new Timer(() => run(...args), Math.max(ms ?? 0, 1), repeats);

const stop = (timer?: Timer) => void (timer && timers.delete(timer));

Object.assign(globalThis, {
  setTimeout: start(false),
  setInterval: start(true),
  clearTimeout: stop,
  clearInterval: stop,
});

Date.now = now;

export {};
