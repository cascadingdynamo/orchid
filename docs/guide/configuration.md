# Configuration

<!-- orchid:description orchid.config.json: every key, its default, and where each setting is explained. -->

`orchid.config.json` at the repository root. `orchid init` and `orchid setup` write one from a preset; every key has a default, so a file may hold only what differs. Why each setting exists is in [the decisions](../decisions/README.md).

Settings for the scheduling features live in `orchid.config.json`: `enforcement`
(`off`, `warn` or `block`; default `warn`), `maxStreams`, `lanes`, `usage` (including the optional
`usage.maxReadingAgeHours`, after which a saved usage reading stops counting; see
[old readings](operations.md#readings-that-are-old-or-left-over); `usage.mode` and
`usage.hardLimit` are in [Usage pacing](operations.md#usage-pacing)),
`compactionsAllowed`, `pools`, `jobKinds`, `worktreeSetup`, `retryBudget`, `stallMinutes`,
`followUpCap`, `spikes` (`budget`: the minutes and tool calls of a cheap spike; see [Spikes](building-well.md#spikes)), `github` and `forge` (see the GitHub guide for other hosts), `merge` (how streams land on main: `requirePr`, `requiredChecks`, `base`, the branch work lands on, which Orchid otherwise resolves from the remote's default branch or the repository's own branch, never assuming `main`; see [Landing streams on main](merging.md)), `branches` (`cleanup`, on by default, and `archiveAfterDays`, 14: see [Branch upkeep](branches.md)), `bugs`, `reuse`, `checks` and `gates` (per-gate modes).

`actors` switches off the parts that act on their own, by name: `githubSync`, `autoLand`,
`branchCleanup`, `branchTidy`, `releases`, `updateOffer`, `updateRestart`, `approvals`,
`skillRetire`, `schedules`, `healthSweep`, `accountClaims`, `supervisorTimer`, `usageLimit`,
`crashRestart`, `reconcile`, `discordSync`, `usagePacing` and `idleTrigger`. Each is on
unless set to `false` (default `{}`). `hooks` is listed too but is always on: its refusals and
guards are safety rules, so `actors.hooks: false` is refused; what each does and what off means is in
[What acts on its own](actors.md). `idle.after` names a release tag
(such as `"v0.1.0"`): Orchid goes [Idle](actors.md#idle) once it exists (default: unset).
`idle.hours` lists the [working hours](actors.md#working-hours), such as
`["weekdays 09:00-18:00", "fri 22:00-02:00"]`; outside them Orchid is idle (default: unset, so it
works all day). The object form `{"windows": [...], "landing": true}` lets already-approved work
land outside them (`landing` is off by default). `timeZone` (an IANA name such as
`"Europe/Berlin"`; default: the machine's) is the zone scheduled jobs and working hours read their
times in; a name Node does not know is refused.

`questions` sets two windows in minutes after you answer a question in Discord (0 turns each off): `changeWindowMinutes` (5) keeps the Change answer button, and `noteWindowMinutes` (10) lets Note and thread replies attach to the question; see [How you answer questions](questions.md#how-you-answer-questions).

Paths in the config (the roadmap, rules, baselines, changelog, version files, docs globs) are
relative to the repository. When an agent's command reads a worktree's config, each must stay
inside the project and its worktrees, or the command is refused
([agents act through the daemon](authority.md#agents-act-through-the-daemon)).

The roadmap file `roadmap` names is protected from agents wherever it is, like ROADMAP.md at the
top, and `roadmap` is one of your keys: an agent can't move it
([files no agent edits](authority.md#files-no-agent-edits)).

`roleNote` (optional, owner only) gives the orchestrator a communication or workflow preference.
For example, `"roleNote": "Be brief and direct. Use bullets for handoffs."` Each sentence must
describe an ordinary preference. Orchid reports any sentence it cannot use and keeps the rest.
Your [direct preferences](direction.md#standing-preferences) take precedence on the same topic.

`discord.showAgentImages` (default `true`) posts the pictures agents open to check their work
in their stream's thread, without a notification; `false` turns it off for the project. See
[Pictures agents look at](discord.md#pictures-agents-look-at).

`apiBudget` is the monthly API spending budget in US dollars, used only when sessions bill an API
account (`allowApiBilling`): `monthlyUsd` for this project (default 0, so Orchid spends nothing on
the API until you set it) and, optionally, `accountMonthlyUsd` for every project on this machine
together. Only API-billed spend counts. Over a budget, Orchid stops as at a usage limit until the
next calendar month (UTC) or until you raise it. It checks when an orchestrator turn ends, so one
long turn, or workers running in parallel inside a turn, can overshoot the budget by more than a
turn's worth; see [Claude login and billing](setup.md#claude-login-and-billing).

`models` picks a model per role by capability tier, with floors for critical work and an
optional top tier (default: unset, so every session runs on `model` or Claude Code's default); see
[Models per role](models.md).

The orchestrator is checkpointed and cleared when its context passes `contextThreshold` (a
fraction of the window its session reports; `contextThresholdTokens` sets it in tokens instead), and
also at a task boundary, once a delegation round has finished, if it uses at least
`boundaryMinFraction` of the window (`boundaryMinTokens` sets that in tokens instead). A
task-boundary clear never happens below 150k tokens when 150k is under the clear threshold: in a 1M
window the default 15% is 150k already, in a 400k window the boundary clear waits for 150k rather
than 60k, and in a 200k window, where 150k would pass the 120k threshold, 15% (30k) applies as set.
Each `session.ended` event in the ledger records the session's window (`window_tokens`, when known) and what
ended it (`trigger`: `task_boundary`, `context`, `compaction`, `manual` or `update` for a clear;
otherwise the end reason, such as `stop` or `limit`).

`attribution` holds two switches for credit lines, both `true` by default: `claude` (Claude
Code's lines) and `orchid` (a "via Orchid" line); see [Credit lines](attribution.md).

## Defaults

<!-- orchid:generated config -->
- `roadmap`: "ROADMAP.md"
- `rules`: ["CLAUDE.md"]
- `contextThreshold`: 0.6
- `compactionsAllowed`: {"orchestrator":1,"stream":2}
- `questionReminderMinutes`: 30
- `questions`: {"changeWindowMinutes":5,"noteWindowMinutes":10}
- `maxStreams`: 4
- `lanes`: {"fix":{"min":1},"feature":{"min":2}}
- `usage`: {"mode":"pace","hardLimit":0.9,"pace":{"ignoreBelow":0.5,"fixOnlyBe...
- `stallMinutes`: 20
- `retryBudget`: 2
- `repeatFailureLimit`: 3
- `followUpCap`: 3
- `spikes`: {"budget":{"minutes":45,"toolCalls":60}}
- `bugs`: {"rootCauseAt":2,"testPattern":"(^|/)(test|tests|__tests__|spec)/|\...
- `orchestratorEditable`: [".orchid/plans/",".orchid/streams/",".orchid/skills/drafts/",".orc...
- `requireLedgerEntryForAgents`: true
- `hookCommand`: "orchid"
- `boundaryMinFraction`: 0.15
- `orchestratorBash`: ["git"]
- `workerBash`: ["git","npm","npx","node","pnpm","yarn","pytest","python","python3"...
- `allowedTools`: []
- `allowApiBilling`: false
- `apiBudget`: {"monthlyUsd":0}
- `enforcement`: "warn"
- `gates`: {}
- `reuse`: {"catalog":["src/**","lib/**","app/**","apps/**","packages/**"],"pr...
- `checks`: {"patterns":[],"boundaries":[],"streamBoundaries":true,"duplicateMi...
- `pools`: {"test":2,"heavy":1}
- `updates`: {"pluginReload":"idle"}
- `skillBash`: ["node","npx","python3","python"]
- `requiredPlugins`: []
- `attribution`: {"claude":true,"orchid":true}
- `discord`: {"showAgentImages":true}
- `health`: {"baseline":"orchid.health.json","blockVanity":false,"include":"\\....
- `docs`: {"map":[],"scan":["README.md","CLAUDE.md","AGENTS.md","ROADMAP.md",...
- `intake`: {"specFiles":5}
- `skills`: {"cap":10,"retireAfterDays":30}
- `modularity`: {"window":6}
- `branches`: {"cleanup":true,"archiveAfterDays":14}
- `actors`: {}
- `idle`: {}
- `comments`: {"maxRatio":0.35}
- `maintenance`: {"windowDays":7,"sweepDays":7,"pollWinners":2}
- `standards`: ["risk-review"]
- `contracts`: []
- `release`: {"enabled":true,"preset":"semver","scheme":"semver","initial":"0.1....
- `identity`: {"ui":["**/*.css","**/*.scss","**/*.less","**/*.tsx","**/*.jsx","**...
- `worktreeSetup`: []
- `generated`: []
- `agentSandbox`: {"required":true,"extraWrite":[],"extraDenyRead":[],"restricted":{"...
- `backups`: {"retentionDays":14,"intervalMinutes":5,"maxFileMb":20}
- `jobKinds`: {"commit":{"pool":"test","patterns":[],"maxWaitMinutes":20},"look":...
<!-- /orchid:generated -->

`worktreeSetup` installs a fresh stream worktree's dependencies once: see
[Fresh stream worktrees](worktrees.md).

`pools` sets the slots per pool for `orchid run`, shared by every project on the machine. `orchid
doctor` and `orchid setup` print a recommended `pools.test` with its reason ("8 CPU threads, 16 GB: 3
test slots"); it is a heuristic, so change it if your tests are lighter or heavier. Each
`jobKinds` entry names its `pool` and `patterns`, and may set `minFreeMb` (wait until that much
memory is free), `headroomMb` (room kept for you on top of the kind's measured peak, default
1024) and `maxWaitMinutes` (default 20). The pool is the ceiling; the queue runs fewer when
memory is short: see [Tests and memory](quality.md#tests-and-memory).
Of `make`, only the targets `build`, `test` and `check` have a kind; if bare `make` is your build,
add `"make"` to `jobKinds.build.patterns` ([why](../decisions/2026-12-08-adopt-drafts-only-what-the-project-supports.md)).

## Checks for a project with its own architecture

Projects that already have their own architecture and lint commands run them as evidence;
Orchid adds the rules that were only written in prose. For example:

<!-- docs-check: ignore-next-block -->
```json
{
  "reuse": { "protected": ["app/src/ui/look/", "app/src/ui/kit/"] },
  "checks": {
    "patterns": ["raw-colour", "inline-svg"],
    "boundaries": [
      { "id": "kit-only", "from": ["app/src/**"], "to": ["app/src/ui/kit/*/"],
        "allow": ["app/src/ui/kit/index.ts"], "message": "Import the kit from its index." }
    ],
    "requiredKinds": ["check", "arch", "lint"]
  },
  "jobKinds": {
    "arch": { "pool": "test", "patterns": ["npm run arch"], "maxWaitMinutes": 20 },
    "lint": { "pool": "test", "patterns": ["npm run lint"], "maxWaitMinutes": 20 }
  },
  "gates": { "reuse": "warn", "patterns": "warn", "duplicates": "warn", "boundaries": "warn" }
}
```

<!-- docs-check: ignore-next-line -->
With that, `orchid task done` needs a passing `orchid check`, `orchid run arch -- npm run arch` and `orchid run lint -- npm run lint` on the head commit, besides the tests. Move a gate to
`block` once `orchid gates report` shows it has stopped firing.

The ledger is `.orchid/orchid.db` under the main worktree, shared by every worktree, and
`.orchid/STATE.md` is regenerated on every write.
