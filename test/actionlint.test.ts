import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { installBoth, installTool, sharedCacheDir } from "../scripts/actionlint.ts";

const host = "linux-x64";
const file = "lint.tar.gz";
const target = "lint-1-linux-x64";

function fixture() {
  mkdirSync(".local", { recursive: true });
  const root = mkdtempSync(".local/actionlint-");
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cacheDir = join(root, "first");
  const sharedDir = join(root, "shared");
  writeFileSync(join(root, "lint"), "ready", { mode: 0o755 });
  execFileSync("tar", ["-czf", file, "lint"], { cwd: root });
  const bytes = readFileSync(join(root, file));
  const asset = { file, sha256: createHash("sha256").update(bytes).digest("hex") };

  const tool = {
    name: "lint",
    version: "1",
    repository: "owner/lint",
    program: () => "lint",
    files: {
      "linux-x64": asset,
      "linux-arm64": asset,
      "darwin-x64": asset,
      "darwin-arm64": asset,
      "win32-x64": asset,
    },
  };

  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(bytes));
  const archive = join(sharedDir, `${asset.sha256}-${file}`);
  const options = { cacheDir, sharedDir, fetch };

  return { tool, options, bytes, archive, cacheDir, sharedDir, fetch };
}

function expectInstalled(cacheDir: string) {
  expect(readdirSync(cacheDir)).toEqual([target]);
  expect(readdirSync(join(cacheDir, target))).toEqual(["lint"]);
  expect(readFileSync(join(cacheDir, target, "lint"), "utf8")).toBe("ready");
}

it("uses the platform cache unless the user overrides it", () => {
  const suffix = join("mrstreamer", "actionlint");
  expect(sharedCacheDir("linux", { MR_STREAMER_ACTIONLINT_CACHE: "override" })).toBe("override");
  expect(sharedCacheDir("linux", { MR_STREAMER_ACTIONLINT_CACHE: "" })).toBe(
    join(homedir(), ".cache", suffix),
  );
  expect(sharedCacheDir("darwin", {})).toBe(join(homedir(), "Library", "Caches", suffix));
  expect(sharedCacheDir("darwin", { XDG_CACHE_HOME: "xdg" })).toBe(join("xdg", suffix));
  expect(sharedCacheDir("win32", {})).toBe(join(homedir(), "AppData", "Local", suffix));
  expect(sharedCacheDir("win32", { LOCALAPPDATA: "local" })).toBe(join("local", suffix));
});

it("shares only verified archives across worktrees and reuses a complete local install", async () => {
  const { tool, options, archive, bytes, fetch, cacheDir } = fixture();
  expect(await installTool(tool, host, options)).toBe(join(cacheDir, target));
  expectInstalled(cacheDir);
  expect(fetch).toHaveBeenCalledOnce();
  expect(readFileSync(archive)).toEqual(bytes);
  fetch.mockClear();
  const second = join(cacheDir, "..", "second");
  await installTool(tool, host, { ...options, cacheDir: second });
  expectInstalled(second);
  rmSync(archive);
  await installTool(tool, host, options);
  expect(fetch).not.toHaveBeenCalled();
});

it("replaces a corrupt shared entry and sweeps only stale temporary files", async () => {
  const { tool, options, archive, bytes, fetch, sharedDir, cacheDir } = fixture();
  mkdirSync(sharedDir);
  writeFileSync(archive, "corrupt");
  const stale = join(sharedDir, ".tmp-stale");
  writeFileSync(stale, "");
  utimesSync(stale, 0, 0);
  writeFileSync(join(sharedDir, ".tmp-active"), "");
  await installTool(tool, host, options);
  expect(fetch).toHaveBeenCalledOnce();
  expectInstalled(cacheDir);
  expect(readFileSync(archive)).toEqual(bytes);
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(join(sharedDir, ".tmp-active"))).toBe(true);
});

it("publishes one complete install when both downloads start cold", async () => {
  const { tool, options, archive, bytes, fetch, sharedDir, cacheDir } = fixture();
  const started = Promise.withResolvers<void>();
  fetch.mockImplementation(async () => {
    if (fetch.mock.calls.length === 2) started.resolve();
    await started.promise;

    return new Response(bytes);
  });
  const folder = join(cacheDir, target);
  await expect(
    Promise.all([installTool(tool, host, options), installTool(tool, host, options)]),
  ).resolves.toEqual([folder, folder]);
  expectInstalled(cacheDir);
  expect(readdirSync(sharedDir)).toHaveLength(1);
  expect(readFileSync(archive)).toEqual(bytes);
});

it("installs locally when the shared cache cannot be created", async () => {
  const { tool, options, sharedDir, cacheDir } = fixture();
  writeFileSync(sharedDir, "occupied");
  await installTool(tool, host, options);
  expectInstalled(cacheDir);
  expect(readFileSync(sharedDir, "utf8")).toBe("occupied");
});

it("keeps the verified download and removes its temp file when publication fails", async () => {
  const { tool, options, sharedDir, archive, cacheDir } = fixture();
  mkdirSync(archive, { recursive: true });
  await installTool(tool, host, options);
  expectInstalled(cacheDir);
  expect(readdirSync(sharedDir)).toHaveLength(1);
  expect(readdirSync(archive)).toEqual([]);
});

it("repairs an empty destination left by an interrupted install", async () => {
  const { tool, options, cacheDir } = fixture();
  mkdirSync(join(cacheDir, target), { recursive: true });
  await installTool(tool, host, options);
  expectInstalled(cacheDir);
});

it("repairs a nonempty destination left without the expected program", async () => {
  const { tool, options, cacheDir } = fixture();
  const folder = join(cacheDir, target);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "partial"), "unfinished");
  await installTool(tool, host, options);
  expectInstalled(cacheDir);
});

it("removes stale unpack folders and leaves active ones alone", async () => {
  const { tool, options, cacheDir } = fixture();
  const stale = join(cacheDir, ".tmp-stale");
  mkdirSync(stale, { recursive: true });
  writeFileSync(join(stale, file), "unfinished");
  utimesSync(stale, 0, 0);
  mkdirSync(join(cacheDir, ".tmp-active"));
  await installTool(tool, host, options);
  expect(readdirSync(cacheDir).sort()).toEqual([".tmp-active", target]);
});

it("never publishes an unpack missing the expected program", async () => {
  const { tool, options, cacheDir } = fixture();
  await expect(installTool({ ...tool, program: () => "absent" }, host, options)).rejects.toThrow(
    "absent",
  );
  expect(readdirSync(cacheDir)).toEqual([]);
});

it.each(["TimeoutError", "AbortError"])("uses the asset API after a release %s", async (name) => {
  const { tool, options, fetch, cacheDir, bytes, archive } = fixture();
  const error = new DOMException("timed out", name);

  if (name === "TimeoutError") {
    fetch.mockRejectedValueOnce(error);
  } else {
    const response = new Response(bytes);
    vi.spyOn(response, "arrayBuffer").mockRejectedValueOnce(error);
    fetch.mockResolvedValueOnce(response);
  }

  fetch.mockResolvedValueOnce(Response.json({ assets: [{ name: file, id: 42 }] }));
  await installTool(tool, host, options);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "https://github.com/owner/lint/releases/download/v1/lint.tar.gz",
    "https://api.github.com/repos/owner/lint/releases/tags/v1",
    "https://api.github.com/repos/owner/lint/releases/assets/42",
  ]);
  expectInstalled(cacheDir);
  expect(readFileSync(archive)).toEqual(bytes);
});

it.each([false, true])(
  "rejects unverified bytes before writing either cache (API fallback %s)",
  async (fallback) => {
    const { tool, options, fetch, sharedDir, cacheDir } = fixture();

    if (fallback) {
      fetch
        .mockResolvedValueOnce(new Response(null, { status: 504 }))
        .mockResolvedValueOnce(Response.json({ assets: [{ name: file, id: 42 }] }));
    }

    fetch.mockResolvedValueOnce(new Response("wrong"));
    await expect(installTool(tool, host, options)).rejects.toThrow("SHA-256");
    expect(existsSync(sharedDir)).toBe(false);
    expect(existsSync(cacheDir)).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(fallback ? 3 : 1);

    for (const [, init] of fetch.mock.calls) expect(init?.signal).toBeInstanceOf(AbortSignal);

    if (fallback) {
      expect(fetch).toHaveBeenLastCalledWith(
        "https://api.github.com/repos/owner/lint/releases/assets/42",
        expect.objectContaining({ headers: { Accept: "application/octet-stream" } }),
      );
    }
  },
);

it("starts both tools together and waits for cleanup even when one fails", async () => {
  const started: string[] = [];
  const pending = Promise.withResolvers<string>();

  const result = installBoth(host, async (tool) => {
    started.push(tool.name);

    if (tool.name === "actionlint") throw new Error("offline");

    return pending.promise;
  });

  const settled = vi.fn();
  const failed = expect(result.finally(settled)).rejects.toThrow("offline");

  // Give an early rejection a chance to propagate while the other tool is still pending.
  await setImmediate();
  const premature = settled.mock.calls.length;
  pending.resolve("complete");
  await failed;
  expect(started).toEqual(["actionlint", "shellcheck"]);
  expect(premature).toBe(0);
});
