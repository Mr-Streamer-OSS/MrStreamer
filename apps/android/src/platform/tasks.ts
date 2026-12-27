import type { InTasks } from "@mrstreamer/core/steps";

// Long work on the one JS thread that also handles taps and Back: core's paced steps, a few slices
// per task.

/** How long one task works through steps before it lets input through; chosen, not measured. */
const TASK_MS = 8;

/**
 * Resolves in a task of its own once the JS thread has nothing else to do, with whether something
 * came up since. React Native runs taps, Back, answers, timers and rendering before an idle task,
 * and an idle task as soon as none of those wait. Android's `setTimeout(0)` waits for the next
 * screen frame, whether anything does or not. Node, which runs the tests, has no idle tasks.
 */
const idle = () =>
  new Promise<() => boolean>((resolve) => {
    if ("requestIdleCallback" in globalThis)
      requestIdleCallback((deadline) => resolve(() => deadline.timeRemaining() === 0));
    else setTimeout(() => resolve(() => false), 0);
  });

/** Works `steps` out a few slices per task, resolving null once `wanted` fails. */
export const inTasks: InTasks = async (steps, wanted) => {
  for (;;) {
    const interrupted = await idle();

    if (!wanted()) return null;
    const started = Date.now();

    do {
      const next = steps.next();

      if (next.done) return next.value;
    } while (Date.now() - started < TASK_MS && !interrupted());
  }
};
