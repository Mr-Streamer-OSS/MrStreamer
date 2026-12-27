import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * TypeScript projects checked by `pnpm typecheck`, ordered longest-first (LPT scheduling)
 * so the heaviest projects start immediately and minimize tail latency.
 */
export const TYPECHECK_PROJECTS = [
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
] as const;

/** Environment variable that overrides the default bounded concurrency with a positive integer. */
export const TYPECHECK_JOBS_ENV = "MR_STREAMER_TYPECHECK_JOBS";

const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM"] as const;

/** Process termination signals forwarded to active `tsc` child processes. */
export type ForwardedSignal = (typeof FORWARDED_SIGNALS)[number];

const SIGNAL_EXIT_CODES: Readonly<Record<ForwardedSignal, number>> = {
  SIGINT: 130,
  SIGTERM: 143,
};

const defaultRepoRoot = resolve(import.meta.dirname, "..");
const requireFromHere = createRequire(import.meta.url);

/** Raw result returned by running typechecking for a single project. */
export interface ProjectRunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error | undefined;
}

/** Cancellation state passed into each project runner invocation. */
interface ProjectRunContext {
  readonly signal: AbortSignal;
  readonly getTerminationSignal: () => ForwardedSignal | null;
}

/** Executes typechecking for one project path. */
export type ProjectRunner = (
  project: string,
  context: ProjectRunContext,
) => Promise<ProjectRunResult>;

/** Evaluated outcome for a single project after checking exit status, signal, and spawn errors. */
interface ProjectOutcome extends ProjectRunResult {
  readonly project: string;
  readonly ok: boolean;
}

/** Minimal signal emitter interface for registering and removing `SIGINT`/`SIGTERM` handlers. */
export interface SignalTarget {
  on(signal: ForwardedSignal, listener: () => void): void;
  off(signal: ForwardedSignal, listener: () => void): void;
}

/** Environment subset inspected for concurrency overrides. */
interface TypecheckEnv {
  readonly MR_STREAMER_TYPECHECK_JOBS?: string | undefined;
}

/** Options accepted by `resolveConcurrency`. */
interface ResolveConcurrencyOptions {
  readonly cpus?: number | undefined;
  readonly concurrency?: number | undefined;
  readonly env?: TypecheckEnv | undefined;
}

/** Options accepted by `createTscRunner`. */
interface TscRunnerOptions {
  readonly cwd?: string | undefined;
  readonly tscBin?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly onSpawn?: ((pid: number) => void) | undefined;
}

/** Options accepted by `runTypecheck`. */
interface RunTypecheckOptions {
  readonly projects?: readonly string[] | undefined;
  readonly concurrency?: number | undefined;
  readonly cpus?: number | undefined;
  readonly cwd?: string | undefined;
  readonly tscBin?: string | undefined;
  readonly env?: TypecheckEnv | undefined;
  readonly runner?: ProjectRunner | undefined;
  readonly signalTarget?: SignalTarget | undefined;
  readonly writeStderr?: ((chunk: string) => void) | undefined;
}

/** Aggregate result returned by `runTypecheck`. */
interface TypecheckSummary {
  readonly exitCode: number;
  readonly concurrency: number;
  readonly interruptedBy: ForwardedSignal | null;
  readonly results: readonly ProjectOutcome[];
  readonly failed: readonly ProjectOutcome[];
}

/**
 * Default bounded concurrency for parallel `tsc` runs based on available logical CPUs:
 * `1` for `<= 4` CPUs (TypeScript 7 already saturates 4 cores on a single project),
 * `2` for `<= 6` CPUs, and `4` otherwise.
 */
export function defaultConcurrency(cpus: number = availableParallelism()): number {
  if (cpus <= 4) {
    return 1;
  }

  if (cpus <= 6) {
    return 2;
  }

  return 4;
}

/** Parses a positive base-10 integer string, returning `undefined` for empty or invalid values. */
function parsePositiveInteger(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }

  const trimmed = raw.trim();

  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }

  const parsed = Number.parseInt(trimmed, 10);

  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return undefined;
  }

  return parsed;
}

/**
 * Computes the effective concurrency for `projectCount` projects, honoring an explicit
 * `concurrency` option or `MR_STREAMER_TYPECHECK_JOBS` when set to a positive integer and
 * clamping the result to `[1, projectCount]`.
 */
export function resolveConcurrency(
  projectCount: number,
  options: ResolveConcurrencyOptions = {},
): number {
  if (projectCount <= 0) {
    return 0;
  }

  const explicit =
    options.concurrency !== undefined &&
    Number.isFinite(options.concurrency) &&
    options.concurrency >= 1
      ? Math.trunc(options.concurrency)
      : undefined;

  const fromEnv = parsePositiveInteger(options.env?.[TYPECHECK_JOBS_ENV]);
  const requested = explicit ?? fromEnv ?? defaultConcurrency(options.cpus);

  return Math.max(1, Math.min(projectCount, requested));
}

/**
 * Resolves TypeScript's CLI entrypoint via `typescript/package.json` so it can be launched
 * directly with `process.execPath` across Linux, macOS, and Windows without relying on shell
 * execution or `.bin/tsc` shims.
 */
export function resolveTscBin(): string {
  const packageJsonPath = requireFromHere.resolve("typescript/package.json");

  return join(dirname(packageJsonPath), "bin", "tsc");
}

/**
 * Terminates a running `tsc` child process immediately on abort. TypeScript 7's native `tsc`
 * ignores `SIGINT`/`SIGTERM`, and every invocation runs with `--noEmit`, so force termination
 * is safe and avoids lingering children on POSIX and Windows.
 */
function terminateChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || child.killed) {
    return;
  }

  if (process.platform === "win32") {
    if (child.pid !== undefined) {
      try {
        execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });

        return;
      } catch {
        // Fall through to child.kill() if taskkill fails or the child already exited.
      }
    }

    try {
      child.kill();
    } catch {
      // The child exited before kill() ran; close will settle it.
    }

    return;
  }

  try {
    child.kill("SIGKILL");
  } catch {
    // The child exited between the status check and kill(); close will settle it.
  }
}

/**
 * Builds the default project runner that spawns `process.execPath` with
 * `[tscBin, "--noEmit", "-p", project]`, buffers stdout/stderr per project, and terminates
 * active child processes on abort.
 */
export function createTscRunner(options: TscRunnerOptions = {}): ProjectRunner {
  const cwd = options.cwd ?? defaultRepoRoot;
  const tscBin = options.tscBin ?? resolveTscBin();
  const env = options.env ?? process.env;
  const { onSpawn } = options;

  return (project, context) => {
    if (context.signal.aborted) {
      return Promise.resolve({
        exitCode: null,
        signal: context.getTerminationSignal() ?? "SIGTERM",
        stdout: "",
        stderr: "",
      });
    }

    return new Promise<ProjectRunResult>((resolveResult) => {
      const child = spawn(process.execPath, [tscBin, "--noEmit", "-p", project], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });

      if (child.pid !== undefined) {
        onSpawn?.(child.pid);
      }

      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      let settled = false;

      const onAbort = (): void => {
        terminateChild(child);
      };

      const finish = (result: ProjectRunResult): void => {
        if (settled) {
          return;
        }

        settled = true;
        context.signal.removeEventListener("abort", onAbort);
        resolveResult(result);
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutChunks.push(chunk);
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrChunks.push(chunk);
      });

      child.once("error", (error) => {
        finish({
          exitCode: null,
          signal: null,
          stdout: stdoutChunks.join(""),
          stderr: stderrChunks.join(""),
          error,
        });
      });

      child.once("close", (exitCode, signal) => {
        finish({
          exitCode,
          signal,
          stdout: stdoutChunks.join(""),
          stderr: stderrChunks.join(""),
        });
      });

      context.signal.addEventListener("abort", onAbort, { once: true });

      if (context.signal.aborted) {
        onAbort();
      }
    });
  };
}

function isSuccess(result: ProjectRunResult): boolean {
  return result.exitCode === 0 && result.signal === null && result.error === undefined;
}

function formatFailureReason(outcome: ProjectOutcome): string {
  if (outcome.error !== undefined) {
    return `spawn error: ${outcome.error.message}`;
  }

  if (outcome.signal !== null) {
    return `terminated by ${outcome.signal}`;
  }

  if (outcome.exitCode !== null) {
    return `exit code ${outcome.exitCode}`;
  }

  return "exited without status";
}

function formatBufferedOutput(outcome: ProjectOutcome): string {
  const parts: string[] = [];

  if (outcome.stdout.trim().length > 0) {
    parts.push(outcome.stdout.trimEnd());
  }

  if (outcome.stderr.trim().length > 0) {
    parts.push(outcome.stderr.trimEnd());
  }

  return parts.join("\n");
}

function formatFailureReport(
  failed: readonly ProjectOutcome[],
  totalCount: number,
  interruptedBy: ForwardedSignal | null,
): string {
  const sections: string[] = [];

  for (const outcome of failed) {
    const header = `[typecheck] ${outcome.project} failed (${formatFailureReason(outcome)})`;
    const output = formatBufferedOutput(outcome);

    if (output.length > 0) {
      sections.push(`${header}\n${output}`);
    } else {
      sections.push(header);
    }
  }

  if (interruptedBy !== null) {
    sections.push(`[typecheck] Interrupted by ${interruptedBy}.`);
  }

  if (failed.length > 0) {
    const failedProjects = failed.map((outcome) => outcome.project).join(", ");
    const noun = totalCount === 1 ? "project" : "projects";

    sections.push(`[typecheck] ${failed.length}/${totalCount} ${noun} failed: ${failedProjects}`);
  }

  return sections.length > 0 ? `${sections.join("\n\n")}\n` : "";
}

async function executeProject(
  runner: ProjectRunner,
  project: string,
  context: ProjectRunContext,
): Promise<ProjectRunResult> {
  try {
    return await runner(project, context);
  } catch (cause) {
    return {
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      error: cause instanceof Error ? cause : new Error(String(cause)),
    };
  }
}

/**
 * Runs TypeScript typechecking across all configured projects with bounded concurrency,
 * buffering output per project, running all projects to completion on failure, and terminating
 * active children when `SIGINT`/`SIGTERM` arrives.
 */
export async function runTypecheck(options: RunTypecheckOptions = {}): Promise<TypecheckSummary> {
  const projects = options.projects ?? TYPECHECK_PROJECTS;

  if (projects.length === 0) {
    return {
      exitCode: 0,
      concurrency: 0,
      interruptedBy: null,
      results: [],
      failed: [],
    };
  }

  const env = options.env ?? process.env;

  const concurrency = resolveConcurrency(projects.length, {
    cpus: options.cpus,
    concurrency: options.concurrency,
    env,
  });

  const runner =
    options.runner ??
    createTscRunner({
      cwd: options.cwd,
      tscBin: options.tscBin,
    });

  const signalTarget = options.signalTarget ?? process;

  const writeStderr =
    options.writeStderr ??
    ((chunk: string): void => {
      process.stderr.write(chunk);
    });

  const rawJobs = env[TYPECHECK_JOBS_ENV];

  if (
    options.concurrency === undefined &&
    rawJobs !== undefined &&
    rawJobs.trim().length > 0 &&
    parsePositiveInteger(rawJobs) === undefined
  ) {
    writeStderr(
      `[typecheck] Ignoring invalid ${TYPECHECK_JOBS_ENV}=${JSON.stringify(rawJobs)}; using default concurrency (${concurrency}).\n`,
    );
  }

  const abortController = new AbortController();
  let interruptedBy: ForwardedSignal | null = null;

  const handleSignal = (signal: ForwardedSignal): void => {
    if (interruptedBy === null) {
      interruptedBy = signal;
    }

    if (!abortController.signal.aborted) {
      abortController.abort();
    }
  };

  const onSigint = (): void => {
    handleSignal("SIGINT");
  };

  const onSigterm = (): void => {
    handleSignal("SIGTERM");
  };

  signalTarget.on("SIGINT", onSigint);
  signalTarget.on("SIGTERM", onSigterm);

  const context: ProjectRunContext = {
    signal: abortController.signal,
    getTerminationSignal: () => interruptedBy,
  };

  const outcomesByIndex: (ProjectOutcome | undefined)[] = Array.from({
    length: projects.length,
  });

  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (!abortController.signal.aborted) {
      const index = nextIndex;

      if (index >= projects.length) {
        return;
      }

      nextIndex += 1;
      const project = projects[index];

      if (project === undefined) {
        return;
      }

      const result = await executeProject(runner, project, context);

      outcomesByIndex[index] = {
        project,
        ok: isSuccess(result),
        ...result,
      };
    }
  };

  try {
    const workers = Array.from({ length: concurrency }, () => runWorker());

    await Promise.all(workers);
  } finally {
    signalTarget.off("SIGINT", onSigint);
    signalTarget.off("SIGTERM", onSigterm);
  }

  const results: ProjectOutcome[] = [];
  const failed: ProjectOutcome[] = [];

  for (const outcome of outcomesByIndex) {
    if (outcome === undefined) {
      continue;
    }

    results.push(outcome);

    if (!outcome.ok) {
      failed.push(outcome);
    }
  }

  const report = formatFailureReport(failed, projects.length, interruptedBy);

  if (report.length > 0) {
    writeStderr(report);
  }

  const exitCode =
    interruptedBy !== null ? SIGNAL_EXIT_CODES[interruptedBy] : failed.length > 0 ? 1 : 0;

  return {
    exitCode,
    concurrency,
    interruptedBy,
    results,
    failed,
  };
}

function isEntrypoint(argv1: string | undefined = process.argv[1]): boolean {
  if (argv1 === undefined || argv1.length === 0) {
    return false;
  }

  const modulePath = fileURLToPath(import.meta.url);

  try {
    return realpathSync(argv1) === realpathSync(modulePath);
  } catch {
    return resolve(argv1) === resolve(modulePath);
  }
}

if (isEntrypoint()) {
  const summary = await runTypecheck();

  process.exitCode = summary.exitCode;
}
