# Gates, code health and docs

How Orchid keeps work honest. The reasons are in [decisions.md](../decisions.md).

## Gate modes

Each gate is `off`, `warn` (log what block mode would refuse, let it through) or `block`.
New gates start in warn mode. Modes come in layers:

- **Project:** `enforcement` and `gates` in `orchid.config.json`.
- **Stream:** `orchid gates set <gate|all> warn|block --stream <id>`. Tightening applies at
  once. Loosening asked for by an agent becomes a yes/no question for you.
- **Task:** strict only, for one task: block, plus no ratchet exceptions, a clean adversarial
  review of the final commit, and evidence on that commit. A high-risk task is strict and a
  medium one is at least block.

`orchid gates show` lists the modes, and the board shows them. `orchid gates report` says
which gates still fire and which streams are ready for block mode.

## Code health: budgets and ratchets

Each metric in `health.metrics` has an on switch and a budget: `fileLines` and `complexity`
per file; `duplication`, `coverage`, `lintErrors`, `lintWarnings` and `typeErrors` per area.
All are off by default; the node and python presets turn on `fileLines` with a budget of 400.

- New code is judged against the budget.
- Code that is already over budget gets a bar in the committed `orchid.health.json`. It
  cannot get worse, and each improvement tightens the bar (`orchid health --write`).
- The first run writes bars for what is over budget today, so nothing is flagged
  retroactively.

`orchid health --task <id>` judges what the branch touched and records it for the done gate.
It never runs per commit. Type and lint errors can block; file size, complexity, duplication,
coverage and lint warnings warn unless `health.blockVanity` is set.

When getting worse is right:

- **A planned regression** in the plan ("## Planned regressions", with a limit, an end date
  and a reason), approved with the plan.
- **An exception:** `orchid ratchet allow <metric> <scope> --task <id> --reason "..."`. An
  agent's request is a yes/no question for you. Strict tasks get none.
- **A spike:** `orchid task spike <id>` skips the ratchets, but its stream cannot merge until
  they pass.

A refused ratchet counts toward the task's retry budget, and then the task comes to you. The
reviewer flags gaming (`orchid task review <id> --verdict gaming`), which counts the same.

## Maintenance

`orchid sweep` (and the daemon, weekly) files maintenance candidates in the inbox: the largest
files, hotspots, duplicated code, areas without tests, bugs that keep coming back, and stale
docs. Each has a cost and a benefit, and a weekly poll lets you rank them. The top picks move
into the `maintenance` lane, which gets about 20% of stream time (`maintenance.share`). Plans
and handoffs list "Redo-better candidates".

## Standard checks

`standards` in the config turns on presets that `orchid standards` runs:
`conventional-commits`, `docs-check`, `contract-kits` (with `contracts`), and `risk-review`
(review depth by risk). Wrap it as evidence: `orchid run commit -- orchid standards`.

## Docs that stay true

`orchid docs check` finds docs that drifted from the code:

- **Covered code.** A doc says what it covers with `<!-- orchid:covers src/parser/** -->`, or
  in `docs.map`, or in `docs/doc-map.json`. A branch that changes covered code without
  touching its doc is flagged, unless a commit says `Docs: unaffected — <reason>`. Workers get
  a nudge before they edit covered code, and the done gate warns.
- **Staleness.** After `docs.staleAfterCommits` (10) commits to its code, a doc is stale until
  it changes or `orchid docs verify <doc>` marks it checked. Stale docs become maintenance
  candidates.
- **References.** Backticked paths, links and anchors, `npm run` scripts, `orchid` commands,
  config keys and `name()` symbols must exist. History (`docs/decisions.md`, and any docs/archive folder)
  is exempt. Put `<!-- docs-check: ignore-next-line -->` (or `ignore-next-block`) before an
  example.
- **Generated sections.** `<!-- orchid:generated commands|config|skills -->` blocks are
  rewritten by `orchid docs gen` and compared by the check.
- **Size, without fixed limits.** Hubs (README, CLAUDE.md, docs/README.md) link to topic
  files instead of growing. A doc no hub links to is an orphan. A doc that grew by more than a
  quarter on a branch gets advice: split it, summarise it into an index, or archive what
  shipped. `orchid docs size` prints the report. A project can still set caps in
  `docs.maxLines`.
