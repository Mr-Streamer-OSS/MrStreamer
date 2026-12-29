import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const RETRY_WORKFLOW_PATH = join(import.meta.dirname, "..", "workflows", "release-mac-retry.yml");

const PACKAGE_MAC_ACTION_PATH = join(
  import.meta.dirname,
  "..",
  "actions",
  "package-mac",
  "action.yml",
);

const RUN_ID = 52582139041;
const WORKFLOW_ID = 999888;
const MAC_JOB_ID = 162702143755;
const REPO = "Mr-Streamer-OSS/MrStreamer";
const REPO_ID = 12345678;

interface RunRecord {
  readonly id: number;
  readonly workflow_id: number;
  readonly run_attempt: number;
  readonly status: string;
  readonly conclusion: string;
  readonly event: string;
  readonly head_branch: string | null;
  readonly head_repository: { readonly id: number; readonly full_name: string } | null;
  readonly pull_requests: readonly { readonly number: number }[];
}

interface JobRecord {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string;
  readonly runner_id: number | null;
  readonly runner_name: string | null;
  readonly steps: readonly { readonly name?: string }[] | null;
  readonly labels?: readonly string[];
}

interface AnnotationRecord {
  readonly message: string;
}

function extractRetryScript(yamlText: string): string {
  const match = /\n        run: \|\n([\s\S]+)$/.exec(yamlText);
  assert.ok(match?.[1], "Could not find run script in release-mac-retry.yml");

  return match[1]
    .split("\n")
    .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
    .join("\n");
}

interface RunOptions {
  readonly runAttemptEnv?: string;
  readonly run?: RunRecord;
  readonly recentRuns?: readonly RunRecord[];
  readonly recentRunsRaw?: string;
  readonly jobs?: readonly JobRecord[];
  readonly jobsRaw?: string;
  readonly annotations?: readonly AnnotationRecord[];
  readonly annotationsRaw?: string;
  readonly artifactsRaw?: string;
  readonly apiError?: boolean;
}

function validRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: RUN_ID,
    workflow_id: WORKFLOW_ID,
    run_attempt: 1,
    status: "completed",
    conclusion: "failure",
    event: "schedule",
    head_branch: "main",
    head_repository: { id: REPO_ID, full_name: REPO },
    pull_requests: [],
    ...overrides,
  };
}

function validMacJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: MAC_JOB_ID,
    name: "Package mac-arm64",
    conclusion: "cancelled",
    runner_id: 0,
    runner_name: "",
    steps: [],
    labels: ["macos-15"],
    ...overrides,
  };
}

function validJobs(
  macOverrides: Partial<JobRecord> = {},
  extraJobs: readonly JobRecord[] = [],
): readonly JobRecord[] {
  return [
    { id: 1, name: "Plan", conclusion: "success", runner_id: 11, runner_name: "r1", steps: [{}] },
    {
      id: 2,
      name: "Package linux-x64",
      conclusion: "success",
      runner_id: 12,
      runner_name: "r2",
      steps: [{}],
    },
    {
      id: 3,
      name: "Package win-x64",
      conclusion: "success",
      runner_id: 13,
      runner_name: "r3",
      steps: [{}],
    },
    {
      id: 4,
      name: "GitHub release",
      conclusion: "skipped",
      runner_id: null,
      runner_name: null,
      steps: [],
    },
    validMacJob(macOverrides),
    ...extraJobs,
  ];
}

function validAnnotations(
  message = "The job was not acquired by Runner of type hosted even after multiple attempts",
): readonly AnnotationRecord[] {
  return [{ message }];
}

function validArtifacts(): string {
  return JSON.stringify({
    total_count: 1,
    artifacts: [{ name: "js-bundle-0.0.25-nightly.20261229.692", expired: false }],
  });
}

function runRetryWorkflow(options: RunOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "release-mac-retry-test-"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const rerunFlag = join(dir, "rerun-called");

  const runPayload = options.run ?? validRun();

  const recentRunsList = options.recentRuns ?? [runPayload];

  const recentRunsPayload =
    options.recentRunsRaw ??
    JSON.stringify({ total_count: recentRunsList.length, workflow_runs: recentRunsList });

  const jobsList = options.jobs ?? validJobs();

  const jobsPayload =
    options.jobsRaw ?? JSON.stringify({ total_count: jobsList.length, jobs: jobsList });

  const annotationsPayload =
    options.annotationsRaw ?? JSON.stringify(options.annotations ?? validAnnotations());

  const artifactsPayload = options.artifactsRaw ?? validArtifacts();

  writeFileSync(join(dir, "run.json"), JSON.stringify(runPayload));
  writeFileSync(join(dir, "recent.json"), recentRunsPayload);
  writeFileSync(join(dir, "jobs.json"), jobsPayload);
  writeFileSync(join(dir, "annotations.json"), annotationsPayload);
  writeFileSync(join(dir, "artifacts.json"), artifactsPayload);

  const attempt = options.runAttemptEnv ?? "1";

  const fakeGh = `#!/usr/bin/env bash
set -euo pipefail
if [ "${options.apiError ? "1" : "0"}" = "1" ]; then
  echo "simulated API error" >&2
  exit 1
fi
case "$*" in
  "api repos/${REPO}/actions/runs/${RUN_ID}") cat "${join(dir, "run.json")}" ;;
  "api repos/${REPO}/actions/workflows/${WORKFLOW_ID}/runs?per_page=100") cat "${join(dir, "recent.json")}" ;;
  "api repos/${REPO}/actions/runs/${RUN_ID}/attempts/${attempt}/jobs?per_page=100") cat "${join(dir, "jobs.json")}" ;;
  "api repos/${REPO}/check-runs/${MAC_JOB_ID}/annotations") cat "${join(dir, "annotations.json")}" ;;
  "api --paginate repos/${REPO}/actions/runs/${RUN_ID}/artifacts?per_page=100") cat "${join(dir, "artifacts.json")}" ;;
  "api -X POST repos/${REPO}/actions/runs/${RUN_ID}/rerun-failed-jobs")
    touch "${rerunFlag}"
    echo "{}"
    ;;
  *) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
`;

  const ghPath = join(binDir, "gh");
  writeFileSync(ghPath, fakeGh);
  chmodSync(ghPath, 0o755);

  const script = extractRetryScript(readFileSync(RETRY_WORKFLOW_PATH, "utf8"));

  try {
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
        GITHUB_REPOSITORY: REPO,
        GH_TOKEN: "test-token",
        RUN_ID: String(RUN_ID),
        RUN_ATTEMPT: attempt,
      },
    });

    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      rerunRequested: existsSync(rerunFlag),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("release-mac-retry workflow", () => {
  it("keeps least-privilege permissions, zero checkout, and attempt-1 loop guard in workflow YAML", () => {
    const yaml = readFileSync(RETRY_WORKFLOW_PATH, "utf8");
    assert.match(yaml, /workflows:\s*\["Release"\]/);
    assert.match(yaml, /actions:\s*write/);
    assert.match(yaml, /checks:\s*read/);
    assert.doesNotMatch(yaml, /actions\/checkout/);
    assert.doesNotMatch(yaml, /contents:/);
    assert.doesNotMatch(yaml, /secrets\./);
    assert.match(yaml, /run_attempt == 1/);
  });

  it("retries an unacquired macos-15 timeout on a scheduled Release run", () => {
    const res = runRetryWorkflow();
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.rerunRequested, true);
  });

  it("retries an unsuperseded same-repo PR dry run timeout even with empty pull_requests and newer skipped or fork runs", () => {
    const prRun = validRun({
      event: "pull_request",
      head_branch: "ci/release-fast-compression",
      pull_requests: [],
    });

    const newerSkippedSamePr = validRun({
      id: RUN_ID + 1,
      event: "pull_request",
      head_branch: "ci/release-fast-compression",
      conclusion: "skipped",
      pull_requests: [],
    });

    const newerForkPr = validRun({
      id: RUN_ID + 2,
      event: "pull_request",
      head_branch: "fork-branch",
      head_repository: { id: 99999, full_name: "fork-owner/MrStreamer" },
      pull_requests: [],
    });

    const res = runRetryWorkflow({
      run: prRun,
      recentRuns: [newerForkPr, newerSkippedSamePr, prRun],
    });

    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.rerunRequested, true);
  });

  for (const [label, opts] of [
    ["second attempt env", { runAttemptEnv: "2" }],
    ["stale run now on attempt 2", { run: validRun({ run_attempt: 2 }) }],
    ["run concluded cancelled instead of failure", { run: validRun({ conclusion: "cancelled" }) }],
    [
      "fork pull_request run",
      {
        run: validRun({
          event: "pull_request",
          head_repository: { id: 999, full_name: "fork-owner/MrStreamer" },
          pull_requests: [{ number: 1206 }],
        }),
      },
    ],
    [
      "superseded by newer scheduled Release run",
      {
        recentRuns: [validRun({ id: RUN_ID + 10, event: "schedule" }), validRun()],
      },
    ],
    [
      "scheduled run superseded by newer main workflow_dispatch",
      {
        recentRuns: [
          validRun({ id: RUN_ID + 10, event: "workflow_dispatch", head_branch: "main" }),
          validRun({ event: "schedule" }),
        ],
      },
    ],
    [
      "main workflow_dispatch superseded by newer scheduled Release run",
      {
        run: validRun({ event: "workflow_dispatch", head_branch: "main" }),
        recentRuns: [
          validRun({ id: RUN_ID + 10, event: "schedule", head_branch: "main" }),
          validRun({ event: "workflow_dispatch", head_branch: "main" }),
        ],
      },
    ],
    [
      "truncated workflow_runs page containing only current run",
      {
        recentRunsRaw: JSON.stringify({ total_count: 5, workflow_runs: [validRun()] }),
      },
    ],
    [
      "superseded by newer workflow_dispatch on same branch",
      {
        run: validRun({ event: "workflow_dispatch", head_branch: "main" }),
        recentRuns: [
          validRun({ id: RUN_ID + 10, event: "workflow_dispatch", head_branch: "main" }),
          validRun({ event: "workflow_dispatch", head_branch: "main" }),
        ],
      },
    ],
    [
      "superseded by newer same-PR dry run",
      {
        run: validRun({
          event: "pull_request",
          head_branch: "ci/test",
          pull_requests: [{ number: 1206 }],
        }),
        recentRuns: [
          validRun({
            id: RUN_ID + 5,
            event: "pull_request",
            head_branch: "ci/test",
            pull_requests: [{ number: 1206 }],
          }),
          validRun({
            event: "pull_request",
            head_branch: "ci/test",
            pull_requests: [{ number: 1206 }],
          }),
        ],
      },
    ],
    [
      "incomplete recent runs window (does not reach current run id)",
      {
        recentRuns: [
          validRun({
            id: RUN_ID + 50,
            event: "pull_request",
            head_branch: "other-branch",
            pull_requests: [{ number: 9999 }],
          }),
        ],
      },
    ],
    [
      "another job also failed (Release test failure)",
      {
        jobs: validJobs({}, [
          {
            id: 99,
            name: "Release test",
            conclusion: "failure",
            runner_id: 22,
            runner_name: "r99",
            steps: [{}],
          },
        ]),
      },
    ],
    [
      "no matching Package mac-arm64 job",
      {
        jobs: [
          {
            id: 1,
            name: "Package linux-x64",
            conclusion: "success",
            runner_id: 11,
            runner_name: "r1",
            steps: [{}],
          },
        ],
      },
    ],
    [
      "duplicate Package mac-arm64 jobs",
      {
        jobs: [...validJobs(), validMacJob({ id: MAC_JOB_ID + 1 })],
      },
    ],
    [
      "Package mac-arm64 compile failure conclusion",
      { jobs: validJobs({ conclusion: "failure" }) },
    ],
    ["assigned runner_id", { jobs: validJobs({ runner_id: 42 }) }],
    ["null runner_id", { jobs: validJobs({ runner_id: null }) }],
    ["assigned runner_name", { jobs: validJobs({ runner_name: "GitHub Actions 42" }) }],
    ["null runner_name", { jobs: validJobs({ runner_name: null }) }],
    ["non-empty steps", { jobs: validJobs({ steps: [{ name: "Set up job" }] }) }],
    ["null steps", { jobs: validJobs({ steps: null }) }],
    ["wrong runner label", { jobs: validJobs({ labels: ["ubuntu-24.04"] }) }],
    [
      "missing acquisition-timeout annotation",
      { annotations: validAnnotations("The operation was canceled.") },
    ],
    [
      "existing release-mac-arm64 artifact",
      {
        artifactsRaw: JSON.stringify({
          total_count: 1,
          artifacts: [{ name: "release-mac-arm64-0.0.25-nightly.20261229.692", expired: false }],
        }),
      },
    ],
    [
      "existing expired release-mac-arm64 artifact",
      {
        artifactsRaw: JSON.stringify({
          total_count: 1,
          artifacts: [{ name: "release-mac-arm64-0.0.25-nightly.20261229.692", expired: true }],
        }),
      },
    ],
  ] as const) {
    it(`skips retry on ${label}`, () => {
      const res = runRetryWorkflow(opts);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.rerunRequested, false);
    });
  }

  for (const [label, opts] of [
    ["non-array workflow_runs", { recentRunsRaw: '{"total_count":1,"workflow_runs":null}' }],
    ["null entry in workflow_runs", { recentRunsRaw: '{"total_count":1,"workflow_runs":[null]}' }],
    [
      "workflow_runs entry missing event",
      {
        recentRunsRaw: JSON.stringify({
          total_count: 2,
          workflow_runs: [{ id: RUN_ID + 5, conclusion: "success" }, validRun()],
        }),
      },
    ],
    [
      "workflow_runs entry missing conclusion key",
      {
        recentRunsRaw: JSON.stringify({
          total_count: 2,
          workflow_runs: [{ id: RUN_ID + 5, event: "pull_request" }, validRun()],
        }),
      },
    ],
    ["non-array jobs", { jobsRaw: '{"total_count":1,"jobs":null}' }],
    [
      "truncated jobs page (total_count > length)",
      { jobsRaw: JSON.stringify({ total_count: 99, jobs: validJobs() }) },
    ],
    [
      "null entry alongside valid job",
      { jobsRaw: JSON.stringify({ total_count: 2, jobs: [null, validMacJob()] }) },
    ],
    ["non-array annotations", { annotationsRaw: "{}" }],
    [
      "null annotation alongside matching annotation",
      {
        annotationsRaw: JSON.stringify([
          null,
          {
            message:
              "The job was not acquired by Runner of type hosted even after multiple attempts",
          },
        ]),
      },
    ],
    ["empty artifacts response", { artifactsRaw: "" }],
    ["truncated artifacts response", { artifactsRaw: '{"total_count":5,"artifacts":[]}' }],
    [
      "paginated artifacts with mismatched total_count",
      {
        artifactsRaw: [
          JSON.stringify({ total_count: 2, artifacts: [{ name: "js-bundle-1" }] }),
          JSON.stringify({ total_count: 3, artifacts: [{ name: "release-win-x64-1" }] }),
        ].join("\n"),
      },
    ],
    ["API failure", { apiError: true }],
  ] as const) {
    it(`fails closed on ${label}`, () => {
      const res = runRetryWorkflow(opts);
      assert.notEqual(res.status, 0);
      assert.equal(res.rerunRequested, false);
    });
  }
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

  const fakeGh = `#!/usr/bin/env bash
set -euo pipefail
if [ "${options.apiError ? "1" : "0"}" = "1" ]; then
  echo "simulated API error" >&2
  exit 1
fi
case "$*" in
  "api --paginate repos/${REPO}/actions/runs/${RUN_ID}/artifacts?per_page=100") cat "${join(dir, "artifacts.json")}" ;;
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
        GITHUB_REPOSITORY: REPO,
        GITHUB_RUN_ID: String(RUN_ID),
        GH_TOKEN: "test-token",
        VERSION: "0.0.25-nightly.20261229.692",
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
        artifacts: [{ name: "js-bundle-0.0.25-nightly.20261229.692", expired: false }],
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
          artifacts: [{ name: "release-mac-arm64-0.0.25-nightly.20261229.692", expired: false }],
        }),
      },
    ],
    [
      "matching expired artifact",
      {
        artifactsRaw: JSON.stringify({
          total_count: 1,
          artifacts: [{ name: "release-mac-arm64-0.0.25-nightly.20261229.692", expired: true }],
        }),
      },
    ],
    [
      "matching artifact on page 2 of paginated stream",
      {
        artifactsRaw: [
          JSON.stringify({
            total_count: 2,
            artifacts: [{ name: "js-bundle-0.0.25-nightly.20261229.692" }],
          }),
          JSON.stringify({
            total_count: 2,
            artifacts: [{ name: "release-mac-arm64-0.0.25-nightly.20261229.692" }],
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
            artifacts: [{ name: "js-bundle-0.0.25-nightly.20261229.692" }],
          }),
          JSON.stringify({
            total_count: 3,
            artifacts: [{ name: "release-win-x64-0.0.25-nightly.20261229.692" }],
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
