import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const version = "0.0.25";
const source = "a".repeat(40);
const digest = createHash("sha256").update("tested package").digest("hex");
const script = resolve("scripts/snap-release.ts");
const previous = "1  2026-12-18T13:28:51Z  amd64  0.0.24  latest/edge*,latest/stable*";
const candidate = "2  2026-12-20T13:28:51Z  amd64  0.0.25  ";
let dir: string;

function store(...rows: string[]) {
  writeFileSync(
    join(dir, "revisions"),
    ["Rev. Uploaded Arches Version Channels", ...rows, ""].join("\n"),
  );
}

function writes() {
  const file = join(dir, "writes");

  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}

function run(stage: string, overrides: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [script, stage], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: dir + ":/usr/bin:/bin",
      SNAPCRAFT_STORE_CREDENTIALS: "test-only",
      GITHUB_OUTPUT: join(dir, "output"),
      VERSION: version,
      SOURCE: source,
      SHA256: digest,
      REVISION: "2",
      ...overrides,
    },
  });

  return { code: result.status, message: result.stderr };
}

describe.skipIf(process.platform === "win32")("Snap Store delivery", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "snap-release-"));
    writeFileSync(join(dir, "mr-streamer_0.0.25_amd64.snap"), "tested package");
    writeFileSync(
      join(dir, "gh"),
      `#!/bin/bash
case "$*" in
  "release view --json tagName --jq .tagName") echo v0.0.25 ;;
  "api repos/Mr-Streamer-OSS/MrStreamer/commits/v0.0.25 --jq .sha") echo ${source} ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(dir, "snapcraft"),
      `#!/bin/bash
set -eu
if [ "$*" = whoami ]; then
  echo "permissions: package_access, package_push, \${PERMISSION:-package_release}"
  echo "channels: \${CHANNELS:-no restrictions}"
  exit
fi
if [ "$*" = "revisions mr-streamer --arch amd64" ]; then
  if [ -f delayed-edge ]; then
    count=$(cat delayed-edge)
    if [ "$count" -gt 0 ]; then
      echo $((count - 1)) >delayed-edge
      cat revisions
      exit
    fi
    rm -f delayed-edge
    echo '${candidate}latest/edge*' >>revisions
  fi
  cat revisions
  exit
fi
echo "$*" >>writes
case "$*" in
  "upload --release=edge mr-streamer_0.0.25_amd64.snap")
    sed 's|latest/edge\\*|latest/edge|' revisions >next && mv next revisions
    if [ -n "\${DELAYED_EDGE:-}" ]; then
      echo "$DELAYED_EDGE" >delayed-edge
    else
      echo '${candidate}latest/edge*' >>revisions
    fi
    if [ -n "\${INTERRUPTED:-}" ]; then exit 1; fi ;;
  "release mr-streamer 2 stable")
    if [ -n "\${UNCHANGED:-}" ]; then exit 0; fi
    sed 's|latest/stable\\*|latest/stable|;s|latest/edge\\*$|latest/edge*,latest/stable*|' revisions >next && mv next revisions ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o700 },
    );
    store(previous);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("recovers an interrupted Edge upload, promotes exactly the tested revision and confirms retries without writing", () => {
    expect(run("edge", { INTERRUPTED: "yes" }).code).not.toBe(0);
    expect(run("edge").code).toBe(0);
    expect(readFileSync(join(dir, "output"), "utf8")).toContain("revision=2");
    expect(run("stable").code).toBe(0);
    expect(run("stable").code).toBe(0);
    expect(writes()).toEqual([
      "upload --release=edge mr-streamer_0.0.25_amd64.snap",
      "release mr-streamer 2 stable",
    ]);
  });

  it("opens a closed Edge for a new upload and requires a real Edge revision for promotion", () => {
    store(previous.replace("latest/edge*,", ""));
    expect(run("edge").code).toBe(0);
    store(previous.replace("latest/edge*,", ""), candidate + "latest/edge");
    expect(run("stable").code).not.toBe(0);
    expect(writes()).toEqual(["upload --release=edge mr-streamer_0.0.25_amd64.snap"]);
  });

  it("retries reading revisions after uploading to a closed Edge before failing", () => {
    store(previous.replace("latest/edge*,", ""));
    expect(run("edge", { DELAYED_EDGE: "2" })).toMatchObject({ code: 0 });
    expect(readFileSync(join(dir, "output"), "utf8")).toContain("revision=2");
    expect(writes()).toEqual(["upload --release=edge mr-streamer_0.0.25_amd64.snap"]);
  });

  it("reports Check Edge before retrying when a closed Edge never opens across retries", () => {
    store(previous.replace("latest/edge*,", ""));
    const result = run("edge", { DELAYED_EDGE: "5" });
    expect(result.code).not.toBe(0);
    expect(result.message).toContain("Check Edge before retrying");
    expect(writes()).toEqual(["upload --release=edge mr-streamer_0.0.25_amd64.snap"]);
  });

  it("reports an unconfirmed promotion and never retries the write in the same attempt", () => {
    expect(run("edge").code).toBe(0);
    expect(run("stable", { UNCHANGED: "yes" }).message).toContain("Stable does not match");
    expect(writes()).toHaveLength(2);
  });

  it("checks a live release without uploading or promoting anything", () => {
    expect(run("check").code).not.toBe(0);
    store(candidate + "latest/edge*,latest/stable*");
    expect(run("check", { PERMISSION: "package_metrics" }).message).toContain("package_release");
    expect(run("check", { CHANNELS: "latest/edge" }).message).toContain("stable");
    expect(run("check", { CHANNELS: "latest/edge, latest/stable" }).code).toBe(0);
    expect(run("check").code).toBe(0);
    expect(readFileSync(join(dir, "output"), "utf8")).toContain("revision=2");
    expect(writes()).toEqual([]);
  });

  it("rejects replaced bytes, a different tag source and unknown Store state before upload", () => {
    expect(run("edge", { SHA256: "0".repeat(64) }).message).toContain("checksum");
    expect(run("edge", { SOURCE: "b".repeat(40) }).message).toContain("source");
    store("cannot read revisions");
    expect(run("edge").message).toContain("revision");
    store(previous, candidate + "-");
    expect(run("edge").message).toContain("already");
    expect(writes()).toEqual([]);
  });

  it("refuses a stale release and a revision that moved after verification", () => {
    store(previous.replace("0.0.24", "0.0.26"));
    expect(run("edge").message).toContain("newer");
    store(previous.replace("edge*", "edge"), candidate + "latest/edge*");
    expect(run("stable", { REVISION: "3" }).message).toContain("Edge");
    expect(writes()).toEqual([]);
  });
});
