# Configuration

`orchid.config.json` at the repository root. `orchid init` and `orchid setup` write one from a preset; every key has a default, so a file may hold only what differs. Why each setting exists is in [decisions.md](../decisions.md).

Settings for the scheduling features live in `orchid.config.json`: `enforcement`
(`off`, `warn` or `block`; default `warn`), `maxStreams`, `lanes`, `usage`,
`compactionsAllowed`, `pools`, `jobKinds`, `retryBudget`, `stallMinutes`,
`followUpCap`, `github`, `bugs`, `reuse`, `checks` and `gates` (per-gate modes).

## Defaults

<!-- orchid:generated config -->
<!-- /orchid:generated -->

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
