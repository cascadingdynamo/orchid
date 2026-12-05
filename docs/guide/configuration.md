# Configuration

<!-- orchid:description orchid.config.json: every key, its default, and where each setting is explained. -->

`orchid.config.json` at the repository root. `orchid init` and `orchid setup` write one from a preset; every key has a default, so a file may hold only what differs. Why each setting exists is in [the decisions](../decisions/README.md).

Settings for the scheduling features live in `orchid.config.json`: `enforcement`
(`off`, `warn` or `block`; default `warn`), `maxStreams`, `lanes`, `usage`,
`compactionsAllowed`, `pools`, `jobKinds`, `worktreeSetup`, `retryBudget`, `stallMinutes`,
`followUpCap`, `github` and `forge` (see the GitHub guide for other hosts), `bugs`, `reuse`, `checks` and `gates` (per-gate modes).

## Defaults

<!-- orchid:generated config -->
- `roadmap`: "ROADMAP.md"
- `rules`: ["CLAUDE.md"]
- `contextThreshold`: 0.6
- `compactionsAllowed`: {"orchestrator":1,"stream":2}
- `questionReminderMinutes`: 30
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
- `health`: {"baseline":"orchid.health.json","blockVanity":false,"include":"\\....
- `docs`: {"map":[],"scan":["README.md","CLAUDE.md","AGENTS.md","ROADMAP.md",...
- `intake`: {"specFiles":5}
- `skills`: {"cap":10,"retireAfterDays":30}
- `modularity`: {"window":6}
- `comments`: {"maxRatio":0.35}
- `maintenance`: {"share":0.2,"windowDays":7,"sweepDays":7,"pollWinners":2}
- `standards`: ["risk-review"]
- `contracts`: []
- `release`: {"enabled":true,"preset":"semver","scheme":"semver","initial":"0.1....
- `identity`: {"ui":["**/*.css","**/*.scss","**/*.less","**/*.tsx","**/*.jsx","**...
- `worktreeSetup`: []
- `jobKinds`: {"commit":{"pool":"test","patterns":[],"maxWaitMinutes":20},"look":...
<!-- /orchid:generated -->

## Fresh stream worktrees

A worktree made by `git worktree add` has no installed dependencies, so a new stream's first
build or test would fail on missing packages. `worktreeSetup` lists the commands that install
them; `orchid init` and `orchid adopt` draft it from the lockfile (`package-lock.json`: `npm ci`;
`pnpm-lock.yaml` and `yarn.lock`: the frozen-lockfile install; no lockfile: none).

<!-- docs-check: ignore-next-block -->
```json
{ "worktreeSetup": ["npm ci"] }
```

- `orchid stream open <name> --worktree <path>` runs them once in that worktree, as `build` jobs
  through the `orchid run` queue, and records the outcome in the ledger. A later open or run in
  the same worktree does not repeat them; a worktree removed and added again at the same path
  counts as new and is set up again. The main checkout is never set up this way.
- `orchid run` in a stream worktree that was never set up (one given later with
  `orchid stream update --worktree`) sets it up first. Two runs started at once install once:
  the second waits for the first.
- If setup failed, the stream stays open, but `orchid run` there refuses (exit 78) and says
  which command failed, where its log is, and to rerun it with `orchid stream setup <name>` once
  the cause is fixed. If no build slot came free for the setup, it refuses with exit 75 and says
  to try again later.
- The setup commands themselves still run, so you can try a fix by hand with
  `orchid run build -- npm ci`. A pass that way does not clear the failed record: run
  `orchid stream setup <name>` afterwards, and other commands run again.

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
