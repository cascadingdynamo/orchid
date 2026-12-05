# Configuration

<!-- orchid:description orchid.config.json: every key, its default, and where each setting is explained. -->

`orchid.config.json` at the repository root. `orchid init` and `orchid setup` write one from a preset; every key has a default, so a file may hold only what differs. Why each setting exists is in [the decisions](../decisions/README.md).

Settings for the scheduling features live in `orchid.config.json`: `enforcement`
(`off`, `warn` or `block`; default `warn`), `maxStreams`, `lanes`, `usage` (including the optional
`usage.maxReadingAgeHours`, after which a saved usage reading stops counting; see
[old readings](operations.md#readings-that-are-old-or-left-over)),
`compactionsAllowed`, `pools`, `jobKinds`, `worktreeSetup`, `retryBudget`, `stallMinutes`,
`followUpCap`, `github` and `forge` (see the GitHub guide for other hosts), `merge` (how streams land on main: `requirePr`, `requiredChecks`, `base`; see [Landing streams on main](merging.md)), `branches` (`cleanup`, on by default, and `archiveAfterDays`, 14: see [Branch upkeep](branches.md)), `bugs`, `reuse`, `checks` and `gates` (per-gate modes).

`actors` switches off the parts that act on their own, by name: `githubSync`, `autoLand`,
`branchCleanup`, `branchTidy`, `releases`, `updateOffer`, `updateRestart`, `approvals`,
`skillRetire`, `schedules`, `healthSweep`, `accountClaims`, `supervisorTimer`, `usageLimit`,
`crashRestart`, `reconcile`, `discordSync`, `usagePacing` and `idleTrigger`. Each is on
unless set to `false` (default `{}`). `hooks` is listed too but is always on: its refusals and
guards are safety rules, so `actors.hooks: false` is refused; what each does and what off means is in
[What acts on its own](actors.md). `idle.after` names a release tag
(such as `"v0.1.0"`): Orchid goes [Idle](actors.md#idle) once it exists (default: unset).

`questions` sets two windows in minutes after you answer a question in Discord (0 turns each off): `changeWindowMinutes` (5) keeps the Change answer button, and `noteWindowMinutes` (10) lets Note and thread replies attach to the question; see [How you answer questions](questions.md#how-you-answer-questions).

`attribution` holds two switches, both `true` by default. `claude`: Claude Code's credit lines
(the Co-Authored-By trailer, "Generated with Claude Code" and the session link). Claude Code
reads these from its own `attribution` setting, so `orchid setup`, `init` and `adopt --apply`
write it to `.claude/settings.json`: off writes empty strings and `sessionUrl: false`, on
removes the key so Claude Code's default applies. `orchid doctor` warns when the two disagree.
`orchid`: a "via Orchid" line at the end of the PRs Orchid opens (`orchid stream pr`, revert
PRs) and of its release commits and notes. With either off, the done gate warns (gate
`attribution`) about matching lines in the branch's commit messages, and `orchid stream pr`
warns about any left in the PR description.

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
- `bugs`: {"rootCauseAt":2,"testPattern":"(^|/)(test|tests|__tests__|spec)/|\...
- `orchestratorEditable`: [".orchid/","ROADMAP.md","docs/"]
- `requireLedgerEntryForAgents`: true
- `hookCommand`: "orchid"
- `boundaryMinFraction`: 0.15
- `orchestratorBash`: ["git"]
- `workerBash`: ["git","npm","npx","node","pnpm","yarn","pytest","python","python3"...
- `allowedTools`: []
- `allowApiBilling`: false
- `enforcement`: "warn"
- `gates`: {}
- `reuse`: {"catalog":["src/**","lib/**","app/**","apps/**","packages/**"],"pr...
- `checks`: {"patterns":[],"boundaries":[],"streamBoundaries":true,"duplicateMi...
- `pools`: {"test":2,"heavy":1}
- `updates`: {"pluginReload":"idle"}
- `skillBash`: ["node","npx","python3","python","ls","cat","head","tail","wc","jq"...
- `requiredPlugins`: []
- `attribution`: {"claude":true,"orchid":true}
- `health`: {"baseline":"orchid.health.json","blockVanity":false,"include":"\\....
- `docs`: {"map":[],"scan":["README.md","CLAUDE.md","AGENTS.md","ROADMAP.md",...
- `intake`: {"specFiles":5}
- `skills`: {"cap":10,"retireAfterDays":30}
- `modularity`: {"window":6}
- `branches`: {"cleanup":true,"archiveAfterDays":14}
- `actors`: {}
- `idle`: {}
- `comments`: {"maxRatio":0.35}
- `maintenance`: {"share":0.2,"windowDays":7,"sweepDays":7,"pollWinners":2}
- `standards`: ["risk-review"]
- `contracts`: []
- `release`: {"enabled":true,"preset":"semver","scheme":"semver","initial":"0.1....
- `identity`: {"ui":["**/*.css","**/*.scss","**/*.less","**/*.tsx","**/*.jsx","**...
- `worktreeSetup`: []
- `jobKinds`: {"commit":{"pool":"test","patterns":[],"maxWaitMinutes":20},"look":...
<!-- /orchid:generated -->

`worktreeSetup` installs a fresh stream worktree's dependencies once: see
[Fresh stream worktrees](worktrees.md).

## Checks for a project like kinetic

Projects that already have their own architecture and lint commands run them as evidence;
Orchid adds the rules that were only written in prose. For example:

<!-- docs-check: ignore-next-block -->
```json
{
  "reuse": { "protected": ["apps/desktop/src/ui/look/", "apps/desktop/src/ui/kit/"] },
  "checks": {
    "patterns": ["raw-colour", "inline-svg"],
    "boundaries": [
      { "id": "kit-only", "from": ["apps/desktop/src/**"], "to": ["apps/desktop/src/ui/kit/*/"],
        "allow": ["apps/desktop/src/ui/kit/index.ts"], "message": "Import the kit from its index." }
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
