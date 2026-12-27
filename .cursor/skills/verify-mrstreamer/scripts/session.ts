import { JsonValue } from "../../../../packages/contracts/src/json-value.ts";
import type { Json, JsonObject } from "../../../../packages/contracts/src/json.ts";
import { isCallable } from "../../../../packages/contracts/src/callable.ts";
import { type as arkType } from "arktype";
// Shared ownership and process cleanup for the desktop and website verification helpers.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Page } from "../../../../apps/desktop/test/e2e/app.ts";

/** Aggregate runs assign an empty evidence directory to each child; standalone runs stay unique. */
export async function evidenceDirectory(root: string, prefix: string) {
  const assigned = process.env["MR_STREAMER_VERIFICATION_OUTPUT"];

  if (assigned) {
    await mkdir(assigned, { recursive: true });

    return assigned;
  }

  await mkdir(root, { recursive: true });

  return mkdtemp(join(root, prefix));
}

/** Exercise the real scenario's failure/finally path, never turn a failed result into a pass. */
export function injectedFailure(scenario: string) {
  if (process.env["MR_STREAMER_VERIFICATION_FAIL"] === scenario)
    throw new Error(`Intentionally failed required scenario: ${scenario}`);
}

/**
 * This checkout's Electron executable. An install from pnpm's store can leave the package without
 * its download (no `path.txt` or `dist`), so that fails with the command that downloads it.
 */
export async function electronExecutable() {
  const desktop = fileURLToPath(new URL("../../../../apps/desktop/", import.meta.url));
  const require = createRequire(join(desktop, "package.json"));
  const directory = dirname(require.resolve("electron/package.json"));

  try {
    const binary = (await readFile(join(directory, "path.txt"), "utf8")).trim();
    const executable = join(directory, "dist", binary);
    await access(executable);

    return executable;
  } catch (error) {
    throw new Error(
      `Electron's binary is not downloaded in ${directory}. Run: node ${join(directory, "install.js")}`,
      { cause: error },
    );
  }
}

/** Ask the OS for an unused loopback port. Ownership is checked again against Electron's arguments. */
export async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  if (!address || arkType.keywords.string.root.allows(address))
    throw new Error("No loopback port allocated.");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );

  return address.port;
}

export function record(value: unknown): value is JsonObject {
  return (
    JsonValue.allows(value) &&
    arkType.keywords.object.root.allows(value) &&
    !isCallable(value) &&
    !Array.isArray(value)
  );
}

/** Whether `child` was never started or has already exited. */
export function hasExited(child: ChildProcess | undefined): boolean {
  return !child || child.exitCode !== null || child.signalCode !== null;
}

/** Spawns detached child processes and appends their stdout, stderr and spawn errors to `logs`. */
export function launch(logs: string[], env: Record<string, string | undefined>) {
  return (
    binary: string,
    args: readonly string[],
    cwd: string,
    extra: Record<string, string> = {},
  ) => {
    const child = spawn(binary, args, {
      cwd,
      env: { ...env, ...extra },
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.on("error", (error) => {
      logs.push(String(error));
    });

    for (const stream of [child.stdout, child.stderr])
      stream?.on("data", (chunk: Buffer) => logs.push(chunk.toString()));

    return child;
  };
}

/** Starts Vite preview for `marketing` bound strictly to `127.0.0.1:port`. */
export function startPreview(
  run: ReturnType<typeof launch>,
  marketing: string,
  port: number,
): ChildProcess {
  return run(
    process.execPath,
    [
      join(marketing, "node_modules/vite/bin/vite.js"),
      "preview",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--strictPort",
    ],
    marketing,
  );
}

/** Wraps `page`'s CDP send so protocol errors throw and aborts stop before sending. */
export function cdpSend(page: () => Page, signal?: AbortSignal) {
  return async (method: string, params: Record<string, Json | undefined> = {}) => {
    signal?.throwIfAborted();
    const reply = await page().send(method, params);

    if (reply.error) throw new Error(`${method}: ${JSON.stringify(reply.error)}`);

    return reply.result;
  };
}

/** Verifies the CDP browser's command line contains every expected ownership argument. */
export async function assertOwnedBrowser(
  send: ReturnType<typeof cdpSend>,
  expectedArgs: readonly string[],
  message = "CDP belongs to another browser.",
): Promise<void> {
  const identity = await send("Browser.getBrowserCommandLine");
  const args = record(identity) ? identity["arguments"] : undefined;

  if (!Array.isArray(args) || !expectedArgs.every((arg) => args.includes(arg)))
    throw new Error(message);
}

/** Saves `failure.png` into `dir` when `page` can still capture one. */
export async function saveFailureShot(page: Page | undefined, dir: string): Promise<void> {
  const shot = await page?.send("Page.captureScreenshot", { format: "png" }).catch(() => undefined);

  if (record(shot?.result) && arkType.keywords.string.root.allows(shot.result["data"]))
    await writeFile(join(dir, "failure.png"), Buffer.from(shot.result["data"], "base64"));
}

/** Captures `<name>.png` and `<name>.ax.json` into `evidence`, optionally waiting for paint. */
export async function capturePage(
  page: Page,
  evidence: string,
  name: string,
  options: {
    readonly settle?: boolean;
    readonly pauseMs?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<void> {
  if (options.settle !== false)
    await page.evaluate(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    );

  if (options.pauseMs) await delay(options.pauseMs, undefined, { signal: options.signal });
  const send = cdpSend(() => page, options.signal);
  const shot = await send("Page.captureScreenshot", { format: "png" });

  if (!record(shot) || !arkType.keywords.string.root.allows(shot["data"]))
    throw new Error("No screenshot returned.");
  await writeFile(join(evidence, `${name}.png`), Buffer.from(shot["data"], "base64"));
  const tree = await send("Accessibility.getFullAXTree");
  await writeFile(join(evidence, `${name}.ax.json`), JSON.stringify(tree, null, 2));
}

/** Environment with ambient test overrides and locale variables removed for an owned app run. */
export function appEnvironment(
  exclude: readonly string[] = [],
): Record<string, string | undefined> {
  const skipped = new Set(exclude);

  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !name.startsWith("MR_STREAMER_") &&
        name !== "ELECTRON_RUN_AS_NODE" &&
        !skipped.has(name) &&
        !/^(LANGUAGE|LANG|LC_ALL|LC_MESSAGES)$/.test(name),
    ),
  );
}

/** Collects cleanup step errors without letting one failure skip the rest. */
export function createCleaner() {
  const errors: string[] = [];

  const clean = async (operation: () => Promise<void>) => {
    try {
      await operation();
    } catch (error) {
      errors.push(String(error));
    }
  };

  return { clean, errors };
}

/** Summarizes app exit, profile removal and collected cleanup errors for proof.json. */
export async function cleanupVerdict(
  app: ChildProcess | undefined,
  profile: string | undefined,
  errors: readonly string[],
) {
  return {
    fixturesClosed: errors.length === 0,
    appExited: hasExited(app),
    profileRemoved: profile
      ? await access(profile).then(
          () => false,
          () => true,
        )
      : true,
    errors,
  };
}

/** Runs every cleanup at once and returns each error, so one failure never hides another. */
export async function cleanUp(tasks: readonly (() => Promise<void>)[]): Promise<string[]> {
  const results = await Promise.allSettled(tasks.map(async (task) => task()));

  return results.flatMap((result) => (result.status === "rejected" ? [String(result.reason)] : []));
}

/** Stops owned website browser/server processes, closes `page` and removes `scratch` when safe. */
export async function teardownWebsite(options: {
  readonly browser: ChildProcess | undefined;
  readonly server: ChildProcess | undefined;
  readonly page: Page | undefined;
  readonly scratch: string;
  readonly closeExtra?: () => void;
}) {
  const { browser, server, page, scratch, closeExtra } = options;

  const errors = await cleanUp([
    async () => {
      if (browser) await stop(browser, page);
    },
    async () => {
      if (server) await stop(server, undefined);
    },
  ]);

  page?.close();
  closeExtra?.();

  if (hasExited(browser) && hasExited(server))
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 }).catch((error) =>
      errors.push(String(error)),
    );

  return {
    browserExited: hasExited(browser),
    serverExited: hasExited(server),
    scratchRemoved: await access(scratch).then(
      () => false,
      () => true,
    ),
    errors,
  };
}

/** Graceful quit first; escalation targets only the app or process group this run created. */
export async function stop(app: ChildProcess, page: Page | undefined) {
  if (hasExited(app)) return;

  if (page) await page.send("Browser.close").catch(() => undefined);
  else app.kill("SIGTERM");

  for (let i = 0; i < 40 && !hasExited(app); i++) await delay(100);

  if (!hasExited(app) && app.pid) {
    if (process.platform === "win32")
      execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"]);
    else process.kill(-app.pid, "SIGKILL");

    for (let i = 0; i < 30 && !hasExited(app); i++) await delay(100);
  }

  if (!hasExited(app))
    throw new Error("Owned app did not exit; profile is retained for safe recovery.");
}
