import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  cleanUp,
  settledPage,
  settledScroll,
  waitUntil,
} from "../.cursor/skills/verify-mrstreamer/scripts/website.ts";

/** A page at rest whose `onFrame` runs before each animation frame. */
function fakePage(onFrame: (frame: number) => void = () => undefined) {
  let frames = 0;

  const page = {
    scrollY: 0,
    innerWidth: 390,
    innerHeight: 844,
    setTimeout,
    requestAnimationFrame: (callback: () => void) =>
      setTimeout(() => {
        onFrame(++frames);
        callback();
      }, 1),
    document: {
      fonts: { ready: Promise.resolve() },
      images: [] as ReturnType<typeof image>[],
      getAnimations: (): ReturnType<typeof animation>[] => [],
    },
  };

  return page;
}

function animation(iterations = 1) {
  const done = Promise.withResolvers<void>();

  const motion = {
    playState: "running",
    pending: false,
    effect: { getTiming: () => ({ iterations }) },
    finished: done.promise,
    finish() {
      motion.playState = "finished";
      done.resolve();
    },
  };

  return motion;
}

function image(top: number, decode: () => Promise<void>) {
  return {
    complete: true,
    checkVisibility: () => true,
    getBoundingClientRect: () => ({
      width: 10,
      height: 10,
      top,
      bottom: top + 10,
      left: 0,
      right: 10,
    }),
    decode,
  };
}

const settle = async (page: ReturnType<typeof fakePage>, timeoutMs = 5000): Promise<string> =>
  await runInNewContext(settledPage(timeoutMs), page);

describe("waitUntil", () => {
  it("asks again after a failed check", async () => {
    let asked = 0;
    await waitUntil(async () => {
      if (++asked === 1) throw new Error("not yet");

      return asked === 3;
    }, new AbortController().signal);
    expect(asked).toBe(3);
  });

  it("gives up at its deadline", async () => {
    await expect(waitUntil(async () => false, new AbortController().signal, 60)).rejects.toThrow(
      "Website readiness timed out",
    );
  });

  it("stops when interrupted", async () => {
    const abort = new AbortController();
    await expect(
      waitUntil(async () => {
        abort.abort(new Error("interrupted"));

        return false;
      }, abort.signal),
    ).rejects.toThrow();
  });
});

describe("cleanUp", () => {
  it("starts every task at once and returns every error", async () => {
    const second = Promise.withResolvers<void>();

    const errors = await cleanUp([
      async () => {
        await second.promise;
        throw new Error("browser");
      },
      async () => {
        second.resolve();
        throw new Error("server");
      },
    ]);

    expect(errors).toEqual(["Error: browser", "Error: server"]);
  });
});

describe("settledPage", () => {
  it("waits for scrolling to stop and the reveal that starts after it", async () => {
    const reveal = animation();
    let started = false;

    const page = fakePage((frame) => {
      if (frame <= 5) page.scrollY += 100;

      if (frame === 6) started = true;

      if (frame === 6) setTimeout(reveal.finish, 20);
    });

    page.document.getAnimations = () => (started ? [reveal] : []);
    expect(await settle(page)).toBe("");
    expect(page.scrollY).toBe(500);
    expect(reveal.playState).toBe("finished");
  });

  it("decodes images on screen and leaves out those below it and endless animations", async () => {
    let decodes = 0;
    const page = fakePage();
    page.document.images = [
      image(0, async () => {
        decodes++;
      }),
      image(2000, () => new Promise(() => undefined)),
    ];
    page.document.getAnimations = () => [animation(Infinity)];
    expect(await settle(page)).toBe("");
    expect(decodes).toBeGreaterThan(0);
  });

  it("names what never settles instead of hanging", async () => {
    const page = fakePage();
    page.document.getAnimations = () => [animation()];
    expect(await settle(page, 50)).toBe("animations");
  });
});

describe("settledScroll", () => {
  it("waits for a scroll that starts late to stop", async () => {
    const page = fakePage((frame) => {
      if (frame > 4 && frame <= 8) page.scrollY += 100;
    });

    await runInNewContext(settledScroll(0, 5000, 5000), page);
    expect(page.scrollY).toBe(400);
  });

  it.each([
    ["never moves", () => undefined, 5000, 30],
    ["never stops", (page: { scrollY: number }) => page.scrollY++, 60, 30],
  ])("returns when the page %s", async (_, move, timeoutMs, startMs) => {
    const page = fakePage(() => move(page));
    await expect(
      runInNewContext(settledScroll(0, timeoutMs, startMs), page),
    ).resolves.toBeUndefined();
  });
});
