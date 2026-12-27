import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { type as arkType } from "arktype";
import { describe, expect, it } from "vitest";
import {
  TYPECHECK_JOBS_ENV,
  TYPECHECK_PROJECTS,
  createTscRunner,
  defaultConcurrency,
  resolveConcurrency,
  resolveTscBin,
  runTypecheck,
  type ForwardedSignal,
  type ProjectRunResult,
  type ProjectRunner,
  type SignalTarget,
} from "../scripts/typecheck.ts";

const repoRoot = join(import.meta.dirname, "..");

const rootManifest = arkType({
  scripts: {
    typecheck: "string",
  },
});

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolvePromise: ((value: T) => void) | undefined;

  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });

  if (resolvePromise === undefined) {
    throw new Error("Promise executor did not initialize resolver.");
  }

  return { promise, resolve: resolvePromise };
}

class FakeSignalTarget extends EventEmitter implements SignalTarget {
  override on(signal: ForwardedSignal, listener: () => void): this {
    return super.on(signal, listener);
  }

  override off(signal: ForwardedSignal, listener: () => void): this {
    return super.off(signal, listener);
  }
}

describe("typecheck configuration", () => {
  it("keeps all 10 workspace TypeScript projects with desktop projects scheduled first", () => {
    expect(TYPECHECK_PROJECTS).toEqual([
      "apps/desktop",
      "apps/desktop/src/renderer",
      "packages/core",
      "apps/review-provider/tsconfig.tools.json",
      "tsconfig.json",
      "packages/contracts",
      "packages/mobile",
      "apps/marketing",
      "tools/oxlint/anti-slop",
      "apps/review-provider/tsconfig.worker.json",
    ]);

    expect(TYPECHECK_PROJECTS).toHaveLength(10);
  });

  it("wires package.json typecheck to scripts/typecheck.ts", () => {
    const manifest = rootManifest.assert(
      JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")),
    );

    expect(manifest.scripts.typecheck).toBe("node scripts/typecheck.ts");
  });

  it("resolves TypeScript's JS bin entrypoint instead of a .bin shim", () => {
    const tscBin = resolveTscBin();
    const normalized = normalize(tscBin).replaceAll("\\", "/");

    expect(existsSync(tscBin)).toBe(true);
    expect(normalized).toMatch(/\/typescript\/bin\/tsc$/);
    expect(normalized).not.toContain("/.bin/");
  });
});

describe("typecheck concurrency selection", () => {
  it.each([
    [1, 1],
    [2, 1],
    [3, 1],
    [4, 1],
    [5, 2],
    [6, 2],
    [7, 4],
    [8, 4],
    [16, 4],
    [64, 4],
  ])("maps %i CPUs to default concurrency %i", (cpus, expected) => {
    expect(defaultConcurrency(cpus)).toBe(expected);
  });

  it("honors MR_STREAMER_TYPECHECK_JOBS and clamps it to [1, projectCount]", () => {
    expect(
      resolveConcurrency(10, {
        cpus: 2,
        env: { [TYPECHECK_JOBS_ENV]: "3" },
      }),
    ).toBe(3);

    expect(
      resolveConcurrency(10, {
        cpus: 2,
        env: { [TYPECHECK_JOBS_ENV]: "  6  " },
      }),
    ).toBe(6);

    expect(
      resolveConcurrency(4, {
        cpus: 16,
        env: { [TYPECHECK_JOBS_ENV]: "20" },
      }),
    ).toBe(4);
  });

  it("falls back to defaultConcurrency when MR_STREAMER_TYPECHECK_JOBS is empty or invalid", () => {
    for (const invalid of ["", "   ", "0", "-2", "2.5", "abc", "3px"]) {
      expect(
        resolveConcurrency(10, {
          cpus: 6,
          env: { [TYPECHECK_JOBS_ENV]: invalid },
        }),
      ).toBe(2);
    }
  });

  it("warns on stderr when MR_STREAMER_TYPECHECK_JOBS is non-empty and invalid", async () => {
    const stderrChunks: string[] = [];

    const summary = await runTypecheck({
      projects: ["p1", "p2", "p3"],
      cpus: 6,
      env: { [TYPECHECK_JOBS_ENV]: "not-a-number" },
      runner: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "" }),
      signalTarget: new FakeSignalTarget(),
      writeStderr: (chunk) => {
        stderrChunks.push(chunk);
      },
    });

    expect(summary.exitCode).toBe(0);
    expect(summary.concurrency).toBe(2);
    expect(stderrChunks.join("")).toContain(
      `[typecheck] Ignoring invalid ${TYPECHECK_JOBS_ENV}="not-a-number"; using default concurrency (2).`,
    );

    const emptyStderr: string[] = [];

    await runTypecheck({
      projects: ["p1"],
      cpus: 6,
      env: { [TYPECHECK_JOBS_ENV]: "   " },
      runner: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "" }),
      signalTarget: new FakeSignalTarget(),
      writeStderr: (chunk) => {
        emptyStderr.push(chunk);
      },
    });

    expect(emptyStderr).toEqual([]);
  });

  it("clamps default concurrency to projectCount and returns 0 for empty project lists", () => {
    expect(resolveConcurrency(2, { cpus: 16, env: {} })).toBe(2);
    expect(resolveConcurrency(0, { cpus: 16, env: { [TYPECHECK_JOBS_ENV]: "4" } })).toBe(0);
  });
});

describe("runTypecheck scheduling, buffering, and error handling", () => {
  it("bounds active projects to the configured concurrency and dispatches in LPT order", async () => {
    const projects = ["p1", "p2", "p3", "p4", "p5"];
    const started: string[] = [];
    const startedGates = new Map<string, Deferred<void>>();
    const gates = new Map<string, Deferred<ProjectRunResult>>();
    let active = 0;
    let maxActive = 0;

    for (const project of projects) {
      startedGates.set(project, createDeferred<void>());
      gates.set(project, createDeferred<ProjectRunResult>());
    }

    const runner: ProjectRunner = async (project) => {
      started.push(project);
      active += 1;
      maxActive = Math.max(maxActive, active);
      startedGates.get(project)?.resolve();

      try {
        const gate = gates.get(project);

        if (gate === undefined) {
          throw new Error(`Missing gate for ${project}`);
        }

        return await gate.promise;
      } finally {
        active -= 1;
      }
    };

    const stderrChunks: string[] = [];
    const signalTarget = new FakeSignalTarget();

    const runPromise = runTypecheck({
      projects,
      concurrency: 2,
      runner,
      signalTarget,
      writeStderr: (chunk) => {
        stderrChunks.push(chunk);
      },
    });

    await Promise.all([startedGates.get("p1")?.promise, startedGates.get("p2")?.promise]);
    expect(started).toEqual(["p1", "p2"]);
    expect(active).toBe(2);

    gates.get("p2")?.resolve({ exitCode: 0, signal: null, stdout: "", stderr: "" });
    await startedGates.get("p3")?.promise;
    expect(started).toEqual(["p1", "p2", "p3"]);

    for (const project of ["p1", "p3", "p4", "p5"]) {
      gates.get(project)?.resolve({ exitCode: 0, signal: null, stdout: "", stderr: "" });
    }

    const summary = await runPromise;

    expect(summary.exitCode).toBe(0);
    expect(summary.concurrency).toBe(2);
    expect(summary.failed).toEqual([]);
    expect(summary.results.map((result) => result.project)).toEqual(projects);
    expect(maxActive).toBe(2);
    expect(started).toEqual(projects);
    expect(stderrChunks).toEqual([]);
    expect(signalTarget.listenerCount("SIGINT")).toBe(0);
    expect(signalTarget.listenerCount("SIGTERM")).toBe(0);
  });

  it("runs every project to completion on failure and reports non-interleaved buffered diagnostics", async () => {
    const projects = ["proj-a", "proj-b", "proj-c", "proj-d"];
    const completed: string[] = [];

    const runner: ProjectRunner = async (project) => {
      completed.push(project);

      if (project === "proj-a") {
        return {
          exitCode: 2,
          signal: null,
          stdout: "src/a.ts(1,1): error TS2322: Type mismatch in A\n",
          stderr: "",
        };
      }

      if (project === "proj-b") {
        return {
          exitCode: null,
          signal: "SIGKILL",
          stdout: "",
          stderr: "killed while checking B\n",
        };
      }

      if (project === "proj-c") {
        return {
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "",
          error: new Error("spawn ENOENT"),
        };
      }

      return {
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
      };
    };

    const stderrChunks: string[] = [];

    const summary = await runTypecheck({
      projects,
      concurrency: 2,
      runner,
      signalTarget: new FakeSignalTarget(),
      writeStderr: (chunk) => {
        stderrChunks.push(chunk);
      },
    });

    const output = stderrChunks.join("");

    expect(summary.exitCode).toBe(1);
    expect(completed).toEqual(projects);
    expect(summary.results).toHaveLength(4);
    expect(summary.failed.map((outcome) => outcome.project)).toEqual([
      "proj-a",
      "proj-b",
      "proj-c",
    ]);

    expect(output).toContain("[typecheck] proj-a failed (exit code 2)");
    expect(output).toContain("error TS2322: Type mismatch in A");
    expect(output).toContain("[typecheck] proj-b failed (terminated by SIGKILL)");
    expect(output).toContain("killed while checking B");
    expect(output).toContain("[typecheck] proj-c failed (spawn error: spawn ENOENT)");
    expect(output).not.toContain("proj-d failed");
    expect(output).toContain("[typecheck] 3/4 projects failed: proj-a, proj-b, proj-c");
  });

  it("treats rejected runner promises as failures without skipping sibling projects", async () => {
    const projects = ["throws", "passes"];
    const stderrChunks: string[] = [];

    const runner: ProjectRunner = async (project) => {
      if (project === "throws") {
        throw new Error("unexpected spawn crash");
      }

      return { exitCode: 0, signal: null, stdout: "", stderr: "" };
    };

    const summary = await runTypecheck({
      projects,
      concurrency: 2,
      runner,
      signalTarget: new FakeSignalTarget(),
      writeStderr: (chunk) => {
        stderrChunks.push(chunk);
      },
    });

    expect(summary.exitCode).toBe(1);
    expect(summary.results).toHaveLength(2);
    expect(summary.failed.map((outcome) => outcome.project)).toEqual(["throws"]);
    expect(stderrChunks.join("")).toContain(
      "[typecheck] throws failed (spawn error: unexpected spawn crash)",
    );
  });

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "forwards %s to active runners, skips queued projects, and cleans up signal listeners",
    async (forwardedSignal, expectedExitCode) => {
      const projects = ["active-1", "active-2", "queued-3"];
      const started: string[] = [];
      const observedSignals: (ForwardedSignal | null)[] = [];
      const activeReady = createDeferred<void>();
      let readyCount = 0;

      const runner: ProjectRunner = (project, context) => {
        started.push(project);
        readyCount += 1;

        if (readyCount === 2) {
          activeReady.resolve();
        }

        return new Promise<ProjectRunResult>((resolve) => {
          context.signal.addEventListener(
            "abort",
            () => {
              const signal = context.getTerminationSignal();

              observedSignals.push(signal);
              resolve({
                exitCode: null,
                signal,
                stdout: "",
                stderr: "",
              });
            },
            { once: true },
          );
        });
      };

      const signalTarget = new FakeSignalTarget();
      const stderrChunks: string[] = [];

      const runPromise = runTypecheck({
        projects,
        concurrency: 2,
        runner,
        signalTarget,
        writeStderr: (chunk) => {
          stderrChunks.push(chunk);
        },
      });

      await activeReady.promise;
      expect(signalTarget.listenerCount("SIGINT")).toBe(1);
      expect(signalTarget.listenerCount("SIGTERM")).toBe(1);

      signalTarget.emit(forwardedSignal);

      const summary = await runPromise;

      expect(summary.exitCode).toBe(expectedExitCode);
      expect(summary.interruptedBy).toBe(forwardedSignal);
      expect(started).toEqual(["active-1", "active-2"]);
      expect(observedSignals).toEqual([forwardedSignal, forwardedSignal]);
      expect(stderrChunks.join("")).toContain(`[typecheck] Interrupted by ${forwardedSignal}.`);
      expect(signalTarget.listenerCount("SIGINT")).toBe(0);
      expect(signalTarget.listenerCount("SIGTERM")).toBe(0);
    },
  );
});

describe("real subprocess typecheck execution", () => {
  it("runs real tsc --noEmit against valid and broken tsconfig fixtures", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "mrstreamer-typecheck-"));

    try {
      const validDir = join(scratch, "valid");
      const brokenDir = join(scratch, "broken");

      mkdirSync(validDir, { recursive: true });
      mkdirSync(brokenDir, { recursive: true });

      const tsconfig = JSON.stringify(
        {
          compilerOptions: {
            target: "ES2024",
            module: "ESNext",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
          },
          include: ["index.ts"],
        },
        null,
        2,
      );

      writeFileSync(join(validDir, "tsconfig.json"), `${tsconfig}\n`);
      writeFileSync(join(validDir, "index.ts"), "export const answer: number = 42;\n");

      writeFileSync(join(brokenDir, "tsconfig.json"), `${tsconfig}\n`);
      writeFileSync(join(brokenDir, "index.ts"), 'export const broken: number = "not a number";\n');

      const validStderr: string[] = [];

      const validSummary = await runTypecheck({
        projects: ["valid"],
        cwd: scratch,
        tscBin: resolveTscBin(),
        concurrency: 1,
        signalTarget: new FakeSignalTarget(),
        writeStderr: (chunk) => {
          validStderr.push(chunk);
        },
      });

      expect(validSummary.exitCode).toBe(0);
      expect(validSummary.failed).toEqual([]);
      expect(validStderr).toEqual([]);

      const mixedStderr: string[] = [];

      const mixedSummary = await runTypecheck({
        projects: ["valid", "broken"],
        cwd: scratch,
        tscBin: resolveTscBin(),
        concurrency: 2,
        signalTarget: new FakeSignalTarget(),
        writeStderr: (chunk) => {
          mixedStderr.push(chunk);
        },
      });

      const mixedOutput = mixedStderr.join("");

      expect(mixedSummary.exitCode).toBe(1);
      expect(mixedSummary.results).toHaveLength(2);
      expect(mixedSummary.failed.map((outcome) => outcome.project)).toEqual(["broken"]);
      expect(mixedSummary.failed[0]?.exitCode).toBeGreaterThan(0);
      expect(mixedOutput).toContain("[typecheck] broken failed (exit code ");
      expect(mixedOutput).toContain("TS2322");
      expect(mixedOutput).toContain("[typecheck] 1/2 projects failed: broken");
      expect(existsSync(join(validDir, "index.js"))).toBe(false);
      expect(existsSync(join(brokenDir, "index.js"))).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  const awaitWithin = async <T>(
    promise: Promise<T>,
    timeoutMs: number,
    label: string,
  ): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}.`)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };

  it(
    "terminates a real tsc child process promptly when interrupted",
    { timeout: 15_000 },
    async () => {
      const signalTarget = new FakeSignalTarget();
      const stderrChunks: string[] = [];
      const spawnedPid = createDeferred<number>();
      let childPid: number | undefined;

      const runner = createTscRunner({
        cwd: repoRoot,
        tscBin: resolveTscBin(),
        onSpawn: (pid) => {
          if (childPid === undefined) {
            childPid = pid;
            spawnedPid.resolve(pid);
          }
        },
      });

      const runPromise = runTypecheck({
        projects: ["apps/desktop", "apps/desktop/src/renderer"],
        concurrency: 1,
        runner,
        signalTarget,
        writeStderr: (chunk) => {
          stderrChunks.push(chunk);
        },
      });

      try {
        const pid = await awaitWithin(spawnedPid.promise, 3_000, "real tsc process spawn");

        if (process.platform === "linux") {
          // Wait until the Node wrapper has execve'd into native TypeScript 7 `tsc`.
          const readyDeadline = Date.now() + 3_000;
          let compilerReady = false;

          while (Date.now() < readyDeadline) {
            try {
              if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "tsc") {
                compilerReady = true;
                break;
              }
            } catch {
              // Keep polling briefly while execve transitions the process entry.
            }

            await new Promise((resolve) => setTimeout(resolve, 10));
          }

          expect(compilerReady).toBe(true);
        }

        signalTarget.emit("SIGTERM");

        const summary = await awaitWithin(runPromise, 3_000, "real tsc termination");

        expect(summary.exitCode).toBe(143);
        expect(summary.interruptedBy).toBe("SIGTERM");
        expect(summary.results).toHaveLength(1);
        expect(summary.results[0]?.ok).toBe(false);

        if (process.platform !== "win32") {
          expect(summary.results[0]?.signal).toBe("SIGKILL");
        }

        expect(stderrChunks.join("")).toContain("[typecheck] Interrupted by SIGTERM.");
        expect(signalTarget.listenerCount("SIGINT")).toBe(0);
        expect(signalTarget.listenerCount("SIGTERM")).toBe(0);
      } finally {
        signalTarget.emit("SIGTERM");

        let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

        await Promise.race([
          runPromise.catch(() => undefined),
          new Promise<void>((resolve) => {
            fallbackTimer = setTimeout(resolve, 500);
          }),
        ]);

        if (fallbackTimer !== undefined) {
          clearTimeout(fallbackTimer);
        }

        if (childPid !== undefined) {
          try {
            process.kill(childPid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }

        await awaitWithin(
          runPromise.catch(() => undefined),
          2_000,
          "real tsc cleanup",
        ).catch(() => undefined);
      }
    },
  );

  it(
    "terminates real signal-ignoring child processes when SIGTERM arrives",
    { timeout: 15_000 },
    async () => {
      const scratch = mkdtempSync(join(tmpdir(), "mrstreamer-typecheck-signal-"));
      const markerPath = join(scratch, "child-started.txt");
      const markerTmpPath = `${markerPath}.tmp`;
      const fakeTsc = join(scratch, "fake-tsc.mjs");
      const signalTarget = new FakeSignalTarget();
      const stderrChunks: string[] = [];
      let childPid: number | undefined;

      writeFileSync(
        fakeTsc,
        [
          'import { renameSync, writeFileSync } from "node:fs";',
          'process.on("SIGTERM", () => {});',
          'process.on("SIGINT", () => {});',
          `writeFileSync(${JSON.stringify(markerTmpPath)}, String(process.pid));`,
          `renameSync(${JSON.stringify(markerTmpPath)}, ${JSON.stringify(markerPath)});`,
          "setInterval(() => {}, 60_000);",
          "",
        ].join("\n"),
      );

      const runPromise = runTypecheck({
        projects: ["slow-project", "queued-project"],
        concurrency: 1,
        runner: createTscRunner({ cwd: scratch, tscBin: fakeTsc }),
        signalTarget,
        writeStderr: (chunk) => {
          stderrChunks.push(chunk);
        },
      });

      try {
        const deadline = Date.now() + 3_000;

        while (childPid === undefined) {
          if (existsSync(markerPath)) {
            const rawPid = readFileSync(markerPath, "utf8").trim();

            if (/^\d+$/.test(rawPid)) {
              childPid = Number.parseInt(rawPid, 10);
              break;
            }
          }

          if (Date.now() > deadline) {
            throw new Error("Timed out waiting for fake tsc child process to start.");
          }

          await new Promise((resolve) => setTimeout(resolve, 25));
        }

        signalTarget.emit("SIGTERM");

        const summary = await awaitWithin(runPromise, 3_000, "fake tsc termination");

        expect(summary.exitCode).toBe(143);
        expect(summary.interruptedBy).toBe("SIGTERM");
        expect(summary.results).toHaveLength(1);
        expect(summary.results[0]?.ok).toBe(false);

        if (process.platform !== "win32") {
          expect(summary.results[0]?.signal).toBe("SIGKILL");
        }

        expect(stderrChunks.join("")).toContain("[typecheck] Interrupted by SIGTERM.");
        expect(signalTarget.listenerCount("SIGINT")).toBe(0);
        expect(signalTarget.listenerCount("SIGTERM")).toBe(0);
        expect(() => process.kill(childPid ?? 0, 0)).toThrow();
      } finally {
        signalTarget.emit("SIGTERM");

        let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

        await Promise.race([
          runPromise.catch(() => undefined),
          new Promise<void>((resolve) => {
            fallbackTimer = setTimeout(resolve, 500);
          }),
        ]);

        if (fallbackTimer !== undefined) {
          clearTimeout(fallbackTimer);
        }

        if (childPid === undefined && existsSync(markerPath)) {
          const rawPid = readFileSync(markerPath, "utf8").trim();

          if (/^\d+$/.test(rawPid)) {
            childPid = Number.parseInt(rawPid, 10);
          }
        }

        if (childPid !== undefined) {
          try {
            process.kill(childPid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }

        await awaitWithin(
          runPromise.catch(() => undefined),
          2_000,
          "fake tsc cleanup",
        ).catch(() => undefined);
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it("reports a real child spawn error event as a project failure", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "mrstreamer-typecheck-enoent-"));

    try {
      const missingCwd = join(scratch, "does-not-exist");
      const stderrChunks: string[] = [];

      const summary = await runTypecheck({
        projects: ["missing-cwd-project"],
        concurrency: 1,
        runner: createTscRunner({ cwd: missingCwd, tscBin: resolveTscBin() }),
        signalTarget: new FakeSignalTarget(),
        writeStderr: (chunk) => {
          stderrChunks.push(chunk);
        },
      });

      expect(summary.exitCode).toBe(1);
      expect(summary.failed).toHaveLength(1);
      expect(summary.failed[0]?.error).toBeInstanceOf(Error);
      expect(stderrChunks.join("")).toContain(
        "[typecheck] missing-cwd-project failed (spawn error:",
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
