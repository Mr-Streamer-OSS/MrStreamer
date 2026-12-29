import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const WORKFLOW_PATH = join(import.meta.dirname, "../workflows/ios-build-retry.yml");
const RUN_ID = 52275987029;
const WORKFLOW_ID = 998877;
const JOB_ID = 161664274398;

interface RunFixture {
  readonly id: number;
  readonly workflow_id: number;
  readonly run_attempt: number;
  readonly status: string;
  readonly conclusion: string;
  readonly event: string;
  readonly head_branch: string;
  readonly head_repository?: { readonly id: number } | null;
  readonly pull_requests: readonly { readonly number: number }[];
}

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

function extractRetryScript(yamlText: string): string {
  const match = /\n        run: \|\n([\s\S]+?)(?:\n      - |\n  [a-z]|$)/.exec(yamlText);
  assert.ok(match?.[1], `Could not find retry run script in ${WORKFLOW_PATH}`);

  return match[1]
    .split("\n")
    .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
    .join("\n");
}

function validRun(overrides: Partial<RunFixture> = {}): RunFixture {
  return {
    id: RUN_ID,
    workflow_id: WORKFLOW_ID,
    run_attempt: 1,
    status: "completed",
    conclusion: "failure",
    event: "pull_request",
    head_branch: "feature-ios",
    head_repository: { id: 1001 },
    pull_requests: [{ number: 1204 }],
    ...overrides,
  };
}

function validJob(overrides: Partial<JobFixture> = {}): JobFixture {
  return {
    id: JOB_ID,
    name: "iOS simulator build",
    conclusion: "cancelled",
    runner_id: 0,
    runner_name: "",
    steps: [],
    labels: ["xcode-27"],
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

function runRetryScript(
  options: {
    readonly run?: RunFixture;
    readonly recentRuns?: readonly RunFixture[];
    readonly recentRunsRaw?: string;
    readonly jobs?: readonly JobFixture[];
    readonly annotations?: readonly AnnotationFixture[];
    readonly runAttemptEnv?: string;
    readonly apiError?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "ios-build-retry-test-"));
  const binDir = join(dir, "bin");
  const logFile = join(dir, "gh.log");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify(options.run ?? validRun()));
  writeFileSync(
    join(dir, "recent.json"),
    options.recentRunsRaw ??
      JSON.stringify({ workflow_runs: options.recentRuns ?? [options.run ?? validRun()] }),
  );
  writeFileSync(join(dir, "jobs.json"), JSON.stringify({ jobs: options.jobs ?? [validJob()] }));
  writeFileSync(
    join(dir, "annotations.json"),
    JSON.stringify(options.annotations ?? validAnnotations()),
  );
  writeFileSync(logFile, "");

  const attempt = options.runAttemptEnv ?? "1";
  const repo = "Mr-Streamer-OSS/MrStreamer";

  const fakeGh = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${logFile}"
if [ "${options.apiError ? "1" : "0"}" = "1" ]; then
  echo "simulated API error" >&2
  exit 1
fi
case "$*" in
  "api repos/${repo}/actions/runs/${RUN_ID}") cat "${join(dir, "run.json")}" ;;
  "api repos/${repo}/actions/workflows/${WORKFLOW_ID}/runs?per_page=100") cat "${join(dir, "recent.json")}" ;;
  "api repos/${repo}/actions/runs/${RUN_ID}/attempts/${attempt}/jobs") cat "${join(dir, "jobs.json")}" ;;
  "api repos/${repo}/check-runs/${JOB_ID}/annotations") cat "${join(dir, "annotations.json")}" ;;
  "api -X POST repos/${repo}/actions/runs/${RUN_ID}/rerun-failed-jobs") echo "{}" ;;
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
        GITHUB_REPOSITORY: repo,
        GH_TOKEN: "test-token",
        RUN_ID: String(RUN_ID),
        RUN_ATTEMPT: attempt,
      },
    });

    const calls = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);

    return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("ios-build-retry workflow", () => {
  it("keeps least-privilege permissions, zero checkout, and loop guard in workflow YAML", () => {
    const yaml = readFileSync(WORKFLOW_PATH, "utf8");
    assert.match(yaml, /^permissions:\n  actions: write\n  checks: read\n\n/m);
    assert.ok(!yaml.includes("actions/checkout"), "workflow_run retry must never check out code");
    assert.match(yaml, /github\.event\.workflow_run\.conclusion == 'failure'/);
    assert.match(yaml, /github\.event\.workflow_run\.run_attempt == 1/);
  });

  it("retries only an unacquired xcode-27 runner timeout", () => {
    const res = runRetryScript();
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.calls, [
      `api repos/Mr-Streamer-OSS/MrStreamer/actions/runs/${RUN_ID}`,
      `api repos/Mr-Streamer-OSS/MrStreamer/actions/workflows/${WORKFLOW_ID}/runs?per_page=100`,
      `api repos/Mr-Streamer-OSS/MrStreamer/actions/runs/${RUN_ID}/attempts/1/jobs`,
      `api repos/Mr-Streamer-OSS/MrStreamer/check-runs/${JOB_ID}/annotations`,
      `api -X POST repos/Mr-Streamer-OSS/MrStreamer/actions/runs/${RUN_ID}/rerun-failed-jobs`,
    ]);
  });

  it("retries an unsuperseded fork PR with empty pull_requests when head_repository matches", () => {
    const forkRun = validRun({
      head_branch: "patch-1",
      head_repository: { id: 9001 },
      pull_requests: [],
    });

    const res = runRetryScript({ run: forkRun, recentRuns: [forkRun] });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.calls.some((call) => call.includes("rerun-failed-jobs")));
  });

  for (const [label, opts] of [
    ["second attempt env", { runAttemptEnv: "2" }],
    ["stale run now on manual attempt 2", { run: validRun({ run_attempt: 2 }) }],
    ["run concluded cancelled instead of failure", { run: validRun({ conclusion: "cancelled" }) }],
    [
      "superseded by newer PR run",
      {
        recentRuns: [validRun({ id: RUN_ID + 10, pull_requests: [{ number: 1204 }] }), validRun()],
      },
    ],
    [
      "superseded by newer fork PR run (empty pull_requests)",
      {
        run: validRun({ head_branch: "patch-1", head_repository: { id: 9001 }, pull_requests: [] }),
        recentRuns: [
          validRun({
            id: RUN_ID + 10,
            head_branch: "patch-1",
            head_repository: { id: 9001 },
            pull_requests: [],
          }),
          validRun({ head_branch: "patch-1", head_repository: { id: 9001 }, pull_requests: [] }),
        ],
      },
    ],
    [
      "unidentifiable fork PR (empty pull_requests and null head_repository)",
      {
        run: validRun({ head_branch: "patch-1", head_repository: null, pull_requests: [] }),
        recentRuns: [
          validRun({ head_branch: "patch-1", head_repository: null, pull_requests: [] }),
        ],
      },
    ],
    [
      "newer unidentifiable PR run (empty pull_requests and null head_repository)",
      {
        recentRuns: [
          validRun({
            id: RUN_ID + 10,
            head_branch: "feature-ios",
            head_repository: null,
            pull_requests: [],
          }),
          validRun(),
        ],
      },
    ],
    [
      "incomplete recent runs window (does not reach current run id)",
      {
        recentRuns: [
          validRun({
            id: RUN_ID + 50,
            head_branch: "other-branch",
            pull_requests: [{ number: 9999 }],
          }),
        ],
      },
    ],
    [
      "superseded by newer push to main",
      {
        run: validRun({ event: "push", head_branch: "main", pull_requests: [] }),
        recentRuns: [
          validRun({ id: RUN_ID + 10, event: "push", head_branch: "main", pull_requests: [] }),
          validRun({ event: "push", head_branch: "main", pull_requests: [] }),
        ],
      },
    ],
    ["multiple jobs", { jobs: [validJob(), validJob({ id: JOB_ID + 1 })] }],
    ["wrong job name", { jobs: [validJob({ name: "Other job" })] }],
    ["compile failure conclusion", { jobs: [validJob({ conclusion: "failure" })] }],
    ["assigned runner_id", { jobs: [validJob({ runner_id: 42 })] }],
    ["null runner_id", { jobs: [validJob({ runner_id: null })] }],
    ["assigned runner_name", { jobs: [validJob({ runner_name: "GitHub Actions 42" })] }],
    ["null runner_name", { jobs: [validJob({ runner_name: null })] }],
    ["non-empty steps", { jobs: [validJob({ steps: [{ name: "Set up job" }] })] }],
    ["null steps", { jobs: [validJob({ steps: null })] }],
    ["missing xcode-27 label", { jobs: [validJob({ labels: ["macos-15"] })] }],
    [
      "concurrency cancel annotation",
      {
        annotations: [
          {
            annotation_level: "failure",
            message: "Canceling since a higher priority waiting request for ios-build-1152 exists",
          },
        ],
      },
    ],
  ] as const) {
    it(`skips retry on ${label}`, () => {
      const res = runRetryScript(opts);
      assert.equal(res.status, 0, res.stderr);
      assert.ok(
        !res.calls.some((call) => call.includes("rerun-failed-jobs")),
        `Unexpected rerun on ${label}: ${JSON.stringify(res.calls)}`,
      );
    });
  }

  for (const [label, recentRunsRaw] of [
    ["non-array workflow_runs", '{"workflow_runs":"bad"}'],
    ["null entry in workflow_runs", '{"workflow_runs":[null]}'],
  ] as const) {
    it(`fails closed on malformed response: ${label}`, () => {
      const res = runRetryScript({ recentRunsRaw });
      assert.notEqual(res.status, 0);
      assert.ok(!res.calls.some((call) => call.includes("rerun-failed-jobs")));
    });
  }

  it("fails closed when the GitHub API fails", () => {
    const res = runRetryScript({ apiError: true });
    assert.notEqual(res.status, 0);
    assert.ok(!res.calls.some((call) => call.includes("rerun-failed-jobs")));
  });
});
