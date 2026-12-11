# Orchid roadmap

Orchid now develops itself: this file is the orchestrator's work list. Each `##` phase is a GitHub milestone with the same title; each `###` under it is a task, linked to the issue it names. The order shows dependencies: a task waits only for the work it needs, and independent tasks run in parallel. This is the plan the owner approved on 2026-12-07.

**Built so far (PRs #1 to #8, #15).** Discord control, the ledger and CLI, hooks and `orchid init`, the supervisor with clears and checkpoints, scheduling with streams and usage limits, GitHub as the record, live updates with rollback, the plugin and skills, maintenance budgets, doc checks, `orchid setup` and `doctor`, releases, Discord channels by id, one account across projects, `orchid adopt`, and GitLab and Gitea beside GitHub. CI runs on Ubuntu and Windows. Everything is tested offline against fakes.

**After the roadmap** (owner, 2026-12-07; see [the decision](docs/decisions/2026-12-07-after-the-roadmap.md)). Bug and security fixes are always welcome. Reliability and maintainability improvements need evidence. New features are deferred by default. Architectural changes are driven by research or a measured shortcoming. The first project after the roadmap is a small Markdown link checker that Orchid builds by itself, as the real-run evidence for [architectural completeness](docs/decisions/2026-12-07-architectural-completeness.md) ([#133](https://github.com/cascadingdynamo/orchid/issues/133)).

**Releases** (owner, 2026-12-08; see [the decision](docs/decisions/2026-12-08-incremental-pre-v1-releases.md)). Before v1, releases follow verified progress on main: a 0.x minor or patch is cut when verified work lands, not at the end of a phase. Independent work runs in parallel, and nothing is held back or left idle to make a version. v1.0.0 comes after the roadmap is done and every supported mode's documented security, correctness and reliability guarantees hold ([Guarantees by mode](docs/guide/guarantees.md); owner, 2026-12-09, [#317](https://github.com/cascadingdynamo/orchid/issues/317)), and it needs the owner's OK. Once v0.6.0 is released, the evaluation below runs before work continues toward v1.

**Stabilization** (owner, 2026-12-09; [#317](https://github.com/cascadingdynamo/orchid/issues/317)). Bugs aren't saved for a sweep before v1. They ship throughout the remaining roadmap as focused patch releases, and v1 is where stabilization ends, not where it starts. Bugs are grouped by root cause, architectural boundary and practical impact, never by issue count. In each group, the foundational fix that ends the variants goes first, and each patch is a verified baseline for the next. There is no fixed release order. Independent groups run in parallel, and a consequential fix never waits because its task sits in a later phase. Review, verification and release rules don't change, no new feature or mechanism comes in without a stated reason, and every known bug is still resolved before v1: fixed, or labelled `hardening` under the rule below. The groups G1 to G11 are in [the grouping on #317](https://github.com/cascadingdynamo/orchid/issues/317#issuecomment-7539550375); v0.5.0 follows #338.

**Class 1: OS isolation is the control** (owner, 2026-12-09; [the decision](docs/decisions/2026-12-09-os-isolation-is-the-control.md)). The OS sandbox keeps agents from reading credentials and writing protected places. In sandboxed mode the command checks are a first filter that may only over-refuse, and they are the boundary only in restricted mode, which narrows to a "small, conservative" set of read-only operations; "everything else requires authorization". Security guarantees are tested under the real sandboxes, with restricted mode and the daemon's trusted operations tested separately. New parser extension work (#342, #376, #378, the text side of #380) is on hold "until the design lands". Deny-list gaps (#343, #327) go ahead.

**The hardening label.** A finding that breaks no documented guarantee may be labelled `hardening`, which doesn't block v1. The label needs a comment on the issue that names the documented guarantee it doesn't break, a row of [Guarantees by mode](docs/guide/guarantees.md) (for example "C, Linux") or the guide section that states it, and why. Guarantees by mode has security rows only so far, so a correctness or reliability finding can't be labelled `hardening` until rows for it are written: until then it is a defect. Without that comment the issue is a defect. A real defect is never relabelled to shrink the backlog, and a hardening issue that later turns out to break a row goes back to being a defect.

**Next release: v0.6.3.** v0.6.0 (2026-12-10), v0.6.1 and v0.6.2 (2026-12-11) have shipped. v0.6.3 is published only when its release gate, [#605](https://github.com/cascadingdynamo/orchid/issues/605), passes: every required issue in its milestone resolved and verified, the existing release gates, and one complete real development journey from start to finish on a release candidate.

**v0.6.0, as planned before its release.** The owner folded the planned v0.5.4 and v0.5.5 patches into it on 2026-12-09, so there is no separate patch release before it. Required checks, review and release rules are unchanged. v0.6.0 is cut once every required commitment below has landed verified, or the owner has deferred, changed or withdrawn it. An optional candidate that isn't verified by then waits for the next release and never holds this one. G3, G5 and G6 were planned for v0.5.1 and v0.5.2, but G3 and G5 wait on #230 (part of G5 also on the owner's decision on #328) and G6 on the owner's decision on #186, so here they are candidates, not commitments; every one of them is still resolved before v1. On 2026-12-09 the owner closed the scope: nothing more joins v0.6.0 unless it fixes a genuine defect or a release blocker.

- **Required, owner's scope:** [#415](https://github.com/cascadingdynamo/orchid/issues/415) working hours, and Maintenance as the name for roadmap-done Idle (PR #426; it also closes [#433](https://github.com/cascadingdynamo/orchid/issues/433), which limits who may record a reproduction or verification). [#256](https://github.com/cascadingdynamo/orchid/issues/256) models per role (PR #276, rebased after #230, with G4's [#294](https://github.com/cascadingdynamo/orchid/issues/294)). [#339](https://github.com/cascadingdynamo/orchid/issues/339), less review, CI and integration rework without weaker verification, with G1 first, #260 in P4 and P5, and #329 in P8. [#319](https://github.com/cascadingdynamo/orchid/issues/319) finish before starting. Part 1 is PR #427. The rest:
  - [#434](https://github.com/cascadingdynamo/orchid/issues/434): the account floor is cut twice, and wait records age by wall-clock time instead of land passes (PR #459). A defect in #319's mechanism, so it is in scope.
  - [#428](https://github.com/cascadingdynamo/orchid/issues/428): the `orchid next` finish action for a stuck PR. Finishing work inherits authorization from the existing approved task or stream it finishes, limited strictly to completing that task's or stream's original accepted scope. It never becomes a way for agents to authorize new work.
  - [#429](https://github.com/cascadingdynamo/orchid/issues/429): detecting real conflicts between Orchid's own PRs. It stays proportionate: routine scheduling decisions don't gain repeated, costly git operations, and it reuses the existing overlap information and checked git mechanisms where they fit.
  - [#430](https://github.com/cascadingdynamo/orchid/issues/430), the dashboard badge and label, is deferred until after the #107 evaluation.
- **Required, the planned patch work:**
  - Already on main, in the v0.6.0 notes: [#403](https://github.com/cascadingdynamo/orchid/issues/403), [#374](https://github.com/cascadingdynamo/orchid/issues/374), [#324](https://github.com/cascadingdynamo/orchid/issues/324) with [#368](https://github.com/cascadingdynamo/orchid/issues/368), [#304](https://github.com/cascadingdynamo/orchid/issues/304), [#379](https://github.com/cascadingdynamo/orchid/issues/379), [#402](https://github.com/cascadingdynamo/orchid/issues/402), [#364](https://github.com/cascadingdynamo/orchid/issues/364), [#375](https://github.com/cascadingdynamo/orchid/issues/375).
  - In review or CI: [#226](https://github.com/cascadingdynamo/orchid/issues/226) protected paths (PR #230), [#412](https://github.com/cascadingdynamo/orchid/issues/412) the Windows time budget (PR #420), [#394](https://github.com/cascadingdynamo/orchid/issues/394) the guarantees probed under the real sandbox (PR #405).
- **Optional candidates,** each shipped in v0.6.0 if verified in time:
  - G3, protected-path judging, after #230: [#343](https://github.com/cascadingdynamo/orchid/issues/343), [#326](https://github.com/cascadingdynamo/orchid/issues/326), [#327](https://github.com/cascadingdynamo/orchid/issues/327), [#289](https://github.com/cascadingdynamo/orchid/issues/289), [#290](https://github.com/cascadingdynamo/orchid/issues/290), [#291](https://github.com/cascadingdynamo/orchid/issues/291), [#198](https://github.com/cascadingdynamo/orchid/issues/198), [#337](https://github.com/cascadingdynamo/orchid/issues/337), [#280](https://github.com/cascadingdynamo/orchid/issues/280). Foundation: the write table marks programs that build file names, and one helper answers whether a protected path could lie under a given path. [#342](https://github.com/cascadingdynamo/orchid/issues/342) (parser extension) is on hold "until the design lands", under the class-1 decision.
  - G5, OS sandbox gaps that leave credentials readable, after #230: [#328](https://github.com/cascadingdynamo/orchid/issues/328), [#298](https://github.com/cascadingdynamo/orchid/issues/298), [#331](https://github.com/cascadingdynamo/orchid/issues/331) item 1, [#321](https://github.com/cascadingdynamo/orchid/issues/321), [#316](https://github.com/cascadingdynamo/orchid/issues/316). Foundation: deny folders, not files; Orchid's files exist before the sandbox starts; one list of credential paths.
  - G6, worker session settings and lifecycle: [#186](https://github.com/cascadingdynamo/orchid/issues/186), [#272](https://github.com/cascadingdynamo/orchid/issues/272), [#330](https://github.com/cascadingdynamo/orchid/issues/330), #331 items 2 to 4, [#274](https://github.com/cascadingdynamo/orchid/issues/274), [#281](https://github.com/cascadingdynamo/orchid/issues/281), [#334](https://github.com/cascadingdynamo/orchid/issues/334). Foundation: the supervisor supplies session settings from outside the worktree, through one per-session lifecycle.
  - G11, tests that depend on the host and CI capacity: [#218](https://github.com/cascadingdynamo/orchid/issues/218), [#336](https://github.com/cascadingdynamo/orchid/issues/336), [#435](https://github.com/cascadingdynamo/orchid/issues/435), and [#260](https://github.com/cascadingdynamo/orchid/issues/260) with #339.
- **Held by an owner decision:** G8 [#297](https://github.com/cascadingdynamo/orchid/issues/297), [#325](https://github.com/cascadingdynamo/orchid/issues/325), #330 item 3, the share scanner refusing what it can't check instead of modelling it.
- Likely fixed, verify and close: #314 (by #301), #229 (by #288), #302 (by #230).

Owner decisions that hold a group:

- [#186](https://github.com/cascadingdynamo/orchid/issues/186): option 2, the supervisor supplies worker session settings from outside the worktree. Holds G6.
- [#328](https://github.com/cascadingdynamo/orchid/issues/328): deny the parent folders, or rebuild sandboxes when a denied file appears. Holds that part of G5.
- [#297](https://github.com/cascadingdynamo/orchid/issues/297): accept how many PDFs get refused because their fonts can't be mapped. Holds G8.
- [#337](https://github.com/cascadingdynamo/orchid/issues/337) F-1 and `tar -x`: document them, with the OS sandbox as the control. Needs the owner's confirmation.
- [#280](https://github.com/cascadingdynamo/orchid/issues/280): accept and document that the credential check reads the disk before the command runs.

**After v0.6.0: a bounded evaluation before v1** (owner, 2026-12-09; [the decision](docs/decisions/2026-12-09-a-bounded-evaluation-before-v1.md), [#107](https://github.com/cascadingdynamo/orchid/issues/107)). Once v0.6.0 is released, roadmap feature development pauses. A bounded evaluation then asks whether Orchid's infrastructure gives enough value for its cost and complexity, and its findings inform the remaining roadmap. It is not a development initiative of its own. Its plan names its questions, configurations, tasks and usage, and the owner approves it before it starts. It ends with a written recommendation, and work it suggests becomes roadmap work only when the owner schedules it. Necessary bug and security fixes continue during the pause.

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

Stabilization: steps 4 to 9 carry G4's #318 and #309 (they belong in this Done when) and G6, so they run now as stabilization work and don't wait for phase order. Step 6 waits for #230. The #133 run waits for G4 to G6.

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

The owner made this a v1 requirement on 2026-12-08 ("to be resolved before v1"). The work is split in two: [#256](https://github.com/cascadingdynamo/orchid/issues/256) (stage A) adds a model per role, floors for critical work, models named by capability tier in config, and records and shows the model each session uses; [#257](https://github.com/cascadingdynamo/orchid/issues/257) (stage B, after #256) picks the model from risk, complexity and past attempts, steps up only when the cause calls for it, and routes by usage without going below the floors. #242 is done only when both are. Stage A is built: a tier per role from config, owner overrides, floors for critical work, an optional top tier off by default, and the model recorded and shown per stream ([Models per role](docs/guide/models.md)). The design below is the issue's proposal for the rest, still to discuss with the owner before building stage B. Today one model runs everything: the orchestrator's `model` setting, or Claude Code's default, and the worker roles inherit it. Add a model per role (orchestrator, implementer, reviewer, verifier, diagnoser, blind reviewer); security and blind reviews always run on the strongest model. Optionally choose by task size and risk tier, and step up to a stronger model after a failed retry. When one model's weekly window is ahead of pace, route eligible work to another model instead of throttling streams. `orchid status`, the dashboard and Discord show each stream's model, and the ledger records it. Unset keeps today's behaviour.
Done when: #256's and #257's Done when lines have tests, and #256, #257 and #242 are closed.

Stabilization: G4's #294 is part of #276's worker hookup (stage A), and #257 builds on it.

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

### Finish before starting (#319)

The owner approved this on 2026-12-09. When Orchid's own work lands slower than it starts, measured by actionable internal waits (review-fix rounds, conflicts with its own open work, unaddressed findings), `orchid next` prefers finishing work in any lane and new streams that overlap or depend on the stuck work wait. Independent work, critical fixes and waits on outside CI capacity don't slow new starts. There is no fixed PR limit. A backlogged project's unused capacity goes to other eligible projects through the shared account claims, keeping a floor for its own finishing work, and returns as its backlog lands. Its follow-ups #434, #428 and #429 are part of v0.6.0, with the limits listed under the release; #430 waits until after the #107 evaluation. Stabilization: G4's #315 (lane from the task in `canOpen`) lands on its own in v0.5.1 and plan step T4 reuses it; G10's #332 is coordinated with this task.
Done when: #319's seven scenarios have tests and the issue is closed.

### Cut avoidable review, CI and integration rework (#339)

The owner approved this on 2026-12-09 for this phase, after #319, with the clarifications in the issue: expensive full verification waits until a head is ready to land, chosen by each check's cost and relevance rather than a fixed list of jobs, and required checks on the final commit stay; earlier review counts only where code, assumptions and behaviour are unchanged; root-cause and class analysis starts with every task; no OS sandbox relaxing; `dist/` stays committed until v1. The owner placed it before the v1 bug sweep; that sweep is now the continuous stabilization above, so this runs alongside those groups. G1 (#340) lands first, because P6's scoped re-reviews rely on correct area holds. G11's #260 goes with P4 and P5, and #329 with P8. Building starts once the current PR integration effort is finished.
Done when: P1 to P8, as the owner clarified them, have tests and the issue is closed.
