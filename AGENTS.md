# Mr. Streamer

Desktop IPTV player, docs indexed in `docs/README.md`. Read [agent workflows](docs/contributing/agent-workflows.md) before coding, review or CI work. Use [verify-mrstreamer](.cursor/skills/verify-mrstreamer/SKILL.md) to launch and prove player and website changes, and keep the feature-map entry you relied on current. Questions stay read-only.

## Board

The [GitHub project](https://github.com/orgs/Mr-Streamer-OSS/projects/1) is the planning authority. On Forge use `fleet-card`, elsewhere `gh api graphql`, which also reads the project README. Never run `gh project item-list`: it drains the shared rate limit.

- Asked to implement something specific, find its card first. If none matches, scope the request, then create a draft card with scope, acceptance, the platform's next release (project README) and Status Planned before implementing.
- Without a specific request, take a Planned card that has a Release, has its prerequisites met and isn't Blocked or archived.
- A card with only a title gets a small `$grilling` session on scope and acceptance before Development. Once confirmed, rename it to the agreed outcome and write both on it.
- Only the dispatcher changes Status; leads leave it alone. Development starts at dispatch, Implemented when the PR is filed, Done at merge or accepted outcome. Tested is only a ready PR held on purpose. Backlog stays empty. Meta is for release, platform umbrella, running plan and long-running track cards: the dispatcher moves them there from Planned before dispatching, and nobody takes them as tickets.
- Blocked is a separate field. Set it only while a card needs another card's implementation, and link that card in the body.
- Plan, decisions, PR, evidence and acceptance live on the feature's one draft card, and each ticket card has an `Owns:` line for the paths it changes. PostPlan links go only there. Repository Issues are bugs only.
- Each version has one `Release <version>` card. When you plan for a version without one, create it as a draft with that Release and Status Planned, assigned to a maintainer, with the newest release card's checklist unticked. Publishing stable needs a maintainer's approval.

## Changes

- On Forge, run full suites, production builds and built-app verification on a boat.dev VM (`fleet-boat-bench`) and wrap Mac mini installs and builds in `onmac-job`. Keep focused tests local.
- Smoke live TV changes in the real app per [testing](docs/contributing/testing.md). Everything else uses the fake provider and TMDB.
- See each new or changed test fail with the behavior it protects broken, then pass. Keep an assertion unless its behavior is gone. Tests clean up what they make, restore what they change and wait for observed state, not a fixed time.
- A failed read is not an empty or default value, and a failed write is not a save: keep the existing data, say what failed and leave it retryable.
- Provider logins and stream URLs stay in gitignored `.local/`, never in commits, logs, fixtures, evidence or chat.
- Docs, comments and feature-map entries say what the code does now, for each version they cover. `node scripts/docs-references.ts` checks backticked folder paths in Markdown.
- UI is true black, white text, minimal copy.
