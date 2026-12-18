# Agent workflows

Use the stack's installed skills for the task method and this repo's `verify-mrstreamer` skill for desktop and website runtime control. Keep them separate: this repo does not vendor implementation, bug-fix, investigation, performance, review, autopilot or shipping skills.

`AGENTS.md` remains the repository policy; `CLAUDE.md` imports it. Read the project README and matching card before implementation. Runtime verification does not authorize publishing, deployment or touching a daily-driver profile. Questions are read-only.

## Choose the task method

Follow the current global `AGENTS.md` skill routing: load matching installed skills, use `html-communication` and PostPlan for substantive human plans and reports, and use `penpot` for visual options, mockups and layout comparisons before editing UI. Share the Penpot link and wait for a pick rather than building throwaway options in code or HTML.

On Forge, single PRs use the installed stock stack skills (`pr-lead`, `file-pr`, `council`, `planning`, `grilling`, `research`) and multi-ticket boards use `dispatch`, following the delivery conventions in `pr-lead/references/delivery.md`. Use `fleet-card` (`list`, `find`, `view`, `create`, `edit`, `set`) for GitHub Project cards and `gh api graphql` only for the project README. Inspect PR status and failed CI logs with T3's read-only tools (`pull_request_read`, `ci_logs`) when available, use `ci_rerun` only to retry a failed check, and fall back to `gh run view <run-id> --log-failed -R Mr-Streamer-OSS/MrStreamer` when they are absent or outside a PR. If those skills or Forge tools are absent on another machine, follow `AGENTS.md` and `docs/contributing/testing.md` directly rather than inventing a skill invocation.

For implementation or bug fixes, use the relevant desktop or website feature-map entry to reproduce and verify the changed user paths. For refactors, verify preserved behavior at those entry points. For independent review, inspect runtime evidence against the actual diff and run the relevant check when necessary. Performance work uses the existing `measure-app.ts` and comparison guidance in testing; the baseline verification helper does not measure performance. PR and release work retains its existing audit, permission and native acceptance gates.

## One project-specific skill

The maintained body, helper, feature map and maintenance loop are in `.cursor/skills/verify-mrstreamer/`, following pstack's template. `.agents/skills/verify-mrstreamer/` and `.claude/skills/verify-mrstreamer/` are small discovery entrypoints that read that same body. They contain no second workflow or copied helper. Plain files work on Windows as well as Unix, without Git symlink setup.

Use the MR Streamer checkout as the agent's workspace. A T3 thread attached to another repository will not discover MR Streamer's project-local skill. After adding the skill, refresh discovery or start a fresh agent in this checkout. No global install is needed.

Codex can invoke `$verify-mrstreamer`; Claude/Cursor can invoke `/verify-mrstreamer`. Example: "Use verify-mrstreamer to verify this playback change, including the Live TV list entry point." Normal discovery is enabled. The AGENTS pointer connects ordinary desktop coding/review tasks to the skill even when you do not name it.

## Prepare and prove

Run `pnpm check` for lint, formatting, type checks, unused code, workflows and documentation paths. `pnpm lint:fix` applies safe lint fixes with the same failure flags; run `pnpm check` after fixing. Run affected tests separately, and build before the runtime checks below.

Choose local commands or Forge's boat.dev VMs (`fleet-boat-bench`) by weight:

- **Local (on Forge or any contributor machine):** targeted tests beside your change (`pnpm vitest run <file>`), formatting (`pnpm fmt:check`) and documentation path checks (`node scripts/docs-references.ts`). Off Forge, run the full `pnpm check`, `pnpm test`, builds and desktop or website verification directly in your checkout (prefix desktop runs with `xvfb-run -a` on headless Linux):

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm verify:desktop doctor
pnpm verify:desktop live-tv
```

- **Forge (`fleet-boat-bench`):** run full checks and suites (`pnpm check && pnpm test`), production builds, and built-app desktop or website verification on one held boat.dev VM per PR so Forge stays free for parallel agents. Commit changes before sending them to the VM, pass uncommitted journey modules or inputs with `--in`, copy `.local/verification` to `$FLEET_OUT` even on failure while preserving the exit status, retrieve it with `--out` (kept beside `--in`, never inside it), and release the VM when finished (omit `xvfb-run` under `fleet-boat-bench exec --record`, which sets `DISPLAY`):

```sh
fleet-boat-bench hold --label <ticket> --ttl 7200 HEAD
fleet-boat-bench exec --vm <vm-id> HEAD -- 'pnpm check && pnpm test'
fleet-boat-bench exec --vm <vm-id> --out .local/boat-verify HEAD -- \
  'pnpm build && { xvfb-run -a pnpm verify:desktop live-tv; rc=$?; [ -d .local/verification ] && cp -r .local/verification "$FLEET_OUT/"; exit $rc; }'
fleet-boat-bench release <vm-id>
```

Other baseline scenarios are `subscriptions`, `titles` and `watchlist`. Each starts a real built app against fake provider/TMDB services, captures UI and side effects, then tears down its isolated instance. Evidence remains in gitignored `.local/verification/`.

A ticket's evidence run reads [evidence runs](../../.cursor/skills/verify-mrstreamer/references/evidence-runs.md) before its first launch. A path no scenario drives becomes a journey module for `pnpm verify:desktop journey <module>`, and that reference names each cause that stopped earlier runs.

Inspect the relevant feature entry before treating a baseline as acceptance. For website changes, build with `pnpm build:marketing`, then use collaborative preview or, when unavailable, `xvfb-run -a pnpm verify:website` (run on the held boat.dev VM on Forge). The website entry documents routes, responsive checks, link proof and limits.

Use the installed `planning` and `grilling` skills when scope, module boundaries or multi-ticket sequencing need agreement before implementation.

Use the installed `mac-mini` skill for native macOS checks, including its `onmac` synchronization, `onmac-job` queued installs and builds, and installed `cua-driver` controls. The verification skill has checkout-scoped command recipes and evidence pull/cleanup guidance. Real subscriptions, native audio/GPU behavior, installers/updates and TV receivers still need their own documented checks.

Keep the relevant feature entry current in a product change. To audit the entire map, ask "Use verify-mrstreamer to maintain its feature map" and follow its maintenance reference. This reuses the same skill and adds no global workflow or recurring schedule.

## Automated PR reviews

CodeRabbit and Cubic supplement CI and the independent-review gates. Use the free public OSS review path only, with no paid seats, overflow, API capacity or trial-dependent tools. Each PR gets one hosted bot round on the head its lead files. Collect its checks and findings, then batch corrections into one push. Later heads wait on checks only; local review and proof still cover any fixes.

CodeRabbit reviews at PR opening. Leave automatic incremental reviews off and do not manually re-trigger a skipped review, including on repositories below 10 stars. If its free allowance skips the review, the gate counts it as done 15 minutes after green checks with no review. Such PRs use three independent local reviews, plus local Cubic where installed; when Cubic is unavailable, the three independent local reviews satisfy the local review gate and the PR records that Cubic was unavailable. Record which hosted bots did not review and why; a passing rate-limit status is not a completed review. Keep its existing generated/binary filters and pnpm-lockfile inclusion. Fixes, generated tests/docstrings, its "Prompt for AI Agents" sections, automated approval and merge remain disabled. Reviewers use AGENTS.md; CI owns formatting and lint.

Cubic is manual-only and excludes the test/fixture paths in `cubic.yaml`. After local checks, applicable runtime proof and independent reviews, request its one review of the filed head when the free allowance is available. Batch any resulting fixes and let later heads wait on checks rather than requesting incremental or full repeats. When the free hosted allowance is unavailable (it ran out on 1 November 2026), continue with three independent local reviews (plus local Cubic where installed) and record that hosted/local Cubic was unavailable. Keep auto-fix, auto-approval and Ultrareview disabled.

Before accepting the hosted round, confirm its reviewed head matches the filed head and inspect skipped paths. The recorded first round remains sufficient for later corrected heads under the checks-only policy. Local reviews and proof cover the retained changes. Verify every finding against the source, fix real defects and record a written disposition for false positives or declined suggestions, including threads the bots resolve automatically. For an excluded-only PR, record that Cubic has no retained diff rather than claiming it completed a review.

For CodeRabbit configuration changes, inspect the configuration source and effective settings recorded by the bot; a skipped review does not prove the candidate configuration was applied. Cubic reads `cubic.yaml` only from default `main`, so its configuration PR uses the old main settings. Validate the candidate against the live official JSON schema before merging, then inspect effective settings and validation errors after merge. Invalid Cubic YAML falls back to dashboard settings, so a completed review alone does not prove the YAML applied.

On the next genuine PR after the configuration merges, record the default-branch configuration SHA, effective settings, changed and skipped paths, whether the opening review ran or was skipped, absence of incremental push reviews, and any completed review's head on its matching project card. Record the completed filed-head baseline or the documented quota skip; later heads use the checks-only gate. Confirm free public entitlement without relying on a trial. Do not seed defects or open a throwaway PR to get a bot comment. Required-check or branch-protection changes need known check names and separate maintainer approval.

References: [CodeRabbit review limits](https://docs.coderabbit.ai/management/plans), [path-filter overrides](https://docs.coderabbit.ai/configuration/path-instructions), [Cubic configuration](https://docs.cubic.dev/configure/cubic-yaml), [manual-review FAQ](https://docs.cubic.dev/ai-review/ai-review-settings#faq), [review commands](https://docs.cubic.dev/ai-review/interactive-comments#trigger-reviews) and [public fair use](https://docs.cubic.dev/account/ai-review-usage).
