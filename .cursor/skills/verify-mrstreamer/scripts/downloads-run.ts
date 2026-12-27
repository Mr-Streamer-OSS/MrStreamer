import type { Observations } from "./language.ts";
import type { Json } from "../../../../packages/contracts/src/json.ts";
import type { preflight } from "./control.ts";
// The owned run the downloads scenarios of `pnpm verify:desktop` share: one profile, the fake
// provider, TMDB and a picture server, starts of the built app checked to be this run's, window
// driving, the failure screenshot, cleanup in order and `proof.json`. Each scenario keeps its own
// steps, observations and limits.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { connect, type Page } from "../../../../apps/desktop/test/e2e/app.ts";
import {
  startFakeProvider,
  type FakeProvider,
} from "../../../../apps/desktop/test/fake-provider.ts";
import { startFakeTmdb, type FakeTmdb } from "../../../../apps/desktop/test/fake-tmdb.ts";
import { SOURCE_LOCALE, type Locale } from "../../../../packages/contracts/src/language.ts";
import { t } from "../../../../packages/core/src/i18n.ts";
import { defined } from "../../../../packages/core/src/defined.ts";
import { byText, openRow } from "./helpers.ts";
import {
  appEnvironment,
  capturePage,
  cleanupVerdict,
  createCleaner,
  evidenceDirectory,
  freePort,
  hasExited,
  record,
  saveFailureShot,
  stop,
} from "./session.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const desktop = join(root, "apps/desktop");
const hook = fileURLToPath(new URL("./network-hook.cjs", import.meta.url));

/** One connection a main process made, as network-hook.cjs wrote it. */
export interface Connection {
  readonly at: number;
  readonly kind: "tcp" | "udp" | "ipc" | "artwork";
  readonly host?: string;
  readonly port?: number;
  readonly path?: string;
}

/** Non-IPC main connections and nonlocal window requests between two observed moments. */
export interface NetworkObservation {
  readonly main: Connection[];
  readonly window: { at: number; url: string }[];
  readonly windowRequests: number;
}

/** Which build a start runs: this checkout's, or an earlier one's packaged executable. */
export type Build =
  { readonly kind: "candidate" } | { readonly kind: "previous"; readonly executable: string };

/** What a start was, as checked; each scenario writes it into `observed.starts` its own way. */
export interface Started {
  readonly label: string;
  readonly which: Build;
  readonly executable: string;
  readonly pid: number | undefined;
  readonly port: number;
  readonly profile: string;
  readonly url: string;
}

/** A download as main lists it to the window: read as an observation, never changed. */
export interface ListedDownload {
  readonly id: string;
  readonly name: string;
  readonly status: { readonly kind: string; readonly received?: number };
  readonly subscription: { readonly id: string } | null;
  readonly progress: { readonly position: number; readonly duration: number } | null;
  readonly posterUrl: string | null;
  readonly title: { readonly kind: "movie" | "episode"; readonly id: string };
  readonly series?: string | null;
}

export const labelled = (label: string) =>
  `document.querySelector(${JSON.stringify(`[aria-label="${label}"]`)})`;

export const row = (id: string) => `document.querySelector('[data-download="${id}"]')`;

export const inRow = (id: string, words: string) => byText("button", words, row(id));

export function now(): string {
  return new Date().toISOString();
}

/** Answers every path with a picture of its own colour, as an artwork CDN would. */
export async function pictureServer(): Promise<Server> {
  const server = createServer((request, response) => {
    const [r, g, b] = createHash("sha256")
      .update(request.url ?? "/")
      .digest();

    response
      .writeHead(200, { "Content-Type": "image/png" })
      .end(solidPng(300, 450, [r! / 2 + 40, g! / 2 + 40, b! / 2 + 40]));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return server;
}

/** A PNG of one colour. */
function solidPng(width: number, height: number, rgb: readonly number[]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));

    return Buffer.concat([length, body, crc]);
  };

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const line = Buffer.alloc(1 + width * 3);

  for (let x = 0; x < width; x++) line.set(rgb.map(Math.round), 1 + x * 3);
  const pixels = Buffer.concat(Array.from({ length: height }, () => line));

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Connects the fake provider through the Connect form and waits for the app header. */
export async function connectFixture(d: BaseDriver, url: string): Promise<void> {
  await d.wait(() =>
    d.page.evaluate<boolean>("document.querySelectorAll('form input').length >= 3"),
  );

  for (const [index, value] of [url, "demo", "demo"].entries()) {
    await d.click(
      `Fill Connect field ${index + 1}`,
      `document.querySelectorAll('form input')[${index}]`,
    );
    await d.page.send("Input.insertText", { text: value });
  }

  await d.click("Submit Connect", "document.querySelector('form button[type=submit]')");
  await d.wait(() => d.exists("document.querySelector('header')"));
}

/** Opens the Downloads page from the top bar and waits for its heading. */
export async function openDownloads(d: BaseDriver): Promise<void> {
  await d.click("Open Downloads", byText("header button", t("Downloads")));
  await d.wait(() =>
    d.exists(`document.querySelector('h1')?.textContent === ${JSON.stringify(t("Downloads"))}`),
  );
}

/** Removes the saved subscription through Settings > Subscriptions and waits for Connect. */
export async function removeSubscription(
  d: BaseDriver,
  beforeConfirm?: () => Promise<void>,
): Promise<void> {
  await d.click("Open Settings", labelled(t("Settings")));
  await d.click("Open Subscriptions", byText("nav button", t("Subscriptions")));
  const subscriptionRow = `[...document.querySelectorAll('li')].find(r => r.querySelector('button')?.textContent.includes(' · '))`;
  await openRow(d, "the subscription", subscriptionRow);
  const [removeBefore, removeAfter] = t("Remove {name}", { name: "\n" }).split("\n");
  await d.click(
    "Ask to remove it",
    `[...(${subscriptionRow})?.querySelectorAll('button') ?? []].find(b => b.textContent.trim().startsWith(${JSON.stringify(removeBefore?.trim() ?? "")}) && b.textContent.trim().endsWith(${JSON.stringify(removeAfter?.trim() ?? "")}))`,
  );
  await beforeConfirm?.();
  await d.click("Confirm removal", byText("button", t("Remove"), subscriptionRow));
  await d.wait(() => d.exists("document.querySelector('form input')"), 30_000);
}

/** What main and the window asked of the network between two moments, but the proxy's own. */
export function during(
  networkLog: string,
  windowRequests: readonly { readonly at: number; readonly url: string }[],
  from: number,
  until: number,
  requestsFrom: number,
): NetworkObservation {
  const local = (url: string) =>
    /^(mrstreamer:|data:|blob:|file:|devtools:|http:\/\/127\.0\.0\.1:\d+\/(title|source)\/)/.test(
      url,
    );

  const main = readLines(networkLog).filter(
    (line) => line.at >= from && line.at <= until && line.kind !== "ipc",
  );

  const seen = windowRequests.slice(requestsFrom).filter((request) => request.at <= until);

  return {
    main,
    window: seen.filter((request) => !local(request.url)),
    windowRequests: seen.length,
  };
}

/** The window driving every downloads scenario uses, with real pointer and key input. */
function baseDriver(
  page: Page,
  style: Style,
  abort: AbortController,
  evidence: string,
  action: (label: string) => void,
) {
  const wait = async (check: () => Promise<boolean>, timeout = 30_000) => {
    const deadline = Date.now() + timeout;

    while (Date.now() < deadline) {
      abort.signal.throwIfAborted();

      if (await check().catch(() => false)) return;
      await delay(150, undefined, { signal: abort.signal });
    }

    throw new Error(`Timed out waiting for ${check.toString()}`);
  };

  const exists = (expression: string) => page.evaluate<boolean>(`!!(${expression})`);

  const capture = (name: string) =>
    capturePage(page, evidence, name, { settle: style !== "single" });

  const click = async (label: string, element: string) => {
    await wait(() => exists(element));

    if (style === "single") action(label);
    await page.evaluate(`${element}.scrollIntoView({ block: "nearest" })`);
    // Pressed only where the pointer reaches it: a closing dialog or search can still cover it.
    // "single" lets outer targets dismiss a dialog through its backdrop.
    await wait(() =>
      page.evaluate<boolean>(`(() => {
        const target = ${element};
        if (!target || target.matches(":disabled")) return false;
        ${style === "single" ? `if (!target.closest('[role="dialog"]')) return true;` : ""}
        const box = target.getBoundingClientRect();
        return box.width > 0 && box.height > 0 &&
          target.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })()`),
    );

    if (style !== "single") action(label);

    const point = await page.evaluate<{ x: number; y: number }>(`(() => {
      const box = ${element}.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    })()`);

    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
      await page.send("Input.dispatchMouseEvent", {
        type,
        ...point,
        button: "left",
        clickCount: 1,
      });
  };

  const key = async (name: string, code: number, modifiers = 0) => {
    action(`Press ${name}`);

    for (const type of ["rawKeyDown", "keyUp"])
      await page.send("Input.dispatchKeyEvent", {
        type,
        key: name,
        code: style === "series" && name.length === 1 ? `Key${name.toUpperCase()}` : name,
        windowsVirtualKeyCode: code,
        ...defined({ modifiers: style === "series" ? modifiers : undefined }),
      });
  };

  /** Enter or Space as a keyboard sends it, with its character, which presses a focused button. */
  const press = async (name: "Enter" | " ") => {
    action(`Press ${name === " " ? "Space" : name}`);

    const which =
      name === " "
        ? { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " }
        : { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };

    await page.send("Input.dispatchKeyEvent", { type: "keyDown", ...which });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...which });
  };

  /** Tab, as the viewer presses it, until `element` has the keyboard. */
  const tabTo = async (label: string, element: string) => {
    for (let tabs = 0; tabs < 150; tabs++) {
      if (await exists(`(${element}) === document.activeElement`)) {
        action(`${label} (${tabs} Tab presses)`);

        return;
      }

      await page.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "Tab",
        code: "Tab",
        windowsVirtualKeyCode: 9,
      });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab" });
    }

    throw new Error(`Tab never reached ${element}`);
  };

  const text = (selector = "body") =>
    page.evaluate<string>(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ""`);

  /** Main's list, read as the window reads it: an observation, never a change. */
  const listed = () =>
    page.evaluate<ListedDownload[]>(
      "window.mrStreamer.invoke('downloads.list').then(r => { if (!r.ok) throw new Error('downloads.list failed: ' + JSON.stringify(r.error)); return r.value.items; })",
    );

  return { page, wait, exists, capture, click, key, press, tabTo, text, listed };
}

export type BaseDriver = ReturnType<typeof baseDriver>;

/**
 * Keeps each scenario's start and input exactly as before: "single" is the downloads scenario's;
 * "builds" can start an earlier build too, and "series" does that with letter keys and modifiers.
 */
type Style = "single" | "builds" | "series";

/** What a scenario's steps are handed: the run's fixtures, profile, records and starts. */
export interface Run<D> {
  readonly profile: string;
  readonly abort: AbortController;
  readonly actions: { action: string; at: string }[];
  readonly observed: Observations;
  readonly networkLog: string;
  readonly windowRequests: { at: number; url: string }[];
  readonly provider: FakeProvider;
  readonly tmdb: FakeTmdb;
  readonly pictures: Server;
  action(label: string): void;
  /** Starts `which` on the run's profile and checks the window is that build's, on that profile. */
  start(label: string, which?: Build): Promise<D>;
  quit(label: string): Promise<void>;
}

/**
 * Runs `steps` as one owned verification run and writes its proof, failing it on any step or
 * cleanup error. Used by `runDownloads`, `runDownloadsQueue` and `runDownloadsSeries`.
 */
export async function ownedRun<D>(
  options: {
    readonly build: Awaited<ReturnType<typeof preflight>>;
    readonly style: Style;
    /** Records the window's requests over CDP into `windowRequests`. */
    readonly watchWindow: boolean;
    readonly prefix: string;
    readonly locale?: Locale;
    readonly observed: Observations;
    readonly pictures: () => Promise<Server>;
    readonly driver: (page: Page, base: BaseDriver) => D;
    readonly describe: (started: Started) => Record<string, Json | undefined>;
    /** Runs first, inside the run, before any fixture starts. */
    readonly prepare?: (observed: Observations) => Promise<void>;
    /** Runs first in cleanup, before the app is stopped. */
    readonly release?: (clean: (operation: () => Promise<void>) => Promise<void>) => Promise<void>;
    readonly proof: Record<string, Json | undefined>;
    readonly limits: readonly string[];
    readonly done: string;
  },
  steps: (run: Run<D>) => Promise<void>,
) {
  const { build, style, observed } = options;
  const system = (options.locale ?? SOURCE_LOCALE).replace("-", "_");
  const evidence = await evidenceDirectory(join(root, ".local/verification"), options.prefix);
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error("Verification interrupted."));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const actions: { action: string; at: string }[] = [];
  const action = (label: string) => actions.push({ action: label, at: now() });
  const log: string[] = [];
  const networkLog = join(evidence, "main-network.jsonl");
  const windowRequests: { at: number; url: string }[] = [];
  let profile: string | undefined;
  let provider: FakeProvider | undefined;
  let tmdb: FakeTmdb | undefined;
  let pictures: Server | undefined;
  /** The started app, owned from spawn on; its page only once CDP answers. */
  let running: { app: ChildProcess; page?: Page } | undefined;
  let failed: unknown;
  const { clean, errors: cleanupErrors } = createCleaner();
  let fixturePorts: number[] = [];

  try {
    await options.prepare?.(observed);
    profile = await mkdtemp(join(tmpdir(), "mrstreamer-verify-"));
    provider = await startFakeProvider({ channels: 20, titles: 10, live: true });
    tmdb = await startFakeTmdb();
    pictures = await options.pictures();
    const picturesUrl = `http://127.0.0.1:${(pictures.address() as AddressInfo).port}`;

    fixturePorts = [provider.url, tmdb.url, picturesUrl].map((url) => Number(new URL(url).port));

    observed["fixturePorts"] = fixturePorts;
    /** Each start's own process, debugging port, profile and renderer, as checked. */
    const starts: Record<string, Json | undefined>[] = [];
    observed["starts"] = starts;
    const owned = { profile, tmdb };

    const start = async (label: string, which: Build = { kind: "candidate" }) => {
      const port = await freePort();
      const env = appEnvironment(["NODE_OPTIONS"]);

      // A packaged build takes no --require: its main's requests are only the fixtures'.
      if (which.kind === "candidate")
        Object.assign(env, {
          NODE_OPTIONS: `--require ${JSON.stringify(hook).slice(1, -1)}`,
          VERIFY_NETWORK_LOG: networkLog,
          VERIFY_IMAGES: picturesUrl,
        });
      const executable = which.kind === "candidate" ? build.executable : which.executable;

      const app = spawn(
        executable,
        [
          `--remote-debugging-port=${port}`,
          "--remote-debugging-address=127.0.0.1",
          `--user-data-dir=${owned.profile}`,
          "--enable-automation",
          "--use-mock-keychain",
          // The window reaches loopback only: no artwork host, whichever build draws it.
          ...(style !== "single"
            ? ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]
            : []),
          ...(process.platform === "linux" ? ["--no-sandbox"] : []),
          ...(which.kind === "candidate" ? [desktop] : []),
        ],
        {
          cwd: root,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...env,
            ...defined({
              MR_STREAMER_FFMPEG:
                which.kind === "candidate" && process.env["MR_STREAMER_FFMPEG"]
                  ? process.env["MR_STREAMER_FFMPEG"]
                  : undefined,
            }),
            // The system's language, as Linux reads it: System default shows the app in `locale`.
            LANGUAGE: system,
            LANG: `${system}.UTF-8`,
            MR_STREAMER_UPDATE_CHECKS: "off",
            MR_STREAMER_TMDB_API: owned.tmdb.url,
            MR_STREAMER_TMDB_KEY: "test-key",
          },
        },
      );

      running = { app };

      for (const stream of [app.stdout, app.stderr])
        stream?.on("data", (chunk: Buffer) => log.push(chunk.toString()));

      // A spawn error or an interrupt ends the wait for the window as the run's failure.
      const page = await Promise.race([
        style !== "single" ? connect(port, "page", { app }) : connect(port),
        new Promise<never>((_, reject) => {
          app.on("error", reject);
          abort.signal.addEventListener("abort", () => reject(abort.signal.reason), {
            once: true,
          });
        }),
      ]);

      running = { app, page };
      const command = await page.send("Browser.getBrowserCommandLine");
      const args = record(command.result) ? command.result["arguments"] : null;

      if (
        !Array.isArray(args) ||
        !args.includes(`--user-data-dir=${owned.profile}`) ||
        (style !== "single" && !args.includes(`--remote-debugging-port=${port}`)) ||
        (which.kind === "candidate" && !args.includes(desktop))
      )
        throw new Error("CDP belongs to a different app instance.");

      const renderer =
        which.kind === "candidate"
          ? pathToFileURL(join(desktop, "out/renderer/")).href
          : pathToFileURL(join(dirname(which.executable), "resources/app.asar/")).href;

      const deadline = Date.now() + 30_000;
      let url = "";

      while (Date.now() < deadline && !url.startsWith(renderer)) {
        url = await page.evaluate<string>("location.href").catch(() => "");

        if (!url.startsWith(renderer)) await delay(150, undefined, { signal: abort.signal });
      }

      if (!url.startsWith(renderer)) throw new Error(`Wrong renderer: ${url}`);
      starts.push(
        options.describe({
          label,
          which,
          executable,
          pid: app.pid,
          port,
          profile: owned.profile,
          url,
        }),
      );
      await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });

      if (options.watchWindow) {
        await page.send("Network.enable");
        page.on("Network.requestWillBeSent", (params) => {
          if (record(params) && record(params["request"]))
            windowRequests.push({ at: Date.now(), url: String(params["request"]["url"]) });
        });
      }

      action(
        style === "single"
          ? `Start the app (${label}) on the run's profile`
          : `Start ${which.kind === "candidate" ? "this build" : "the earlier build"} (${label}) on the run's profile`,
      );

      return options.driver(page, baseDriver(page, style, abort, evidence, action));
    };

    const quit = async (label: string) => {
      if (!running) return;
      action(`Quit the app (${label})`);
      await stop(running.app, running.page);
      running.page?.close();
      running = undefined;
    };

    await steps({
      ...{ profile, abort, actions, observed, networkLog, windowRequests },
      ...{ provider, tmdb, pictures, action, start, quit },
    });
  } catch (error) {
    failed = error;
    await saveFailureShot(running?.page, evidence);
  } finally {
    await clean(async () => options.release?.(clean));

    if (running) {
      const owned = running;
      await clean(() => stop(owned.app, owned.page));
      owned.page?.close();
    }

    if (provider) {
      if (style !== "single") observed["streamsAfterExit"] = provider.activeStreams();
      await clean(() => provider!.close());
    }

    if (tmdb) await clean(() => tmdb!.close());

    if (pictures?.listening)
      await clean(() => new Promise<void>((resolve) => pictures!.close(() => resolve())));
    observed["mainNetwork"] = summarise(readLines(networkLog), fixturePorts);

    if (profile && hasExited(running?.app))
      await clean(() => rm(profile!, { recursive: true, force: true, maxRetries: 5 }));
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);

    if (cleanupErrors.length) failed ??= new Error(cleanupErrors.join("\n"));
    await writeFile(join(evidence, "electron.log"), log.join(""));
    await writeFile(
      join(evidence, "proof.json"),
      JSON.stringify(
        {
          ...options.proof,
          status: failed ? "failed" : "passed",
          actions,
          observed,
          error: failed ? String(failed) : null,
          cleanup: await cleanupVerdict(running?.app, profile, cleanupErrors),
          limits: [
            "Fake provider/TMDB and a loopback picture server; no real subscription acceptance",
            "Development build on this platform; no installer or native-platform proof",
            ...options.limits,
          ],
        },
        null,
        2,
      ),
    );
    console.log(`${failed ? "FAIL" : "PASS"} ${options.done}: ${evidence}`);
  }

  if (failed) throw failed;
}

/** Every connection network-hook.cjs wrote down, or none before it wrote any. */
export function readLines(path: string): Connection[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Connection);
  } catch {
    return [];
  }
}

/** Main's connections by where they went, with the fixtures named. */
function summarise(lines: readonly Connection[], fixtures: readonly number[]) {
  const ports = new Set(fixtures);
  const by = new Map<string, number>();

  for (const line of lines) {
    if (line.kind === "ipc") continue;

    const where =
      line.kind === "artwork"
        ? `artwork ${line.host}`
        : `${line.kind} ${line.host}:${line.port}${line.port !== undefined && ports.has(line.port) ? " (fixture)" : ""}`;

    by.set(where, (by.get(where) ?? 0) + 1);
  }

  return Object.fromEntries(by);
}
