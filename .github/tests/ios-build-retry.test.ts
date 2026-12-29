import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const WORKFLOW_PATH = join(import.meta.dirname, "../workflows/ios-build-retry.yml");

function extractRetryScript(yamlText: string): string {
  const match = /\n        run: \|\n([\s\S]+?)(?:\n      - |\n  [a-z]|$)/.exec(yamlText);
  assert.ok(match?.[1], `Could not find retry run script in ${WORKFLOW_PATH}`);

  return match[1]
    .split("\n")
    .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
    .join("\n");
}

function runRetryScript(options: {
  readonly jobsJson: string;
  readonly annotationsJson: string;
  readonly apiError?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), "ios-build-retry-test-"));
  const binDir = join(dir, "bin");
  const logFile = join(dir, "gh.log");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(dir, "jobs.json"), options.jobsJson);
  writeFileSync(join(dir, "annotations.json"), options.annotationsJson);
  writeFileSync(logFile, "");

  const fakeGh = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${logFile}"
if [ "${options.apiError ? "1" : "0"}" = "1" ]; then
  echo "simulated API error" >&2
  exit 1
fi
case "$*" in
  *"/jobs") cat "${join(dir, "jobs.json")}" ;;
  *"/annotations") cat "${join(dir, "annotations.json")}" ;;
  *"/rerun-failed-jobs") echo "{}" ;;
  *) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
`;

  const ghPath = join(binDir, "gh");
  writeFileSync(ghPath, fakeGh);
  chmodSync(ghPath, 0o755);

  const script = extractRetryScript(readFileSync(WORKFLOW_PATH, "utf8"));

  try {
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
        GITHUB_REPOSITORY: "Mr-Streamer-OSS/MrStreamer",
        GH_TOKEN: "test-token",
        RUN_ID: "52275987029",
        RUN_ATTEMPT: "1",
      },
    });

    const calls = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);

    return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("ios-build-retry workflow", () => {
  it("retries only an unacquired xcode-27 runner timeout", () => {
    const res = runRetryScript({
      jobsJson: JSON.stringify({
        jobs: [
          {
            id: 161664274398,
            name: "iOS simulator build",
            conclusion: "cancelled",
            runner_id: 0,
            runner_name: "",
            steps: [],
          },
        ],
      }),
      annotationsJson: JSON.stringify([
        {
          annotation_level: "failure",
          message: "The job was not acquired by Runner of type hosted even after multiple attempts",
        },
      ]),
    });

    assert.equal(res.status, 0, res.stderr);
    assert.ok(
      res.calls.some((call) => call.includes("-X POST") && call.includes("/rerun-failed-jobs")),
      `Expected rerun-failed-jobs POST, got: ${JSON.stringify(res.calls)}`,
    );
  });

  it("never retries a compile failure", () => {
    const res = runRetryScript({
      jobsJson: JSON.stringify({
        jobs: [
          {
            id: 160000000001,
            name: "iOS simulator build",
            conclusion: "failure",
            runner_id: 42,
            runner_name: "GitHub Actions 42",
            steps: [{ name: "Compile for the simulator", conclusion: "failure" }],
          },
        ],
      }),
      annotationsJson: "[]",
    });

    assert.equal(res.status, 0, res.stderr);
    assert.ok(!res.calls.some((call) => call.includes("rerun-failed-jobs")));
  });

  it("never retries a concurrency cancellation without the acquisition annotation", () => {
    const res = runRetryScript({
      jobsJson: JSON.stringify({
        jobs: [
          {
            id: 161681016082,
            name: "iOS simulator build",
            conclusion: "cancelled",
            runner_id: 0,
            runner_name: "",
            steps: [],
          },
        ],
      }),
      annotationsJson: JSON.stringify([
        {
          annotation_level: "failure",
          message: "Canceling since a higher priority waiting request for ios-build-1152 exists",
        },
      ]),
    });

    assert.equal(res.status, 0, res.stderr);
    assert.ok(!res.calls.some((call) => call.includes("rerun-failed-jobs")));
  });

  it("never retries a job whose runner crashed after assignment", () => {
    const res = runRetryScript({
      jobsJson: JSON.stringify({
        jobs: [
          {
            id: 161681016099,
            name: "iOS simulator build",
            conclusion: "cancelled",
            runner_id: 100001,
            runner_name: "GitHub Actions 100001",
            steps: [],
          },
        ],
      }),
      annotationsJson: JSON.stringify([
        {
          annotation_level: "failure",
          message: "The job was not acquired by Runner of type hosted even after multiple attempts",
        },
      ]),
    });

    assert.equal(res.status, 0, res.stderr);
    assert.ok(!res.calls.some((call) => call.includes("rerun-failed-jobs")));
  });

  it("fails closed when the GitHub API fails", () => {
    const res = runRetryScript({
      jobsJson: "{}",
      annotationsJson: "[]",
      apiError: true,
    });

    assert.notEqual(res.status, 0);
    assert.ok(!res.calls.some((call) => call.includes("rerun-failed-jobs")));
  });
});
