# Gates, code health and docs

<!-- orchid:description Gates and modes, code health budgets and ratchets, maintenance, standards, docs checks and visual identity. -->

How Orchid keeps work honest. The reasons are in [the decisions](../decisions/README.md).

## Gate modes

Each gate is `off`, `warn` (log what block mode would refuse, let it through) or `block`.
New gates start in warn mode. Modes come in layers:

- **Project:** `enforcement` and `gates` in `orchid.config.json`.
- **Stream:** `orchid gates set <gate|all> warn|block --stream <id>`. Tightening applies at
  once. Loosening asked for by an agent becomes a yes/no question for you.
- **Task:** strict only, for one task: block, plus no ratchet exceptions, a clean adversarial
  review of the final commit, and evidence on that commit. A high-risk task is strict and a
  medium one is at least block. High risk means the work touches security, permissions or
  sandboxing; spending; publishing; your config or protected files; or it can lose data; or it
  is a consequential architecture change that is hard to reverse, or a compatibility break or
  data migration that is hard to undo for users or their data. Ordinary engineering (refactors, internal changes, tests) is not high risk. The
  plan template, drafted plans and the gate's message carry this definition.

Three gates keep claims honest ([built, landed, verified](honesty.md)): `selfcheck` (the worker's
self-check at done, checked last), `repro` (a bug from an issue is reproduced by a fresh verifier before its
task is ready; features skip it) and `close_verify` (an issue stays open until the verifier checked every point on
the default branch; off closes it on landing). `selfcheck` and `close_verify` block by
default; past them only the owner's yes to a question counts, never an agent's reason. At done every
gate runs before any mode applies, so a reason given for a warning never carries the move past a
blocking `selfcheck` (the refusal names the warnings too).

The `deps` gate checks task prerequisites again when a worker starts. In warn mode an
orchestrator starting early must give a reason with `orchid agent start … --reason "…"`
or acknowledge the warning with `orchid warn ack <id> "<reason>"`. The Agent tool also
checks that acknowledgement. A blocking gate still waits for the prerequisite to finish.

The `dependency` gate (#641) makes adding a library your call, asked once per package per project
with `orchid question ask --about dependency:<package>`. A task whose plan lists a package under
`## Dependencies` isn't ready until you approve it, so no worker builds around a package still
waiting. At done, the gate compares the dependency names in each manifest the branch changes
(package.json, requirements*.txt, pyproject.toml, Cargo.toml, go.mod; names only) with the merge
base and refuses a new one you haven't approved, with advice to ask. Your request saying "use X"
approves X for that task unless you declined it. A “no dependencies” brief rules out additions.
The gate blocks by default and checks the proposed commit again before a PR or local merge.

Start the confirmation with “Add the dependency X?” and follow it with the version, licence,
maintenance status and cost of writing it by hand. Orchid shows that your answer covers this
project. For Python use `pypi:markdown-it-py` in the plan, question and `--about dependency:pypi:markdown-it-py`.
Use `cargo:regex` for Rust, `go:golang.org/x/text` for a Go module and the bare name for npm.
That keeps alternate Python spellings together and each registry's approval separate.

The `regression` gate holds a bug's root-cause task until its branch changes a test, and a
pre-merge finding's fix task until a test its branch changes names it
([Review before merge](honesty.md#review-before-merge-for-critical-areas)).

Evidence is a passing run on the final commit. When `release.checks` names a test command (one
the `test` job kind's patterns match), the `evidence_command` gate notes evidence that ran something
else, such as `orchid run test -- true`. The test command with more arguments counts, but not
with a shell operator, a `${` or a comment after it: `npm test || true` always passes, and
`npm test # note` is refused too. `npm run test` counts for `npm test` (and the reverse; likewise
`pnpm run test` and `yarn run test`), and so does the package script that `npm test` (or pnpm,
yarn, bun) runs. It warns by default
([why](../decisions/2026-12-08-adopt-drafts-only-what-the-project-supports.md)).

A gate that reads git and gets no answer says so. This covers a bad base ref (one git reads as
missing because its file is garbage or unreadable counts too), a shallow clone, a damaged object,
git missing, a timeout and a lock another git holds. It never treats the failure as "no
changes", "no base" or "no commits". The evidence gate also refuses when git can't tell whether
the tree is clean. The gate reports why git failed and what to do about it, in
its own mode: a warning in warn mode, a refusal in block mode. The ratchet's health check and
`orchid check` stop and fail
([why](../decisions/2026-12-09-a-failed-git-read-is-never-nothing-changed.md)). The same holds
outside the gates: `orchid release`, its versioning check, `orchid update` and setup read git through
one checked runner, so a failed read is never "no tag" or "no commits"
([why](../decisions/2026-12-09-every-git-process-is-timed-and-checked.md)).

`orchid gates show` lists the modes, and the board shows them. `orchid gates report` says
which gates still fire and which streams are ready for block mode. It also lists each quiet gate
in block mode with what it guards against and when it last caught something, all history counted
(#103 rule 5); the owner's weekly review slot names them. Quiet alone is no reason to retire a
gate: for an ordinary one the question is whether its threat is still there, and turning it off is
the owner's call, one gate at a time. A security or permission guard (owner promotion and
approval, one editor per worktree, strict review, the merge checks, file deletion, identity) or a
required verification (the self-check, issue close verification, test evidence, bug
reproduction) is never offered for turning off; the only question is whether its threat is gone.

## Tests and memory

Tests, builds and checks run through `orchid run`, which waits for a slot in its kind's pool
(`pools` in [the configuration](configuration.md)). The slots are the most that run at once.
Fewer run when memory is short:

- Each run's peak memory is measured and kept per kind in the machine-wide queue: how far
  available memory fell below where it was when the run started, read every second.
- While another job of the same pool is running, the next job of a kind starts only when available
  memory is at least the kind's peak (the highest of its last 5 measured runs) plus `headroomMb`
  (default 1024) for your own use. With nothing of its pool running it starts as before, so a high
  reading slows the queue but never stops it. A kind with no measured run waits only for its
  `minFreeMb`, as before. If it waits past `maxWaitMinutes`, it gives up saying it lacked memory.
- A job held for memory says so once in its own output, and as one line in `orchid run --queue`,
  `orchid status` and the dashboard: "waiting for 1.8 GB free".

The measurement reads the system's available memory: `os.freemem` on Linux and Windows, and on
macOS `vm_stat`'s free, inactive and speculative pages (`os.freemem` there counts only free pages,
so the file cache would look used). It means the same everywhere and needs no
per-process lookup, but whatever else grows during a run counts too, other jobs included, so
peaks err high; a run shorter than one reading records none. `orchid doctor` recommends
`pools.test` from CPU threads and memory (half the CPU threads, 4 GB a run after 4 GB for you): a heuristic,
not a measurement.

When a command fails and passes on the same commit, `orchid run` names both runs and their logs. If
the failed log says a package could not be found that a manifest in the run's folder or above it
declares, that points to missing setup: install or build the project's packages. Otherwise the cause
is unknown: the test may be intermittent, or its setup may have changed. Compare the logs and run the
command again with `--repeat 5`. These failures don't count against retries. `orchid bug report`
lists the two kinds apart, and marks failures with uncommitted changes, whose code may have differed.

## Code health: budgets and ratchets

Each metric in `health.metrics` has an on switch and a budget: `fileLines` and `complexity`
per file; `duplication`, `coverage`, `lintErrors`, `lintWarnings` and `typeErrors` per area.
All are off by default; the node and python presets turn on `fileLines` with a budget of 400.
`fileLines` is an indicator, not a limit: it warns like the other vanity metrics, and its message names the file's size
[tier](building-well.md#file-size) as a hint ("950 lines (801-1,500: examine responsibility
boundaries when modifying), a hint, not a limit"). Size alone is not a defect.

- New code is judged against the budget.
- Code that is already over budget gets a bar in the committed `orchid.health.json`. A worse
  number needs a one-line reason, not necessarily a fix; only the blocking metrics (type and
  lint errors) take no exception without you. Each improvement tightens the bar (`orchid health --write`).
- The first run writes bars for what is over budget today, so nothing is flagged
  retroactively.
- Bars tighten only when work lands on main: the tightened file reaches main with the branch.
  Each branch is judged against the bars where it started (the parent of its first own
  commit), so a bar tightened later applies only to branches started after it, even once main
  is merged into an older branch.

`orchid check` judges only what the branch adds: its duplicate scan skips blocks a file
already had at the merge base, and what warn mode would refuse is logged once per task and
finding, not on every run.

`orchid health --task <id>` judges what the branch touched and records it for the done gate.
It never runs per commit. For an agent the daemon records it, while the lint, type and complexity
commands run in the agent's own shell ([agents act through the daemon](authority.md#agents-act-through-the-daemon)). Type and lint errors can block; file size, complexity, duplication,
coverage and lint warnings warn unless `health.blockVanity` is set.

Build output and generated files (dist, build, vendor, node_modules and generated folders at any depth, minified
scripts, type declarations) are never measured, and `orchid check` and the
modularity gate skip them too, both as code under review and as the code it is compared
against. Orchid commits its own `dist/`, which would otherwise repeat every finding in `src/`.

When getting worse is right:

- **A planned regression** in the plan ("## Planned regressions", with a limit, an end date
  and a reason), approved with the plan.
- **An exception:** `orchid ratchet allow <metric> <scope> --task <id> --reason "..."`. For a
  warn-only metric it is recorded with its reason and applies at once, without asking you;
  only a blocking metric (type or lint errors, or any metric with `health.blockVanity`) asks
  you yes or no. Strict tasks get none.
- **A spike:** `orchid task spike <id>` skips the ratchets, and its stream never lands on main:
  no push, no PR and no merge, whoever asks (see "Spikes" in building-well.md).

A refused ratchet counts toward the task's retry budget, and then the task comes to you. The
reviewer flags gaming (`orchid task review <id> --verdict gaming`), which counts the same. That
question offers Re-plan the task, Grant an exception and Drop it, and names what Grant an
exception covers: the open findings of the task's last health check, at no worse than their
values. Your Grant then covers the worker's `orchid ratchet allow` for those findings, so you are
not asked a second time for the same exception. Anything it did not name (another file, a worse
value, an escalation with no health check to name) asks as before. If you change the Grant
answer within the change window, the exception it covered is withdrawn.

## Maintenance

`orchid sweep` (and the daemon, weekly) looks at the largest files (by size tier), hotspots, duplicated code,
areas without tests, stale docs and bugs that keep coming back. Metric findings are notes in a
short weekly report in #activity, with the notes agents recorded instead of tasks: never inbox
tasks, never a poll. Only a bug that keeps coming back becomes a task, in the inbox under Next
release ([what the work serves](direction.md)). Promoted maintenance work runs in the
`maintenance` lane. Its share of stream-hours, the upkeep share, is information: `orchid next`
and the weekly report show it as a trend (this window and the three before it), with the
maintenance streams it went to. It has no limit, and it never starts, stops, reorders or blocks
work (#140, #103 rule 4). Before #140 `maintenance.share` was a 20% floor that reordered work; an
old config that still sets it loads, and the key is ignored. Plans and handoffs may list "Redo-better candidates";
the section is optional.

## Standard checks

`standards` in the config turns on presets that `orchid standards` runs:
`conventional-commits`, `docs-check`, `contract-kits` (with `contracts`), and `risk-review`
(review depth by risk). Wrap it as evidence: `orchid run commit -- orchid standards`.

## Docs that stay true

`orchid docs check` finds docs that drifted from the code. Only correctness fails it (in the
test, CI and releases): broken references, out-of-date generated sections, decision topics and
frontmatter, missing descriptions, and a project's own `docs.maxLines` caps. Code touched
without its doc, staleness, orphans, long sections and growth print as advice and never fail
(#140).

The check reads the tracked docs (README, CLAUDE.md, ROADMAP.md, docs/) and Orchid's working
notes: plans in `.orchid/plans/` and stream notes. Working notes (`docs.notes`, default
`.orchid/**`) describe the past and propose commands that don't exist yet, and they are
untracked agent state that CI and a fresh clone don't have. So anything found in an untracked
working note prints as advice: it never fails `orchid docs check --strict`, the test that runs
it on Orchid's own docs, or `orchid release` (#154). A tracked file always counts, whatever
`docs.notes` says.

- **Covered code.** A doc says what it covers with `<!-- orchid:covers src/parser/** -->`, or
  in `docs.map`, or in `docs/doc-map.json`. A branch that changes covered code without
  touching its doc is flagged, unless the commit that changed it says `Docs: unaffected — <reason>`
  (the note covers that commit's files only, not the rest of the branch). When git can't list the
  branch's files or read its commits, the check says it can't tell instead of finding nothing. Workers get
  a nudge before they edit covered code, and the done gate warns.
  An area in `docs/doc-map.json` may also carry `"review": "before-merge"`: a stream PR that
  touches its code merges only after a blind review passes it
  ([Review before merge](honesty.md#review-before-merge-for-critical-areas)). It is the only
  setting for that review, and it is read from the map as main has it. In Orchid itself a test
  checks the map against the security code list (`src/docs/review-coverage.ts`).
- **What a change hits.** An area may list `hits` (other areas or paths a change there also
  affects, each `{ "area" or "path", "why" }`) and `doesNotHit` (nearby areas it leaves alone).
  `orchid next` shows both for the areas a task's plan files and stream paths touch, and the
  blind review brief lists them as "check these too" and "don't wander into these". The check
  fails on a name that is not an area or a path that does not exist; areas with neither list
  get one line of advice. An area may also be marked `"foundation": true`
  ([Foundations](building-well.md#foundations)).
- **Reads from the entry file.** A fresh agent starts at CLAUDE.md (else README.md) and follows
  Markdown links and backticked paths. For each area, the check counts the files read on the
  shortest chain to one of its docs or code files, and advises when it is more than three or
  when nothing reaches it. Folders named in a doc are not followed: only files count as reads.
  `orchid docs walk` prints every area's count and chain. Advice only.
- **Staleness.** After `docs.staleAfterCommits` (10) commits to its code, a doc is stale until
  it changes or `orchid docs verify <doc>` marks it checked. Stale docs show in the weekly
  report, as advice.
- **References.** Backticked paths, links and anchors, `npm run` scripts, `orchid` commands,
  config keys and `name()` symbols must exist. History (docs/decisions/, and any docs/archive folder)
  is exempt. Put `<!-- docs-check: ignore-next-line -->` (or `ignore-next-block`) before an
  example.
- **Decisions.** Each decision needs a `topic:`; two active decisions on one topic are flagged
  until they are merged or marked distinct ([decisions as data](operations.md#decisions-as-data)).
  New ones cannot get there through `orchid adr add`: it refuses while one is open for the same
  task or topic, and points at `orchid adr amend`.
- **Generated sections.** `<!-- orchid:generated commands|config|skills -->` blocks are
  rewritten by `orchid docs gen` and compared by the check.
- **Size, without fixed limits.** Hubs (README, CLAUDE.md, docs/README.md) link to topic
  files instead of growing. A doc no hub links to is an orphan. A doc that grew by more than a
  quarter on a branch gets advice: split it, summarise it into an index, or archive what
  shipped. `orchid docs size` prints the report. A project can still set caps in
  `docs.maxLines`, and those caps do fail the check, since the project chose them.

## Visual identity

Your project owns its look: the images, icons, tokens and look tests stay in the project. Orchid
gives any project the habits that keep that look consistent.

- **The catalog lists icons and images too.** `reuse.icons` (default `**/icons/**`) and
  `reuse.assets` (by default the usual asset folders: `assets/**`, `public/**`, `static/**`,
  `images/**`, `src/assets/**` and `resources/**`) are indexed alongside components and tokens, with sizes read from PNG, GIF and
  SVG headers. `orchid catalog --kind icon,image` lists them. `orchid catalog --preview` writes
  a page with every icon and image (`--query` narrows it), so an agent or you can look before
  adding a new one.
- **Search before create covers assets and colours.** A new file in a `reuse.protected` folder
  needs a search note (`orchid reuse justify <file> --checked ... --reason ...`), and so does a
  new design token (`--name:`) added to an existing protected stylesheet
  (`orchid reuse justify "src/styles/tokens.css#--brand-pink" ...`). The editor hook catches new
  files written by Claude Code. The done gate catches everything else, including copies,
  downloads and generated files.
- **The project's own look tests are evidence.** List them in `identity.lookTests`, such as
  a look-guard script. A task whose branch changes UI files (`identity.ui`: stylesheets,
  components and pages by default) then needs a passing
  `orchid run look --task <id> -- <command>` on its commit.
- **Before and after screenshots.** UI work posts them with
  `orchid image <file> --task <id> --caption "before: ..."` (and `"after: ..."`), so you can
  compare from your phone in the stream's thread. `identity.screenshots` sets when they are
  required: `strict` (strict tasks only, the default), `always`, or `off`.

These checks run under the `identity` gate, which only warns until you set it to block.
