import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inTasks } from "../src/platform/tasks.ts";

// React Native's JS thread as the app meets it: whatever is urgent (a tap, Back, an answer) runs
// before an idle task, an idle task runs as soon as nothing urgent waits, and a timer fires only
// with a screen frame, which never comes here.

type IdleTask = Parameters<typeof requestIdleCallback>[0];

let urgent: (() => void)[] = [];
let idle: IdleTask[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  urgent = [];
  idle = [];
  vi.stubGlobal("requestIdleCallback", (run: IdleTask) => idle.push(run));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const microtasks = () => new Promise<void>((resolve) => process.nextTick(resolve));

/** Runs the thread's tasks until none wait, giving `ran` each one's length in milliseconds. */
async function run(ran: (ms: number) => void = () => {}) {
  await microtasks();

  for (;;) {
    const task = urgent.shift();
    const work = task ? undefined : idle.shift();

    if (!task && !work) return;
    const began = Date.now();
    task?.();
    work?.({ didTimeout: false, timeRemaining: () => (urgent.length > 0 ? 0 : 50) });
    await microtasks();
    ran(Date.now() - began);
  }
}

/** Work of `count` steps of `ms` each. */
function* steps(count: number, ms: number, each: (step: number) => void = () => {}) {
  for (let step = 1; step <= count; step++) {
    vi.setSystemTime(Date.now() + ms);
    each(step);
    yield;
  }

  return "done";
}

it("works through long steps without a screen frame between its tasks", async () => {
  const work = inTasks(steps(1000, 3), () => true);
  const lengths: number[] = [];
  await run((ms) => lengths.push(ms));

  await expect(Promise.race([work, microtasks()])).resolves.toBe("done");
  // Nothing waited to say so: it still gave the thread back every few milliseconds.
  expect(Math.max(...lengths)).toBeLessThan(12);
});

it("lets a tap through before its next step", async () => {
  const seen: string[] = [];

  const work = inTasks(
    steps(6, 1, (step) => {
      seen.push(`step ${step}`);

      if (step === 2) urgent.push(() => seen.push("tap"));
    }),
    () => true,
  );

  await run();
  await expect(Promise.race([work, microtasks()])).resolves.toBe("done");
  expect(seen).toEqual(["step 1", "step 2", "tap", "step 3", "step 4", "step 5", "step 6"]);
});

it("leaves the rest undone once nobody wants it", async () => {
  let wanted = true;
  const seen: number[] = [];

  const work = inTasks(
    steps(100, 3, (step) => {
      seen.push(step);
      wanted = step < 10;
    }),
    () => wanted,
  );

  await run();
  await expect(Promise.race([work, microtasks()])).resolves.toBeNull();
  expect(seen.length).toBeLessThan(15);
});
