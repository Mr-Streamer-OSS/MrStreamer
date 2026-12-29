import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const WORKFLOW_PATH = join(import.meta.dirname, "../workflows/release.yml");
const PACKAGE_MAC_ACTION_PATH = join(import.meta.dirname, "../actions/package-mac/action.yml");
const RUN_ID = 52560447281;
const JOB_ID = 162626640893;

interface JobFixture {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string;
  readonly runner_id: number | null;
  readonly runner_name: string | null;
  readonly steps: readonly { readonly name: string }[] | null;
  readonly labels: readonly string[] | null;
}

interface AnnotationFixture {
  readonly annotation_level: string;
  readonly message: string;
}

function extractGateScript(yamlText: string): string {
  const jobIdx = yamlText.indexOf("  package-mac-retry-gate:\n");
  assert.ok(jobIdx !== -1, "Could not find package-mac-retry-gate job in release.yml");
  const slice = yamlText.slice(jobIdx);
  const match = /\n        run: \|\n([\s\S]+?)(?:\n      - |\n  [a-z]|$)/.exec(slice);
  assert.ok(match?.[1], "Could not find gate run script in release.yml");

  return match[1]
    .split("\n")
    .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
    .join("\n");
}

function validMacTimeoutJob(overrides: Partial<JobFixture> = {}): JobFixture {
  return {
    id: JOB_ID,
    name: "Package mac-arm64",
    conclusion: "cancelled",
    runner_id: 0,
    runner_name: "",
    steps: [],
    labels: ["macos-15"],
    ...overrides,
  };
}

function validAnnotations(): readonly AnnotationFixture[] {
  return [
    {
      annotation_level: "failure",
      message: "The job was not acquired by Runner of type hosted even after multiple attempts",
    },
  ];
}

function runGateScript(
  options: {
    readonly jobs?: readonly JobFixture[];
    readonly jobsRaw?: string;
    readonly annotations?: readonly AnnotationFixture[];
    readonly annotationsRaw?: string;
    readonly apiError?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "release-mac-retry-test-"));
  const binDir = join(dir, "bin");
  const outFile = join(dir, "github_output");
  mkdirSync(binDir, { recursive: true });
  const jobsList = options.jobs ?? [validMacTimeoutJob()];
  writeFileSync(
    join(dir, "jobs.json"),
    options.jobsRaw ?? JSON.stringify({ total_count: jobsList.length, jobs: jobsList }),
  );
  writeFileSync(
    join(dir, "annotations.json"),
    options.annotationsRaw ?? JSON.stringify(options.annotations ?? validAnnotations()),
  );
  writeFileSync(outFile, "");

  const repo = "Mr-Streamer-OSS/MrStreamer";

  const fakeGh = `#!/usr/bin/env bash
set -euo pipefail
if [ "${options.apiError ? "1" : "0"}" = "1" ]; then
  echo "simulated API error" >&2
  exit 1
fi
case "$*" in
  "api repos/${repo}/actions/runs/${RUN_ID}/attempts/1/jobs?per_page=100") cat "${join(dir, "jobs.json")}" ;;
  "api repos/${repo}/check-runs/${JOB_ID}/annotations") cat "${join(dir, "annotations.json")}" ;;
  *) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
`;

  const ghPath = join(binDir, "gh");
  writeFileSync(ghPath, fakeGh);
  chmodSync(ghPath, 0o755);

  const script = extractGateScript(readFileSync(WORKFLOW_PATH, "utf8"));

  try {
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
        GITHUB_REPOSITORY: repo,
        GITHUB_RUN_ID: String(RUN_ID),
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_OUTPUT: outFile,
        GH_TOKEN: "test-token",
      },
    });

    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      output: readFileSync(outFile, "utf8").trim(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("release package-mac-retry-gate", () => {
  it("keeps read-only permissions and zero checkout on the gate job", () => {
    const yaml = readFileSync(WORKFLOW_PATH, "utf8");
    const jobIdx = yaml.indexOf("  package-mac-retry-gate:\n");
    const nextIdx = yaml.indexOf("  package-mac-retry:\n", jobIdx);
    assert.ok(jobIdx !== -1 && nextIdx !== -1);
    const gateYaml = yaml.slice(jobIdx, nextIdx);
    assert.match(gateYaml, /permissions:\n      actions: read\n      checks: read\n/);
    assert.ok(!gateYaml.includes("actions/checkout"));
    assert.ok(!gateYaml.includes("secrets."));
  });

  it("allows retry only for an unacquired macos-15 runner timeout", () => {
    const res = runGateScript();
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.output, "retry=true");
  });

  for (const [label, opts] of [
    ["no matching Package mac-arm64 job", { jobs: [validMacTimeoutJob({ name: "Other" })] }],
    [
      "duplicate Package mac-arm64 jobs",
      { jobs: [validMacTimeoutJob(), validMacTimeoutJob({ id: JOB_ID + 1 })] },
    ],
    ["failure conclusion", { jobs: [validMacTimeoutJob({ conclusion: "failure" })] }],
    ["assigned runner_id", { jobs: [validMacTimeoutJob({ runner_id: 42 })] }],
    ["null runner_id", { jobs: [validMacTimeoutJob({ runner_id: null })] }],
    ["assigned runner_name", { jobs: [validMacTimeoutJob({ runner_name: "GitHub Actions 42" })] }],
    ["null runner_name", { jobs: [validMacTimeoutJob({ runner_name: null })] }],
    ["non-empty steps", { jobs: [validMacTimeoutJob({ steps: [{ name: "Set up job" }] })] }],
    ["null steps", { jobs: [validMacTimeoutJob({ steps: null })] }],
    ["wrong runner label", { jobs: [validMacTimeoutJob({ labels: ["ubuntu-24.04"] })] }],
    [
      "missing acquisition annotation",
      {
        annotations: [{ annotation_level: "failure", message: "The operation was canceled." }],
      },
    ],
  ] as const) {
    it(`denies retry on ${label}`, () => {
      const res = runGateScript(opts);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.output, "retry=false");
    });
  }

  for (const [label, opts] of [
    ["non-array jobs", { jobsRaw: '{"total_count":1,"jobs":"bad"}' }],
    [
      "null entry alongside valid job",
      { jobsRaw: JSON.stringify({ total_count: 2, jobs: [null, validMacTimeoutJob()] }) },
    ],
    [
      "truncated jobs page (total_count > length)",
      { jobsRaw: JSON.stringify({ total_count: 101, jobs: [validMacTimeoutJob()] }) },
    ],
    [
      "null annotation alongside matching annotation",
      { annotationsRaw: JSON.stringify([null, ...validAnnotations()]) },
    ],
    ["non-array annotations", { annotationsRaw: '{"message":"not acquired by Runner"}' }],
  ] as const) {
    it(`fails closed on malformed response: ${label}`, () => {
      const res = runGateScript(opts);
      assert.notEqual(res.status, 0);
      assert.notEqual(res.output, "retry=true");
    });
  }

  it("fails closed when the GitHub API fails", () => {
    const res = runGateScript({ apiError: true });
    assert.notEqual(res.status, 0);
    assert.notEqual(res.output, "retry=true");
  });
});

function extractResignGuardScript(yamlText: string): string {
  const stepIdx = yamlText.indexOf(
    "    - name: Guard against re-signing an already packaged run\n",
  );

  assert.ok(stepIdx !== -1, "Could not find re-sign guard step in package-mac/action.yml");
  const slice = yamlText.slice(stepIdx);
  const match = /\n      run: \|\n([\s\S]+?)(?:\n    - |\n    # |$)/.exec(slice);
  assert.ok(match?.[1], "Could not find re-sign guard run script in package-mac/action.yml");

  return match[1]
    .split("\n")
    .map((line) => (line.startsWith("        ") ? line.slice(8) : line))
    .join("\n");
}

function runResignGuard(options: { readonly artifactsRaw: string; readonly apiError?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "release-mac-resign-test-"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(dir, "artifacts.json"), options.artifactsRaw);

  const repo = "Mr-Streamer-OSS/MrStreamer";

  const fakeGh = `#!/usr/bin/env bash
set -euo pipefail
if [ "${options.apiError ? "1" : "0"}" = "1" ]; then
  echo "simulated API error" >&2
  exit 1
fi
case "$*" in
  "api --paginate repos/${repo}/actions/runs/${RUN_ID}/artifacts?per_page=100") cat "${join(dir, "artifacts.json")}" ;;
  *) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
`;

  const ghPath = join(binDir, "gh");
  writeFileSync(ghPath, fakeGh);
  chmodSync(ghPath, 0o755);

  const script = extractResignGuardScript(readFileSync(PACKAGE_MAC_ACTION_PATH, "utf8"));

  try {
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
        GITHUB_REPOSITORY: repo,
        GITHUB_RUN_ID: String(RUN_ID),
        GH_TOKEN: "test-token",
        VERSION: "0.0.25-nightly.20261229.666",
      },
    });

    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("package-mac anti-double-signing guard", () => {
  it("runs only on run_attempt > 1 and precedes the signing step", () => {
    const yaml = readFileSync(PACKAGE_MAC_ACTION_PATH, "utf8");
    const guardIdx = yaml.indexOf("    - name: Guard against re-signing an already packaged run\n");
    const signIdx = yaml.indexOf("    - name: Build for macOS, signed and notarized\n");
    assert.ok(guardIdx !== -1 && signIdx !== -1 && guardIdx < signIdx);
    assert.match(yaml.slice(guardIdx, signIdx), /if: github\.run_attempt > 1\n/);
  });

  it("allows signing when no mac release artifact exists on the run", () => {
    const res = runResignGuard({
      artifactsRaw: JSON.stringify({
        total_count: 1,
        artifacts: [{ name: "js-bundle-0.0.25-nightly.20261229.666", expired: false }],
      }),
    });

    assert.equal(res.status, 0, res.stderr);
  });

  for (const [label, opts] of [
    [
      "matching unexpired artifact",
      {
        artifactsRaw: JSON.stringify({
          total_count: 1,
          artifacts: [{ name: "release-mac-arm64-0.0.25-nightly.20261229.666", expired: false }],
        }),
      },
    ],
    [
      "matching expired artifact",
      {
        artifactsRaw: JSON.stringify({
          total_count: 1,
          artifacts: [{ name: "release-mac-arm64-0.0.25-nightly.20261229.666", expired: true }],
        }),
      },
    ],
    [
      "matching artifact on page 2 of paginated stream",
      {
        artifactsRaw: [
          JSON.stringify({
            total_count: 2,
            artifacts: [{ name: "js-bundle-0.0.25-nightly.20261229.666" }],
          }),
          JSON.stringify({
            total_count: 2,
            artifacts: [{ name: "release-mac-arm64-0.0.25-nightly.20261229.666" }],
          }),
        ].join("\n"),
      },
    ],
    ["empty API response", { artifactsRaw: "" }],
    [
      "truncated response (total_count > length)",
      { artifactsRaw: '{"total_count":5,"artifacts":[]}' },
    ],
    [
      "paginated response with mismatched page total_count",
      {
        artifactsRaw: [
          JSON.stringify({
            total_count: 2,
            artifacts: [{ name: "js-bundle-0.0.25-nightly.20261229.666" }],
          }),
          JSON.stringify({
            total_count: 3,
            artifacts: [{ name: "release-win-x64-0.0.25-nightly.20261229.666" }],
          }),
        ].join("\n"),
      },
    ],
    ["null entry in artifacts", { artifactsRaw: '{"total_count":1,"artifacts":[null]}' }],
    ["artifact missing string name", { artifactsRaw: '{"total_count":1,"artifacts":[{}]}' }],
    ["API failure", { artifactsRaw: "{}", apiError: true }],
  ] as const) {
    it(`refuses to sign on ${label}`, () => {
      const res = runResignGuard(opts);
      assert.notEqual(res.status, 0, `Expected non-zero exit for ${label}`);
    });
  }
});
