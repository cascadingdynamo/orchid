---
description: Read before changing Idle, its variants or idle.hours. Working hours are a third source of automatic Idle (by "working hours"); one rule decides which Idle may end or replace which; Maintenance is the user-facing name of the roadmap-done Idle and allows only reproduced bugs and security issues.
topic: idle working hours schedule maintenance roadmap done resume override landing
areas: src/actors, src/daemon.ts, src/streams/roadmap-done.ts, src/streams/next.ts
status: active
---
# 2026-12-09: Working hours, and Maintenance as the name for roadmap-done Idle

Issue #415, with the owner's decisions of 2026-12-09.

**Decision.**

- **Working hours are an Idle variant, not a mode.** Outside `idle.hours` Orchid is in its ordinary
  Idle with `by = "working hours"`, next to `idle.after` and `roadmap done`. The daemon judges the
  hours on its existing 60 s tick, under the `idleTrigger` actor, and is the only writer, so the
  owner watch keeps trusting only the daemon's writes of `idle`.
- **One rule for which Idle ends or replaces which** (bug class: a trigger clears an Idle it does
  not own). `leaveIdleOf(variant)` ends only its own variant, checked and cleared in one
  transaction; the working-hours trigger has no other way out. `enterIdle` lets any other variant
  replace a working-hours Idle and never the reverse, so the owner's Idle, `idle.after`,
  Maintenance and a forgery's Idle all survive the start of working hours.
- **The owner's Resume outside hours** records `idle.hours.override`, the start of the next window,
  in the one owner-resume path (`ownerLeaveIdle`) that Discord, the dashboard and `orchid idle off`
  share. It is an owner setting, so a write the daemon did not make is put back.
- **Quiet routine, loud failure.** The schedule's Idle posts no Discord notice, entering or leaving.
  The trigger checks its own result and throws when the state did not change; the daemon reports
  that once through the alert path, and again only after a tick has worked.
- **`idle.hours.landing`** (default off) lets the auto-land actor alone run in the schedule's Idle;
  its review, check, approval and merge rules are unchanged. Releases stay held.
- **One formatter** (`idleStatus`) gives every display the reason and the next change, in
  `timeZone`. `timeZone` is now validated in `loadConfig`.
- **Maintenance** is the name the owner sees for `by = "roadmap done"`. Nothing stored is renamed.
- **Maintenance narrowed, in two steps** (bug class: Maintenance lets through work that is not a
  reproduced bug). It let any fix-lane task through, including one an agent's wording alone put
  there, and any task marked critical. One predicate pair now decides both starting and ending it:
  `maintenanceKeeps` (bug and security fixes: the fix lane and critical tasks) is the work that
  stays in Maintenance rather than ending it, and for that work a checking agent (a verifier or
  reproducer) may start (`maintenanceCheck`), so every such task can get its reproduction, an
  issue or not (`orchid task repro` takes a proof for an issue-less fix). The fix itself starts only
  under `maintenanceWork`: a recorded reproduction, an evidenced bug (`--serves bug:`), or a bug
  or security issue from the forge, whose repro gate still holds work until a verifier reproduces it.
- **Only a checking agent Orchid registered checks** (#433; bug class: a gate trusts a fact the
  agent it gates can set). A checking agent is one registered with `--reproduce <task>` or
  `--verify <task>`: that command makes its worktree and writes a binding no other command sets,
  and the binding holds while the row keeps that task and worktree (`agent update` refuses to
  move them). Every worker start site asks `isCheckerFor`, never the agent's own `--kind`, and a
  test keeps it so. Recording any check result takes the owner or such a checker for that task, by
  one rule (`checkRecorderProblem`) and one writer a test keeps the only one: a reproduction, or
  that something does not reproduce, takes a `--reproduce` checker; a verification a `--verify`
  checker. The orchestrator and every other agent are refused. Checkers are registered under the
  same rule as blind reviewers (`requireReviewRegistrar`): only the owner or the orchestrator
  registers one, and only the owner passes `--session`. A checker
  bound to the task does not count as having worked on it; its implementers still do. This also
  closes the same gap for issue-backed tasks, which predates Maintenance.
- **Roadmap done is judged through the schedule's Idle.** `checkRoadmapDone` asks `nextWork` with
  `throughHours`, so the schedule's own "wait" cannot hide that the roadmap is done, and
  Maintenance replaces the working-hours Idle on the real path.
- **The dashboard** shows the next change as the last badge of the health row ("Work starts Mon 09:00",
  "Hours end 18:00", "Resumed until Mon 09:00"), updated on every refresh, read-only pages
  included; the state button carries the reason in its accessible label.

**Why.** The owner wants Orchid to develop only in the periods they set, to save subscription
usage, without a new subsystem; and a scheduled Idle must never resume work the owner stopped.
