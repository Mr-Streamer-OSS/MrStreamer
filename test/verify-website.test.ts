import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { access, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { launch, teardownWebsite } from "../.cursor/skills/verify-mrstreamer/scripts/session.ts";
import {
  cleanUp,
  settledPage,
  settledScroll,
  waitUntil,
} from "../.cursor/skills/verify-mrstreamer/scripts/website.ts";
import {
  assertUnknownAddressStatus,
  installInterruptHandlers,
  withAbort,
} from "../.cursor/skills/verify-mrstreamer/scripts/website-analytics.ts";

/** A page at rest whose `onFrame` runs before each animation frame. `timers` holds its live timers. */
function fakePage(onFrame: (frame: number) => void = () => undefined) {
  let frames = 0;
  const timers = new Set<NodeJS.Timeout>();

  const page = {
    scrollY: 0,
    innerWidth: 390,
    innerHeight: 844,
    timers,
    setTimeout: (callback: () => void, ms: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        callback();
      }, ms);

      timers.add(timer);

      return timer;
    },
    clearTimeout: (timer: NodeJS.Timeout) => {
      timers.delete(timer);
      clearTimeout(timer);
    },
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

async function settle(page: ReturnType<typeof fakePage>, timeoutMs = 5000): Promise<string> {
  const answer = await runInNewContext(settledPage(timeoutMs), page);
  expect(page.timers.size).toBe(0);

  return answer;
}

describe("the command", () => {
  it("prints its usage", async () => {
    const script = fileURLToPath(
      new URL("../.cursor/skills/verify-mrstreamer/scripts/website.ts", import.meta.url),
    );

    const { stdout } = await promisify(execFile)(process.execPath, [script, "--help"]);
    expect(stdout).toContain("Usage: pnpm verify:website");
  });

  it("prints website-analytics usage", async () => {
    const script = fileURLToPath(
      new URL("../.cursor/skills/verify-mrstreamer/scripts/website-analytics.ts", import.meta.url),
    );

    const { stdout } = await promisify(execFile)(process.execPath, [script, "--help"]);
    expect(stdout).toContain("MR_STREAMER_SITE_ANALYTICS_RELEASE_BUILD=1");
  });
});

describe("website analytics checks and signal teardown", () => {
  it("requires HTTP 404 for unknown addresses", () => {
    expect(() => assertUnknownAddressStatus(404)).not.toThrow();
    expect(() => assertUnknownAddressStatus(200)).toThrow("HTTP 200, expected 404");
    expect(() => assertUnknownAddressStatus(0)).toThrow("HTTP 0, expected 404");
  });

  it.each(["SIGINT", "SIGTERM"] as const)(
    "aborts pending work and tears down owned resources on %s",
    async (signal) => {
      const target = new EventEmitter();
      const abort = new AbortController();
      const seen: NodeJS.Signals[] = [];
      const stopListening = installInterruptHandlers(abort, (name) => seen.push(name), target);
      const scratch = await mkdtemp(join(tmpdir(), "mrstreamer-website-analytics-"));
      const logs: string[] = [];

      const child = launch(logs, process.env)(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        process.cwd(),
      );

      const server = createServer((_req, res) => res.end());
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

      let failure: unknown;

      try {
        const pending = withAbort(new Promise<void>(() => undefined), abort.signal);
        target.emit(signal);
        await pending;
      } catch (error) {
        failure = error;
      } finally {
        stopListening();

        const cleanup = await teardownWebsite({
          browser: undefined,
          server: child,
          page: undefined,
          scratch,
          closeExtra: () => {
            server.close();
            server.closeAllConnections();
          },
        });

        expect(cleanup).toEqual({
          browserExited: true,
          serverExited: true,
          scratchRemoved: true,
          errors: [],
        });
      }

      expect(seen).toEqual([signal]);
      expect(String(failure)).toContain(`interrupted (${signal})`);
      expect(target.listenerCount("SIGINT")).toBe(0);
      expect(target.listenerCount("SIGTERM")).toBe(0);
      await expect(access(scratch)).rejects.toThrow();
    },
  );
});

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

  it.each([
    ["never answers", () => new Promise<boolean>(() => undefined)],
    ["holds only after the deadline", () => delay(300, true)],
  ])("gives up on a check that %s", async (_, check) => {
    const started = performance.now();
    await expect(waitUntil(check, new AbortController().signal, 60)).rejects.toThrow(
      "Website readiness timed out",
    );
    expect(performance.now() - started).toBeLessThan(250);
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

  it("waits for an image that loads later", async () => {
    const page = fakePage((frame) => {
      if (frame === 5) late.complete = true;
    });

    const late = image(0, async () => {
      if (!late.complete) throw new Error("not loaded");
    });

    late.complete = false;
    page.document.images = [late];
    expect(await settle(page)).toBe("");
    expect(late.complete).toBe(true);
  });

  it("names an image that never decodes", async () => {
    const page = fakePage();
    page.document.images = [image(0, () => Promise.reject(new Error("broken")))];
    expect(await settle(page, 60)).toBe("images");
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
    expect(page.timers.size).toBe(0);
  });

  it.each([
    ["never moves", () => undefined, 5000, 30],
    ["never stops", (page: { scrollY: number }) => page.scrollY++, 60, 30],
  ])("returns when the page %s", async (_, move, timeoutMs, startMs) => {
    const page = fakePage(() => move(page));
    await expect(
      runInNewContext(settledScroll(0, timeoutMs, startMs), page),
    ).resolves.toBeUndefined();
    expect(page.timers.size).toBe(0);
  });
});
