import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type as arkType } from "arktype";
import { getFileInfo } from "prettier";
import { describe, expect, it } from "vitest";

const repoRoot = join(import.meta.dirname, "..");
const ignorePath = join(repoRoot, ".prettierignore");
const prettierBin = join(repoRoot, "node_modules/prettier/bin/prettier.cjs");

const packageManifest = arkType({
  scripts: {
    fmt: "string",
    "fmt:check": "string",
  },
});

const cacheLocation = (command: string) => {
  const args = command.trim().split(/\s+/);
  const flagIndex = args.indexOf("--cache-location");

  if (flagIndex !== -1) {
    return args[flagIndex + 1];
  }

  const inline = args.find((arg) => arg.startsWith("--cache-location="));

  return inline?.slice("--cache-location=".length);
};

describe("Prettier configuration", () => {
  it("shares a gitignored cache file that stays compatible with uncached Prettier runs", () => {
    const manifest = packageManifest.assert(
      JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")),
    );

    const fmtArgs = manifest.scripts.fmt.trim().split(/\s+/);
    const checkArgs = manifest.scripts["fmt:check"].trim().split(/\s+/);

    expect(fmtArgs).toContain("--cache");
    expect(checkArgs).toContain("--cache");

    const fmtCache = cacheLocation(manifest.scripts.fmt);
    const checkCache = cacheLocation(manifest.scripts["fmt:check"]);

    expect(fmtCache).toBeDefined();
    expect(fmtCache).toMatch(/^node_modules\/\.cache\/prettier\/.+/);
    expect(checkCache).toBe(fmtCache);

    if (!fmtCache) return;

    const scratch = mkdtempSync(join(tmpdir(), "prettier-cache-test-"));

    try {
      const sample = join(scratch, "sample.json");
      const { CACHE_DIR: _ignoredCacheDir, ...env } = process.env;

      mkdirSync(join(scratch, "node_modules"), { recursive: true });
      writeFileSync(join(scratch, "package.json"), "{}\n");
      writeFileSync(sample, '{\n  "ok": true\n}\n');

      // Run the cached check using the configured relative cache path.
      execFileSync(
        process.execPath,
        [prettierBin, "--check", "--cache", "--cache-location", fmtCache, sample],
        { cwd: scratch, env, stdio: "pipe" },
      );

      const cacheFile = join(scratch, fmtCache);

      expect(existsSync(cacheFile)).toBe(true);

      // A plain uncached Prettier invocation must still succeed and leave the configured cache intact.
      execFileSync(process.execPath, [prettierBin, "--check", sample], {
        cwd: scratch,
        env,
        stdio: "pipe",
      });

      expect(existsSync(cacheFile)).toBe(true);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("ignores generated Android licence JSON files while checking hand-maintained files", async () => {
    const manifestInfo = await getFileInfo(join(repoRoot, "apps/android/licenses/manifest.json"), {
      ignorePath,
    });

    const bundleSourcesInfo = await getFileInfo(
      join(repoRoot, "apps/android/licenses/bundle-sources.json"),
      { ignorePath },
    );

    const readmeInfo = await getFileInfo(join(repoRoot, "apps/android/licenses/README.md"), {
      ignorePath,
    });

    const packageInfo = await getFileInfo(join(repoRoot, "package.json"), { ignorePath });

    expect(manifestInfo.ignored).toBe(true);
    expect(bundleSourcesInfo.ignored).toBe(true);
    expect(readmeInfo.ignored).toBe(false);
    expect(packageInfo.ignored).toBe(false);
  });
});
