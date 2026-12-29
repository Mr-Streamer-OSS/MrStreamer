# CI: what runs when

> For maintainers. [Releasing](releasing.md) has the release policy; [testing](../contributing/testing.md#ci) describes acceptance.

The operational workflow set is Checks, iOS build, Release and Website.

- `checks.yml` validates every PR and push to main. Check always reports and runs its static and workflow checks in parallel (caching the pinned `actionlint`/`shellcheck` archives and Prettier's content-hashed cache), starting the desktop production build once formatting, lint and unused-code checks finish, except on a pull request that only adds or edits Markdown and images outside Test's and Website's inputs: there Check runs formatting and documentation path checks (`pnpm fmt:check` and `node scripts/docs-references.ts`). Test and Website use conservative input selection; unknown inputs run both. Main validates its actual merged source. PR evidence is diagnostic only. Test runs as six shards merged into the one Test status, described [below](#test-shards).
- **iOS types and bundle** runs in Checks for iOS code, shared packages, toolchain changes, desktop test and script inputs, the marketing demo manifest and unknown changes. It uses both frozen installs, checks the app and scripts separately, then exports the iOS entry with Metro on Linux. See [the local commands](../../apps/ios/README.md#its-own-install). This job uses no signing credentials. Desktop release validation keeps its own evidence and does not request this job.
- **iOS simulator build** (`ios-build.yml`) compiles the iPhone app on pull requests and pushes to main that change its packages, lockfile, Expo config, patches or native modules, with a pinned Xcode on GitHub's standard Xcode 27 runner. Checks' export bundles only the JavaScript, so it can't notice native code that no longer compiles. It has no secrets and signs nothing. It isn't required for merging. When GitHub cancels a queued attempt after 15 minutes without assigning a Mac runner, `ios-build-retry.yml` verifies via the GitHub API that the run is still on attempt 1, is not superseded by a newer run, had no runner assigned, ran zero steps, targeted `xcode-27`, and carries the acquisition-timeout annotation, then automatically requests one `rerun-failed-jobs` so the original check and run can turn green; it never retries a compile failure, a concurrency cancellation, or a job that acquired a runner.
- `release.yml` plans one candidate, authenticates prior Checks evidence or runs secretless fallback, builds one versioned shared JS bundle, packages native targets and sources, performs installed checks, then publishes when authorized by the selected operation. Dry runs publish nothing.
- `website.yml` owns website builds and publication. A workflow-only merge cannot deploy the production website. A stable version commit receives an explicit Website handoff after finalization because workflow-token pushes start no new workflow.

## Candidate and validation

Plan resolves the full product source SHA, version and tag once. Stable requires an explicitly tested published nightly and rebuilds that source with the Stable version even when main has newer commits. It never builds a second nightly. Promotion ancestry and version ordering remain checked by the planner and Windows upgrade resolver.

Release's validation job searches exact-source main push Checks runs. It waits at most five minutes for an in-flight match. Reuse requires API-authenticated repository, event, branch, workflow, source, conclusion and current attempt, unexpired immutable artifact identity, trusted main ancestry, identical trusted validation tooling and matching effective input/toolchain/image identities. Missing, failed, cancelled, foreign, expired or incompatible evidence runs fallback. Signed/versioned packages never satisfy source validation.

Fallback runs the shared validation action with separate Check and Test jobs and their existing 10/15-minute bounds. Only the Check production build is omitted: Release's required final versioned bundle supplies that build. PR/main Check keeps its default build, apart from those docs-only pull request formatting and documentation path checks. Test retains default discovery, workers, retries, timeouts, multimedia setup, JSON report and candidate completeness gate. See the [shared action contract](../../.github/actions/validation/README.md).

The bundle is built once per candidate. Linux, macOS and Windows package independently after it. MSIX begins after Windows and Snap begins after Linux, each without waiting for the other platforms. If macOS packaging is cancelled after 15 minutes without acquiring a `macos-15` runner, `release-mac-retry.yml` (`workflow_run`, zero checkout, zero secrets, `actions: write` and `checks: read`) verifies via GitHub's API that the run is still on attempt 1, is not superseded by a newer Release run, had every other job succeed or skip, had `Package mac-arm64` end `cancelled` with zero runner assignment, zero steps, the `macos-15` label and the acquisition-timeout annotation, and has no existing `release-mac-arm64-*` artifact before requesting one `rerun-failed-jobs` so `Package mac-arm64` and its eligible downstream jobs (including publication on `main`) re-run and the Release run can finish green; in addition, `package-mac/action.yml` refuses to re-sign on `run_attempt > 1` if `release-mac-arm64-<version>` already exists on the run. Stable installed-upgrade proof runs beside packaging and gates publication. Source archives, receipts, checksums, native integrity, signatures, app and DMG notarizations, installed checks and their historical version guards remain mandatory as documented in [releasing](releasing.md).

## Test shards

Checks runs the unchanged suite as six `Test shard <n>` jobs, each a standard runner with the same setup, multimedia tools and Vitest settings, running `pnpm test --shard=<n>/6`. `test/sequencer.ts` splits the files by the seconds `test/durations.json` records for each: longest first, each to the shard with the fewest seconds so far, so every shard computes the same split and each file runs in exactly one. A file the table doesn't name counts as its median file. Each shard, and every other run, starts its longest files first. Each test job installs ffmpeg alongside Node and the dependencies. Every shard runs to the end even when another fails, and uploads its Vitest blob report.

The iOS native fixture test (`apps/ios/test/native-fixtures.test.ts`) serves about 97 MB of silent media its server encodes with ffmpeg, which took most of three minutes on a shard. Only the test shard that includes `apps/ios/test/native-fixtures.test.ts` (or an unsharded run) restores it from the `fixture-media-v2-<os>-<arch>-<ffmpeg version hash>-<fixture sources hash>` Actions cache into `.local/fixture-media`, which the server reads as `FIXTURE_MEDIA_CACHE`, and saves it after passing. A kept piece's name hashes its ffmpeg command, inputs and version (`apps/ios/scripts/native-fixtures/media.ts`), so the server copies only the same piece and encodes any other; a prefix restore reuses unchanged pieces when one fixture changes, while a full miss after a new ffmpeg build encodes everything once (taking about 165 seconds longer). An older release candidate without the variable encodes as before.

Validation jobs share a full pnpm store cache (`pnpm-store-v2-full-*`) alongside pnpm's `lockfile-verified.jsonl` cache; `Check` (which installs both root and Android dependencies) is the sole writer of that key, so filtered installs (`Website` and `Test` merge) and shards read it without overwriting it with a partial store.

The table holds each file's import, setup, hooks and tests, from a hosted run's shards. Test writes a fresh one from every merge, `test-durations.json` in the `test-results-<run id>-<attempt>` artifact. Refresh the committed table from a green run when the shards drift apart, as new or grown test files shift the work:

```sh
gh run download <run id> -R Mr-Streamer-OSS/MrStreamer -n test-results-<run id>-<attempt> -D .local/ci-report
cp .local/ci-report/test-durations.json test/durations.json
```

Test, the required merge status, then merges the blobs into the same `test-results-<run id>-<attempt>` JSON report a whole run writes and holds that union to `scripts/ci-test-results.ts`: every test file once, with tests, each passed. It installs only the root's dependencies, which the merge needs, and its log shows only failed tests' output; the shards' logs have the rest. Test fails when any shard failed, timed out, was cancelled or skipped, when a shard's report is missing or doubled, or when the union misses a file. After a failed shard it still merges and uploads what the shards reported, so the failure keeps its report. A cancelled run never passes Test: it fails at its first step or, when GitHub starts it after the cancellation, on the missing or unsuccessful shards. When the inputs leave desktop out, the shards and Test skip together, as Test did before. Test's validation identity is recorded only when every shard and the merge ran under the same one; otherwise Test can still pass but Release won't reuse that run.

A shard that failed can be rerun alone with "Re-run failed jobs" while the shard blobs are kept, seven days: it replaces its own blob, and Test merges it with the other shards' earlier results from the same run and commit. After that, "Re-run all jobs". Release fallback runs the whole suite in one Test job, unsharded.

## Operations

| Operation         | Entry point                                                          | Result                                                                                                                           |
| ----------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Automatic nightly | Daily 03:17 UTC                                                      | Latest nightly published on an earlier UTC day, only desktop release-input changes across the full range; unknown inputs qualify |
| Manual nightly    | Release on main, operation release, channel nightly                  | Immediate one-candidate build                                                                                                    |
| Stable            | Release on main, operation release, channel stable, nightly selected | Rebuild selected source, upgrade proof, publish                                                                                  |
| Dry run           | Same-repository PR label `release dry run`, or manual dry-run        | Signed nonpublishing packages, UI proof, MSIX and receipts, kept 14 days                                                         |
| Feed repair       | Release on main, operation feed                                      | Regenerate existing releases' feed without packaging; allow-regress is explicit                                                  |
| Store             | Release on main, operation store                                     | Preflight/status/submit an existing release package; no rebuild                                                                  |
| Installed upgrade | Release on main, operation upgrade, candidate tag                    | Disposable Windows installed proof, no publication                                                                               |
| Website           | Website workflow                                                     | Independent build/delivery; stable finalization explicitly calls it                                                              |

Nightly and Stable share the release queue. Dry runs queue per PR/branch. Maintenance runs do not block packaging, and feed, Store and installed-upgrade jobs retain independent noncancelling serialization. A failed publication can leave an unpublished draft; rerunning removes only that unfinished attempt. After GitHub publication, feed and Discord failures do not undo the release. Store and website have separate outcomes.

## Trust and permissions

Product build/scripts/tests and receipts come from the candidate. Validation and setup tools come from the reviewed workflow SHA, using the primary checkout when it is already `github.workflow_sha` and separate `.local/validation-tools` or `.workflow` checkouts when validating another candidate SHA. Privileged publication jobs run workflow tools, never arbitrary fork validation code. Source validation jobs have read-only access; validation lookup additionally reads Actions artifacts.

The bundle reads TMDB and public analytics inputs; dry runs compile capture off. Only macOS signing reads signing/notarization secrets. Feed retains the `github-pages` environment and Pages permissions. Store preflight checks its kill switch and branch restrictions before any job names `microsoft-store`; only its final step reads the credential. Website retains its own `marketing-production` environment. The Snap Store gate requires the `snap-store` environment to allow only `main`. Only the Edge and Stable steps receive its `SNAP_STORE_LOGIN_MAIN` secret. Installation and playback run on a separate Ubuntu runner without Store credentials. See [Snap Store delivery](../../packaging/snap/README.md#store-delivery).

`pnpm actionlint` checks the workflow and shell contracts. `test/release.test.ts` covers public planning/publication rules; `test/publication-guard.test.ts` evaluates real publication job conditions, skipped fallback handling, failures, PR/dry-run boundaries and the independent Website decision steps. Source checks and local proof do not establish actual publication integration. That requires separately approved maintainer acceptance.

Changes to Release workflow or shared packaging actions require a signed nonpublishing PR dry run
on the final reviewed head before merge acceptance. A PR head cannot prove main-push validation
reuse; retain that actual Checks-to-Release handoff on the maintainer acceptance card for the next
approved operation, without publishing solely to fill proof.

Test JSON reports remain seven days. Dry-run packages, receipts and native/UI evidence remain
14 days. Published-run packages/receipts stay three days, with Store packages 90 days; the shared
JS bundle stays one day. Failed native profiles keep their existing seven-day bounds.

| Workflow/operation | Inputs                                                               | Credentials and environments                                                                                            |
| ------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Checks             | Called legacy contract: sha, report-name                             | Read-only source; Website part reads release history                                                                    |
| Release candidate  | operation=release, channel, nightly, version, dry-run                | Bundle TMDB_API_KEY; POSTHOG_PROJECT_TOKEN/HOST only enable capture outside dry runs                                    |
| macOS packaging    | Resolved candidate source/version                                    | MAC_CERTIFICATE_P12/PASSWORD, APPLE_API_KEY_P8/ID/ISSUER, APPLE_TEAM_ID                                                 |
| Feed maintenance   | operation=feed, allow-regress                                        | Read contents, write Pages/id-token; github-pages environment                                                           |
| Store maintenance  | operation=store, store-action, version, draft, draft-metadata-sha256 | STORE_AUTOMATION_ENABLED; microsoft-store holds STORE_CLIENT_SECRET and STORE_TENANT_ID/CLIENT_ID/CLIENT_SECRET_EXPIRES |
| Installed upgrade  | operation=upgrade, candidate, candidate-sha                          | Read-only, no secrets                                                                                                   |
| Website            | deploy                                                               | MARKETING_DEPLOY_ENABLED and public analytics variables; marketing-production holds VERCEL_TOKEN/ORG_ID/PROJECT_ID      |

Maintenance with dry-run selected deliberately performs no operation and remains green. Choose
operation=release for signed nonpublishing packaging proof. The MSIX checksum is exposed only
after installed acceptance, upload and receipt succeed, independently of job-level error tolerance.
