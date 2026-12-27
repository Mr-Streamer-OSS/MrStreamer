// Runs the repository's static checks side by side, longest first:
//
//   pnpm check
//
// Each check is the command package.json gives its script, the same one CI runs on its own, so its
// flags live there alone. Every check runs to the end, its output held back until then so two never
// mix, and the last line names the ones that failed. MR_STREAMER_CHECK_JOBS sets how many run at once.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { availableParallelism, constants } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type } from "arktype";

const ROOT = resolve(import.meta.dirname, "..");
const CHECK_JOBS = "MR_STREAMER_CHECK_JOBS";
const TYPECHECK_JOBS = "MR_STREAMER_TYPECHECK_JOBS";
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** How long an interrupted check has to stop by itself. TypeScript's native tsc never does. */
const GRACE_MS = 1_000;

export interface Check {
  readonly name: string;
  /** The command line, as package.json has it. */
  readonly command: string;
}

/** How one check's process ended. */
export interface CheckResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Why the process could not start. */
  readonly error?: Error;
}

interface ExecuteOptions {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  /** Aborted, with the signal's name as its reason, when the run is interrupted. */
  readonly interrupted: AbortSignal;
}

interface RunOptions {
  readonly root?: string;
  readonly checks?: readonly Check[];
  readonly cpus?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly execute?: (check: Check, options: ExecuteOptions) => Promise<CheckResult>;
  readonly signals?: Pick<NodeJS.EventEmitter, "on" | "off">;
  readonly write?: (text: string) => void;
}

const MANIFEST = type({ scripts: { "[string]": "string" } });

/** A package's commands by name. One given as a lone path is the package's own, kept under "". */
const PACKAGE_BIN = type({
  bin: type("string")
    .pipe((file): Record<string, string> => ({ "": file }))
    .or({ "[string]": "string" }),
});

/** The checks in the order they start: longest first, so none is left running alone at the end. */
export function loadChecks(root = ROOT): Check[] {
  const { scripts } = MANIFEST.assert(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));

  const checks = ["typecheck", "fmt:check", "lint", "knip", "actionlint"].map((name) => {
    const command = scripts[name];

    if (!command) throw new Error(`package.json has no "${name}" script.`);

    return { name, command };
  });

  return [...checks, { name: "docs-references", command: "node scripts/docs-references.ts" }];
}

/** How many checks run at once. Several use more than one core themselves. */
export function defaultConcurrency(cpus = availableParallelism()): number {
  if (cpus <= 4) return 2;

  return cpus <= 6 ? 3 : 4;
}

/** The JavaScript file package `name` installs as its command of that name, if it has one. */
function packageScript(name: string, root: string): string | null {
  // Read by path, because a package's exports may leave its package.json out.
  const folder = join(root, "node_modules", name);

  try {
    const { bin } = PACKAGE_BIN.assert(
      JSON.parse(readFileSync(join(folder, "package.json"), "utf8")),
    );

    const file = bin[name] ?? bin[""];

    if (!file) return null;
    const script = join(folder, file);

    return /^#!.*\bnode\b/.test(readFileSync(script, "utf8")) ? script : null;
  } catch {
    // The shell then looks for the command and reports it when it isn't there.
    return null;
  }
}

/**
 * What to spawn for `command`: Node itself for a plain `node` or package command, and the shell for
 * anything with operators, quotes or variables, or a tool that isn't JavaScript.
 */
export function resolveCommand(
  command: string,
  root = ROOT,
): { file: string; args: string[]; shell: boolean } {
  const [tool = "", ...args] = command.trim().split(/\s+/);

  if (/^[\w@%+=:,./\s-]+$/.test(command)) {
    if (tool === "node") return { file: process.execPath, args, shell: false };
    const script = /^[\w-]+$/.test(tool) ? packageScript(tool, root) : null;

    if (script) return { file: process.execPath, args: [script, ...args], shell: false };
  }

  return { file: command, args: [], shell: true };
}

/** `env` with the installed tools first on PATH, as pnpm has it for a script. */
function withTools(env: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  // Windows spells it Path, and a copied environment is no longer case-insensitive.
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const tools = join(root, "node_modules/.bin");

  return { ...env, [key]: env[key] ? `${tools}${delimiter}${env[key]}` : tools };
}

/** Signals the check's process and everything it started. */
function stop(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;

  if (process.platform === "win32") {
    const { status } = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
    });

    if (status !== 0) child.kill();

    return;
  }

  try {
    process.kill(-child.pid, signal);
  } catch {
    // The whole group has already ended.
  }
}

/**
 * Kills what an interrupted check left running after its own process ended, and waits until it is
 * gone. On Windows taskkill already ended the whole tree.
 */
async function stopRemaining({ pid }: ChildProcess): Promise<void> {
  if (pid === undefined || process.platform === "win32") return;
  const deadline = performance.now() + GRACE_MS;

  try {
    // Signalling the group throws once nobody is left in it.
    while (performance.now() < deadline) {
      process.kill(-pid, "SIGKILL");
      await sleep(10);
    }
  } catch {
    // The whole group has ended.
  }
}

function executeCheck(
  check: Check,
  { root, env, interrupted }: ExecuteOptions,
): Promise<CheckResult> {
  return new Promise((settle) => {
    const { file, args, shell } = resolveCommand(check.command, root);

    const child = spawn(file, args, {
      cwd: root,
      env: withTools(env, root),
      shell,
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group on POSIX, so stopping it also reaches what it started.
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let kill: NodeJS.Timeout | undefined;

    const onInterrupt = () => {
      stop(child, interrupted.reason);
      kill = setTimeout(() => stop(child, "SIGKILL"), GRACE_MS);
    };

    const finish = (result: Pick<CheckResult, "exitCode" | "signal" | "error">) => {
      interrupted.removeEventListener("abort", onInterrupt);
      clearTimeout(kill);
      settle({ ...result, stdout, stderr });
    };

    child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
    child.on("error", (error) => {
      // A process that did start still ends with "close".
      if (child.pid === undefined) finish({ exitCode: null, signal: null, error });
    });
    child.on("close", async (exitCode, signal) => {
      if (interrupted.aborted) await stopRemaining(child);
      finish({ exitCode, signal });
    });
    interrupted.addEventListener("abort", onInterrupt, { once: true });
  });
}

/** Why the check failed, or null when it passed. */
function failure({ exitCode, signal, error }: CheckResult): string | null {
  if (error) return `could not start: ${error.message}`;

  if (signal) return `ended by ${signal}`;

  return exitCode === 0 ? null : `exit code ${exitCode}`;
}

/** Runs every check and returns the exit code: 0, 1 when any failed, or 128 plus the signal. */
export async function runCheck({
  root = ROOT,
  checks = loadChecks(root),
  cpus = availableParallelism(),
  env = process.env,
  execute = executeCheck,
  signals = process,
  write = (text) => void process.stderr.write(text),
}: RunOptions = {}): Promise<number> {
  const requested = env[CHECK_JOBS]?.trim() ?? "";
  const valid = /^0*[1-9]\d*$/.test(requested);
  const jobs = Math.min(checks.length, valid ? Number(requested) : defaultConcurrency(cpus));

  if (requested && !valid) {
    write(
      `[check] Ignoring ${CHECK_JOBS}=${JSON.stringify(requested)}; running ${jobs} at once.\n`,
    );
  }

  // Typecheck runs several compilers itself, sized for a machine it has to itself.
  const typecheckEnv = env[TYPECHECK_JOBS]?.trim()
    ? env
    : { ...env, [TYPECHECK_JOBS]: cpus <= 6 ? "1" : "2" };

  const interruption = new AbortController();
  const interrupted = interruption.signal;
  const failed = new Set<Check>();
  const queue = [...checks];

  const work = async () => {
    for (let check = queue.shift(); check; check = queue.shift()) {
      const started = performance.now();

      const result = await execute(check, {
        root,
        env: check.name === "typecheck" ? typecheckEnv : env,
        interrupted,
      }).catch((cause: unknown): CheckResult => {
        const error = cause instanceof Error ? cause : new Error(String(cause));

        return { exitCode: null, signal: null, stdout: "", stderr: "", error };
      });

      // What an interrupted check had to say is about being stopped, not about the code.
      if (interrupted.aborted) return;
      const reason = failure(result);
      const seconds = `${((performance.now() - started) / 1000).toFixed(1)}s`;
      // A check that passes can still warn on stderr; its stdout only says that it passed.
      const output = reason ? [result.stdout, result.stderr] : [result.stderr];

      if (reason) failed.add(check);
      write(
        [
          `[check] ${check.name} ${reason ? `failed (${reason})` : "passed"} in ${seconds}`,
          ...output.map((text) => text.trimEnd()).filter(Boolean),
          "",
        ].join("\n"),
      );
    }
  };

  const listeners = SIGNALS.map((signal) => {
    const listener = () => {
      queue.length = 0;
      interruption.abort(signal);
    };

    signals.on(signal, listener);

    return { signal, listener };
  });

  try {
    await Promise.all(Array.from({ length: jobs }, work));
  } finally {
    for (const { signal, listener } of listeners) signals.off(signal, listener);
  }

  if (failed.size) {
    const names = checks.filter((check) => failed.has(check)).map(({ name }) => name);

    write(`[check] ${failed.size} of ${checks.length} checks failed: ${names.join(", ")}\n`);
  }

  const signal = SIGNALS.find((name) => name === interrupted.reason);

  if (signal) {
    write(`[check] Interrupted by ${signal}.\n`);

    return 128 + constants.signals[signal];
  }

  return failed.size ? 1 : 0;
}

/** Whether Node was started with this file, rather than importing it. */
function isEntrypoint(): boolean {
  // Not import.meta.main, which Node 24.0 and 24.1 don't have.
  const started = process.argv[1];
  const here = fileURLToPath(import.meta.url);

  if (!started) return false;

  try {
    // Either can be a link, depending on Node's --preserve-symlinks-main.
    return realpathSync(started) === realpathSync(here);
  } catch {
    // With `node -e` the first argument needn't be a file.
    return resolve(started) === resolve(here);
  }
}

if (isEntrypoint()) process.exitCode = await runCheck();
