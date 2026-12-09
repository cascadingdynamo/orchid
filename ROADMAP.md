# Orchid roadmap

Orchid now develops itself: this file is the orchestrator's work list. Each `##` phase is a GitHub milestone with the same title; each `###` under it is a task, linked to the issue it names. The order shows dependencies: a task waits only for the work it needs, and independent tasks run in parallel. This is the plan the owner approved on 2026-12-07.

**Built so far (PRs #1 to #8, #15).** Discord control, the ledger and CLI, hooks and `orchid init`, the supervisor with clears and checkpoints, scheduling with streams and usage limits, GitHub as the record, live updates with rollback, the plugin and skills, maintenance budgets, doc checks, `orchid setup` and `doctor`, releases, Discord channels by id, one account across projects, `orchid adopt`, and GitLab and Gitea beside GitHub. CI runs on Ubuntu and Windows. Everything is tested offline against fakes.

**After the roadmap** (owner, 2026-12-07; see [the decision](docs/decisions/2026-12-07-after-the-roadmap.md)). Bug and security fixes are always welcome. Reliability and maintainability improvements need evidence. New features are deferred by default. Architectural changes are driven by research or a measured shortcoming. The first project after the roadmap is a small Markdown link checker that Orchid builds by itself, as the real-run evidence for [architectural completeness](docs/decisions/2026-12-07-architectural-completeness.md) ([#133](https://github.com/cascadingdynamo/orchid/issues/133)).

**Releases** (owner, 2026-12-08; see [the decision](docs/decisions/2026-12-08-incremental-pre-v1-releases.md)). Before v1, releases follow verified progress on main: a 0.x minor or patch is cut when verified work lands, not at the end of a phase. Independent work runs in parallel, and nothing is held back or left idle to make a version. v1.0.0 comes after the roadmap is done and every open bug issue is resolved, and it needs the owner's OK.

**Later, not scheduled.** These are not tasks: agents don't pick them up, and each becomes one only when the owner schedules it.

- [#84](https://github.com/cascadingdynamo/orchid/issues/84) A recurring outside audit of Orchid's merged work, not run by Orchid.
- [#14](https://github.com/cascadingdynamo/orchid/issues/14) Tune job sizes and the usage forecast, after #133 gives real-run data.
- [#9](https://github.com/cascadingdynamo/orchid/issues/9), [#25](https://github.com/cascadingdynamo/orchid/issues/25), [#26](https://github.com/cascadingdynamo/orchid/issues/26) Real-machine runs: phase 11 against real services (part of the #133 run), Orchid supervising its own repo, and the phase 9 and 10 checks.
- [#28](https://github.com/cascadingdynamo/orchid/issues/28) Look at the largest files where the signals justify it. Done when: each module touched has one job, judged by review; size tiers are hints for where to look (docs/guide/building-well.md#file-size, #139), never a limit or target.
- [#29](https://github.com/cascadingdynamo/orchid/issues/29) Real GitLab and Codeberg runs.
- [#14](https://github.com/cascadingdynamo/orchid/issues/14) Tune job size thresholds and the usage forecast from real runs.
- [#13](https://github.com/cascadingdynamo/orchid/issues/13) Refine decision topics backfilled from titles.
- [#11](https://github.com/cascadingdynamo/orchid/issues/11) Count `/name` skills the owner types.

Later ideas, not tasks yet: more forges (Bitbucket, Azure DevOps, SourceHut, Gerrit-style hosts), ChatGPT and Codex as a backend, and Telegram or other chat apps. The session runner and `ChatClient` interfaces stay clean for them.

## A. Part 2 fixes

Fix what the reviews of Part 2 found, by class, in shared code. No new features here.

### Main stays on the remote's real main (#89)

Detect and block, never restore: the remote's real main comes from the forge, not git config, and everything Orchid builds from main uses it. If local main or origin/main is ahead of it, Orchid reports it and refuses to land, sync, release or start streams; it never resets anything. The command parser stays only as an early warning.
Done when: each reproduced route ends with Orchid refusing and reporting, main left where the agent put it, and the owner's own commits untouched.

### A missing or unknown role gets worker rights (#105)

The daemon takes the caller's role from its environment, so a worker that unsets `ORCHID_ROLE` runs as the orchestrator. A missing or unknown role must get the lowest rights.
Done when: a test sends a socket call with no role and one with an unknown role, and both run as a worker.

### Break the import cycle between config and docs (#109)

`src/config.ts` calls `docsConfig()` at load while `src/docs/docs.ts` imports config, so importing `src/orchestrator/prompt.ts` first crashes with `DEFAULT_DOCS` before initialization.
Done when: a test imports each entry module on its own without a crash, and the cycle is gone.

### Bug batch: place names, generated-output skip, GitLab review check (#94, #50, #79)

Place names refuse a leading dash and another stream's place (#94). The generated-output skip gets corpus tests, stops `**/generated/**` matching `src/regenerated` and matches nested `dist/` folders (#50). GitLab's "changes requested" check also reads approvals and unresolved discussions (#79).
Done when: each issue's case has a test and all three issues are closed.

### Bug batch: doctor, setup and bug reports (#44, #40, #39)

`orchid doctor` stops suggesting `worktreeSetup` when it isn't needed (#44). Setup's blocking checks come from a flag on each check, not a name list in `src/setup/wizard.ts` (#40). `orchid bug add` accepts plain-text reports of bugs that aren't crashes (#39).
Done when: each issue's case has a test and all three issues are closed.

### Bug batch: stream notes, adopt's test lookup, leftovers (#38, #18, #37, #73)

A command prints a stream's notes (#38). `orchid adopt` counts a file as tested when a test imports it (#18). Starting a reviewer leaves a `verifying` task alone (#37's leftover). The FETCH_HEAD check strips `user@` from SSH remote URLs (#73's leftover).
Done when: each issue's Done when has a test and all four issues are closed.

### Bug batch: halts that say why, roadmap references, the snapshot repo (#111, #113, #117, #127)

A halted start prints its reason every time (#111). `#9` no longer matches `#94` (#113). Agents' Write tool can't edit `.orchid/backup.git` (#117). Halt alerts are saved as told only once Discord delivers them (#127).
Done when: each issue's Done when has a test and all four issues are closed.

## B. v0.1.0

### Release v0.1.0 (#27)

Once phase A is merged and main is green, cut v0.1.0 through the `release/<tag>` PR. Agents can't release: Orchid asks the owner, and only their approval tags it. It does not wait for a real supervised run.
Done when: the v0.1.0 tag and GitHub release exist, and `orchid update` on this machine finds and installs it.

## C. Windows and macOS

### Windows tests green (#16)

66 of 109 test files fail on Windows. Fix by class (temp-dir and database lifecycle, the process-spawn layer, POSIX-only shell assumptions), then make the Windows CI jobs blocking.
Done when: the Windows CI jobs pass. Making them blocking is due by the end of phase F at the latest.

### macOS in CI (#118)

Add macOS to the CI matrix, non-blocking at first, and fix what fails by class.
Done when: the macOS jobs pass. Making them blocking is due by the end of phase F at the latest.

## D. Harness discipline

This comes before new features so that every feature after it is built under rules that keep Orchid's own upkeep from outgrowing the work it supports.

### Mechanisms earn their place: rules 4 to 9 (#103)

Show the upkeep share as a trend with what it went to, as information only (4), review quiet guards with what they protect (5), no counted targets (6), workers don't edit their own Done when lines (7), run the tests before building (8), and prompt lines earn their place too (9).
Done when: the upkeep share shows its trend and what it went to and never acts, quiet guards are reviewed together with what they protect and security and verification guards are never offered for turning off, and rules 6 to 9 are in the code, prompt and brief, with tests where they can be checked.

### Review before merge for critical areas (#110)

Areas marked `"review": "before-merge"` in `docs/doc-map.json` (permissions, migrations, release, supervisor and daemon) need a passing blind review of the PR diff before it merges. The post-merge blind review stays for all.
Done when: tests show a diff touching a `before-merge` area is held until a passing pre-merge review, an ordinary diff isn't, and both still get the post-merge review.

### Orchid stops by itself when the roadmap is done (#130)

When every roadmap task's issue is closed and nothing is open, Orchid goes idle marked "roadmap done" and tells the owner once. Reproduced bug and security fixes still run; planning, features and upkeep for its own sake stop. A new roadmap task or the owner's resume starts it again.
Done when: an empty roadmap stops Orchid and tells the owner once, a bug report still becomes a fix, a feature task is refused, and a new roadmap task resumes work.

### Test concurrency that fits the machine (#150)

`orchid doctor` recommends test slots from cores and RAM; the queue admits a job only when its kind's measured peak memory is free, with the configured pool as the ceiling, and says why a job waits.
Done when: #150's Done when has tests and the issue is closed.

## E. Trust

### Per-worker sandboxes and socket identity (#106)

One session per worker, started by the daemon, each with a sandbox that can write only its own clone. A worker's identity comes from its socket, not its environment.
Done when: tests show worker A cannot write worker B's clone at the OS level, a call on A's socket claiming to be B or the orchestrator acts as A, and the old cross-clone path check is gone.

### Narrow GitHub token (#80)

Orchid acts on GitHub with a fine-grained token for the one repo (contents, pull requests, issues). The owner creates the token; Orchid reads it from the secrets file and uses it for every forge call, and `orchid doctor` warns when the login in use has admin rights.
Done when: every forge call uses the token from the secrets file, and a test shows doctor's warning for an admin login.

## F. Owner features

### Plan from the owner's intent (#97)

`orchid adopt` and `orchid setup` ask the owner for the purpose, the next release and what's out of scope; the orchestrator drafts goals, then tasks, as pieces the owner accepts, changes or drops one at a time, and no phase becomes a milestone, epic or task before that.
Done when: tests show adopt asks first and adds no task until its piece is approved.

### Referrer search before archiving, smallest form (#98)

Before an archive move, search the repo for links, relative ../ paths, symlinks and configs that point at the path, and list them on the approval card.
Done when: a test archive of a file with each kind of reference lists every one on the card.

### Block case-only name collisions, smallest form (#99)

One shared check refuses a move or write whose target differs from an existing name only by case, in the folder or the git index. `orchid adopt` and archive moves use it.
Done when: tests show adopt and archive refuse a case-only collision and name both paths.

### Hits and does not hit (#100)

Each area in `docs/doc-map.json` can list what a change there affects (`hits`) and what it doesn't (`doesNotHit`). `orchid docs check` validates them; briefs and blind review get them.
Done when: docs check rejects unknown names and warns on areas with neither list, and the brief for a task in an area shows both lists.

### Cold-agent walk test (#101)

For each doc-map area, count the reads from the entry file to that area's docs or code by following links, and warn when it takes more than three.
Done when: a test project with a deep area gets a warning naming the area, its count and the path taken.

### Spikes for lightweight, interactive exploration (#136)

Orchid considers a short spike before specifying or building when it would resolve uncertainty cheaper than rework, and runs cheap ones at its own discretion. Spikes skip production gates, never land, end done with a recorded finding (or dropped when abandoned), and share their artifacts in the spike's Discord thread; no production task follows automatically.
Done when: #136's Done when has tests and the issue is closed.

### Measure Orchid as a harness, first small version (#107)

Run a few of the same tasks under plain Claude Code and under Orchid, and record verified completion, usage, interventions, regressions and time; the #133 run can be one of them. Results are evidence, not targets.
Done when: #107's first-version Done when is met and the results are published in the repo.

### API billing as a supported option (#142)

Subscription stays the default. With `allowApiBilling`, a spending budget per project (and per account across projects) pauses Orchid through the existing pause path when reached, tells the owner once, and resumes on the owner's word or at the next budget period.
Done when: #142's Done when has tests and the issue is closed.

### Windows and macOS CI blocking (#16, #118)

The owner's deadline: by the end of this phase, the Windows and macOS jobs pass and are blocking.
Done when: `continue-on-error` is gone from `.github/workflows/ci.yml` for both, and both are required checks in the main ruleset.

## G. Look and dashboard

The owner split this from phase F on 2026-12-07 because F ran long. The CI deadline stays at the end of F.

### Use the Orchid brand kit (#23)

Apply the brand kit to the repo assets, README, dashboard, Discord and plugin, so Orchid looks the same everywhere.
Done when: #23's Done when is met and the issue is closed.

### Dashboard redesign (#161)

The dashboard answers, in order: is anything waiting on me, is everything healthy, what's moving. It updates in place instead of reloading (no jumps, no closed sections), pauses while the tab is hidden, and reserves a place beside each item waiting on the owner for the actions #167 adds, so adding them causes no re-layout. Folds in #161 (critical shown by colour alone, repeated heading). Stays one small page with no outside requests.
Done when: #161's Done when is met, the owner approves the look, and the issue is closed.

### Hosted dashboard with an off switch (#163)

An optional setting, off by default, serves the dashboard on the home network with a login; a clear switch turns it off, and while on it stays cheap (status built once per interval for all viewers). HTTPS via a reverse proxy or Tailscale, documented.
Done when: #163's Done when has tests and the issue is closed.

### Dashboard controls (#167)

The owner can act from the page (answer a question, approve, pause and resume) when Discord is off and they don't want the CLI. Actions go through the same layer as Discord's buttons, need a session secret and an origin check, and dangerous ones confirm first. Comes with or after #163, since both need login.
Done when: #167's Done when has tests and the issue is closed.

### Usage pacing: an off switch, a higher hard limit, and naming what holds work back (#232)

The owner approved this for v1 on 2026-12-08, after pacing held the #107 pilot at "fix lane only" while the owner wanted to spend toward 95% before the weekly reset. A plain `usage.mode: "off"` setting: no pace or soft throttling, so only the hard limit applies. The hard limit can be raised to about 0.98, with doctor saying plainly what happens at 100%. Optionally, a "spend freely until the reset" switch from Discord or the dashboard, which ends at the reset. `orchid status` names the setting holding work back. Doctor, setup and the dashboard show the mode.
Done when: #232's Done when has tests and the issue is closed.

### Pick models per role and task size (#242)

The owner made this a v1 requirement on 2026-12-08 ("to be resolved before v1"). The work is split in two: [#256](https://github.com/cascadingdynamo/orchid/issues/256) (stage A) adds a model per role, floors for critical work, models named by capability tier in config, and records and shows the model each session uses; [#257](https://github.com/cascadingdynamo/orchid/issues/257) (stage B, after #256) picks the model from risk, complexity and past attempts, steps up only when the cause calls for it, and routes by usage without going below the floors. #242 is done only when both are. The design below is the issue's proposal, still to discuss with the owner before building. Today one model runs everything: the orchestrator's `model` setting, or Claude Code's default, and the worker roles inherit it. Add a model per role (orchestrator, implementer, reviewer, verifier, diagnoser, blind reviewer); security and blind reviews always run on the strongest model. Optionally choose by task size and risk tier, and step up to a stronger model after a failed retry. When one model's weekly window is ahead of pace, route eligible work to another model instead of throttling streams. `orchid status`, the dashboard and Discord show each stream's model, and the ledger records it. Unset keeps today's behaviour.
Done when: #256's and #257's Done when lines have tests, and #256, #257 and #242 are closed.

### Adoption discovers commands from the project, with provenance (#249)

The owner made this a v1 requirement on 2026-12-08 ("#250, #249 are before v1 musts"), together with bug #250. The owner gave the go-ahead to build it on 2026-12-08. Adoption reads how the project already works, in order: existing config and documented commands, CI steps (excluding deploy, publish and apply), Make, Just and Task targets and package scripts, then ecosystem conventions as inferred fallbacks. Every command records its source and whether it's confirmed or inferred. Unknown technology still adopts, and queues one orchestrator investigation instead of guessing; the owner is asked only if that investigation is inconclusive. Nothing discovered runs before the owner reviews the draft, and confirmed commands reach plans, gates and release checks.
Done when: #249's Done when has fixture tests and the issue is closed.

### Ecosystem facts as one data table (#252)

The owner made this a v1 requirement on 2026-12-08 ("both 252 and 251 are valid for v1"), because v1 is a standing release and should be as stable as possible. Six separate hardcoded lists (lockfiles, sandbox registries, release version files, the adopt survey, presets, area extensions) become one data table that all of them read, which fixes the drift between them. No new ecosystems here; those are #254, post-v1. The owner gave the go-ahead to build it on 2026-12-08.
Done when: #252's Done when has tests and the issue is closed.

### Per-area technologies for mixed repos and monorepos (#251)

The owner made this a v1 requirement on 2026-12-08, with #252. Each project area gets its own technologies, install, network domains and commands, with sources from #249. A change runs the checks of the areas it touches, plus the cross-area and integration checks. Depends on #249 and #252. The owner gave the go-ahead to build it on 2026-12-08.
Done when: #251's Done when has fixture tests and the issue is closed.

### Bounded initial context for fresh sessions (#247)

The owner made this a v1 requirement on 2026-12-08 ("247 is also a v1 requirement"). Measured: a fresh orchestrator's prompt grows by about 29 tokens for every task ever (5.7k tokens at 50 tasks, 294k at 10,000), because the full task table is injected. The fix is deterministic SQL selection: active tasks, built-but-not-landed work, done dependencies of active tasks and the last 10 finished tasks, capped, plus one history line with counts and retrieval commands, and a new task-list command for the rest. No record is deleted or changed, and duplicate detection extends to finished work. Pairs with bug #248 (quadratic `status` and `stream list`). The owner gave the go-ahead to build it on 2026-12-08.
Done when: #247's Done when has tests and the issue is closed.
