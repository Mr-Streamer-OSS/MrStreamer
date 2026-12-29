# Secretless validation contract

After checking out the exact candidate and trusted validation tools, call this composite action
with `part: check`, `test`, or `website`, and a unique `report-name` when calling more than once.
Run Check and Test in separate jobs, bounded at 10 and 15 minutes; Checks bounds each test shard at
15 minutes and its merging Test at 10. Check includes the production desktop build and workflow validation. A pull request that only adds or edits Markdown and images outside Test's and Website's inputs doesn't call this action: its Check runs `pnpm fmt:check` and `node scripts/docs-references.ts`.
The full pnpm store and pnpm's `lockfile-verified.jsonl` are cached under `pnpm-store-v2-full-*` keyed on the root and Android lockfiles, `package.json` and `pnpm-workspace.yaml`. `Check` (which installs both root and Android dependencies) is the sole writer, so filtered installs (`website`, `test-shards`) and shards read it without overwriting it with a partial store. Check also installs the independently locked Android app with `pnpm install --frozen-lockfile --ignore-scripts`
in `apps/android` and runs `pnpm exec tsc --noEmit -p .` there. This keeps the desktop graph
separate, uses the root-installed compiler on PATH, and skips Android on historical candidates without its package manifest.

Test preserves the full suite, multimedia setup, JSON artifact and completeness gate,
and installs ffmpeg alongside Node and the dependencies. Only the shard running
`apps/ios/test/native-fixtures.test.ts` (or an unsharded run) restores
the native fixture's encoded media from an Actions cache keyed by the ffmpeg version hash and the
fixture's sources (with prefix fallback for unchanged pieces), and saves it after a passing run that encoded it; each piece's name hashes its
ffmpeg command, inputs and version, so the fixture copies only a piece made by the same command
and encodes any other. Website
requires only a read-only `GH_TOKEN` for release history. There are no signing or publishing steps.

Checks splits Test across runners. `part: test` with `shard: <index>` and `shards: <count>` runs
one Vitest shard (`--shard`) with the same multimedia setup, and uploads its blob report,
report name and validation identity as `test-shard-<report-name>-<index>`, replaced by a rerun of
that shard. The job named Test then calls `part: test-shards`: `.github/scripts/test-shards.ts`
requires each shard 1 to `<count>` of its report name exactly once, with a blob, Vitest merges the
blobs into the usual `test-results-<report-name>-<attempt>` report, with each file's seconds beside
it as `test-durations.json` for the shard split, and the same completeness gate judges the union.
`part: test-shards` installs only the root's dependencies, which the merge needs.
Its identity output is the shared identity of every shard and its own runner, or empty when they
differ, which refuses reuse without failing Test. The caller must also fail Test unless every
shard job succeeded, and when the run was cancelled. Release fallback keeps the whole
`part: test` in one job.

The caller must execute trusted action code: when validating an older candidate (`inputs.sha` differs from `github.workflow_sha`), check out the workflow's
reviewed tools separately into `.local/validation-tools` (at minimum `.github`,
`scripts/test-durations.ts`, `packages/contracts/src/json.ts` and
`packages/contracts/src/callable.ts`, which the merge reporter and validation typecheck load; a sparse checkout of actions alone is insufficient)
and refer to that action path. When `inputs.sha` is empty (PR, push to main, or manual dispatch),
the primary checkout is already `github.workflow_sha` and runs `.github/actions/validation` directly. Run from the
candidate workspace.
Do not load validation code from arbitrary forks in a privileged release workflow.

`node .github/scripts/validation-evidence.ts record <file>` records schema version 1,
exact checked-out `sha`, `identity`, `profile: desktop-v1` and `results: {check,test,website}` plus per-job `identities`.
Results come from job conclusions via CHECK_RESULT, TEST_RESULT and WEBSITE_RESULT.
CHECK_IDENTITY, TEST_IDENTITY and WEBSITE_IDENTITY carry the action outputs from the jobs that
actually validated. Missing or mismatched Check/Test identities refuse reuse, including image
rollouts between jobs. The collector never substitutes its own runner for a validation runner. A skipped
Test is recorded as skipped and cannot satisfy the desktop profile. The identity hashes validation
inputs, effective trusted tooling, lockfile, package manager declaration, actual Node version, OS/architecture and runner image.
Main always checks its actual merged source; PR evidence is diagnostic only.

Release consumers find the immutable `validation-<report-name-or-run-id>-<attempt>` artifact on a completed
Checks run, authenticate its repository, workflow path, event, branch, source SHA and conclusion
against GitHub's API, and download that exact run attempt's artifact. Never take producer metadata
from the artifact itself. Do not accept artifacts from a different run, an expired/missing artifact,
a fork, a PR, a failed/cancelled run or an untrusted workflow revision. The consumer must verify
that the producing workflow revision is trusted under its release policy before accepting evidence.

Checks runs `.github/actions/validation` directly when `inputs.sha` is empty (where the primary checkout is already `github.workflow_sha`), and checks out trusted workflow tools in `.local/validation-tools` independently of the candidate when called with `inputs.sha`.
The action runs candidate checks/build/tests, and its own validation contract tests from those tools.
The Test job covers the root suite, including marketing tests; website inputs therefore select both
Test and Website. Main runs selected Website validation even though publication may also build it.
This keeps an independent secretless validation result during the Website workflow transition.

Website identity is diagnostic; the desktop-v1 reuse profile requires only Check and Test identities.
The top-level identity repeats the Check identity for lookup; `profile: desktop-v1` is recorded separately.

The test completeness gate and discovery catalogue come from the exact candidate, like its tests.
They are bound by source SHA and validation identity and remain subject to normal source review.
Using a newer trusted catalogue to judge an older candidate would change that candidate’s intended suite.

Release fallback may set `build: "false"` only when its required final versioned production
bundle gates publication. This omits only the duplicate Check build, leaving all static/workflow
checks and the full Test contract intact. Default PR/main callers keep `build: "true"`.
Fallback does not emit reusable desktop-v1 evidence: that profile still means the producer Check
and Test both executed under the recorded identities, including the default Check build.
