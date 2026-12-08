---
description: Maintenance: budgets plus ratchets, the sweep and the share. From the design doc's "Maintenance" section, with Marc's answers on how ratchets should work and his list of ways ratchets harm development.
topic: maintenance budgets plus ratchets sweep
status: active
---
# 2026-12-04: Maintenance: budgets plus ratchets, the sweep and the share

From the design doc's "Maintenance" section, with Marc's answers on how ratchets should work
and his list of ways ratchets harm development.

- **Budgets plus ratchets.** A pure ratchet starts at zero on a fresh project, so each metric
  has an absolute budget (`health.metrics.<m>.budget`). New code and new areas are judged
  against the budget. Only where existing code is already outside its budget does a bar hold
  it: it cannot get worse, and each improvement tightens the bar until it reaches the budget,
  when the bar is removed. The owner's other project's current numbers become bars for what is over budget.
- **Where bars live.** In a committed `orchid.health.json`, not in the ledger, so a bar
  travels with the branch that changed it and merges with it. The first `orchid health` (or
  `orchid health baseline`) measures the main checkout and writes bars for what is over
  budget, so nothing is flagged retroactively. `--write` tightens improved bars and keeps
  granted exceptions; committing the file is how "the baseline updates when a merged change
  improves a metric".
- **Metrics.** Per file: `fileLines`, `complexity` (from a command's output and a pattern).
  Per area (a stream's owned paths, else the folder): `duplication`, `coverage` (from
  istanbul's json-summary, judged once an area has `minLines`, 200), `lintErrors`,
  `lintWarnings`, `typeErrors`. Each is on or off per project. **All are off by default**,
  because measuring runs project commands; the node and python templates turn on `fileLines`
  with a 400-line budget.
- **Mitigations** (Marc's list):
  1. Judged only at the done gate and the stream merge, never per commit. A **spike** task
     (`orchid task spike <id>`) skips the ratchets. Amended 2026-12-08 (#136): its stream
     never lands at all, whatever its health check says (it was: it could not be marked merged
     until the check was clean, and then it landed); see the
     [spikes decision](2026-12-08-spikes-never-land-and-share-what-they-make.md).
  2. **Behavioural** metrics (type and lint errors) can block. **Vanity** metrics (coverage,
     file size, complexity, duplication, lint warnings) warn even in block streams unless the
     project sets `health.blockVanity`. Risk tiers do not tighten them.
  3. A plan can declare **planned regressions** ("## Planned regressions": metric, scope,
     limit, end date, reason). The owner approves them at planning time (a confirm question at
     planned → ready). Once one lands, `--write` sets the bar to the new value. Coverage in an
     area where the change only deleted files is not judged.
  4. Ratchet refusals count toward the task's retry budget (`retryBudget`, 2), then the task
     is blocked and the owner gets a choice (re-plan, exception, drop; "spike" was taken out on
     2026-12-08, #136: a spike is not a way past the ratchets). The refusal
     says to rethink rather than retry. A missing health check is not a failure.
  5. The reviewer looks for gaming (meaningless assertions, arbitrary file splits, silenced
     rules) and records `--verdict gaming`, which counts as a failure.
  6. Ratchets complement review: risk tiers and review depth are unchanged.
- **Exceptions.** `orchid ratchet allow <metric> <scope> --task <id> --reason ...` from an
  agent becomes a yes/no question for the owner; the owner's own applies at once. Granted
  ones are kept in the baseline with their reason. Strict tasks get none.
- **Redo-better candidates** are a section of every plan (the ready gate's `redo_better`) and
  of every handoff (a `gate.would_block` from the SubagentStop hook). Both warn by default,
  even when the project's enforcement is block (`WARN_BY_DEFAULT`). Amended 2026-12-07 (#140):
  the section is optional, the gate is off by default (`OFF_BY_DEFAULT`), and the handoff
  warning is gone.
- **Scout rule** is a nudge in `orchid health`'s output, never a gate: it is easy to fake.
- **The weekly sweep** (`orchid sweep`, and the daemon every `maintenance.sweepDays`) files
  candidates in the inbox, lane `maintenance`, routed to the owning stream, each with cost and
  benefit: the five largest files over budget, hotspots (changed 5+ times in 90 days and at
  least half the budget long), duplicated code, areas with code and no tests, and bugs seen
  more than `bugs.rootCauseAt` times. It uses built-in measures only and never runs project
  commands. It then posts a poll (at most 10 candidates, 48 hours, default the oldest) and
  promotes the `maintenance.pollWinners` (2) most-voted to planned on the next sweep.
- **The share** is measured in stream-hours over `windowDays`. Maintenance may also open in
  fix-only usage mode. Amended 2026-12-07 (#140): the 20% floor that reordered `orchid next`
  is gone. The share is one upkeep-share readout, shown in `orchid next` and the weekly report;
  `maintenance.share` (default 0, none) is the owner's limit shown beside it. It never reorders
  or blocks work; telling the owner once over the limit is #103 rule 4.
- **Standard checks as presets** (`standards`): `conventional-commits` (the branch's
  commits; `orchid standards commit-msg` for a hook), `docs-check` (links in tracked .md files
  resolve, and backticked paths in the rules files and roadmap exist), `contract-kits`
  (`contracts`: every file in a registry has its kit's tests), and `risk-review`, which is
  review depth by risk. `orchid standards` runs them; wrap it to count as evidence.

## Amendments

- 2026-12-07: File size is a graduated indicator, not a 400-line expectation (#139, the owner). The 400 in `fileLines` stays a warn-only budget, but its message names the size tier as a hint; size alone is not a defect, and `orchid adopt` suggests a foundation task only when size, change frequency, copies and missing tests together justify it, with a Done when judged by review, never a line count. Tiers and factors: docs/guide/building-well.md#file-size.
