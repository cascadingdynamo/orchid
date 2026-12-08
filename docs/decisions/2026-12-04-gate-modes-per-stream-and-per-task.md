---
description: Gate modes per stream and per task. Marc asked for gate modes per stream, set by the orchestrator, and settled on this shape.
topic: gate modes per stream per
status: active
---
# 2026-12-04: Gate modes per stream and per task

Marc asked for gate modes per stream, set by the orchestrator, and settled on this shape.

- **Layers.** Project default and per-gate modes, then the stream's, then the task's. Each
  layer can only tighten what is below it, except a stream loosened with the owner's yes.
- **Levels.** The project and its streams are off, warn or block. **Strict** exists only for
  one task. It means block, plus no ratchet exceptions, a clean adversarial review of the
  final commit (`orchid task review <id> --adversarial --verdict clean`), and evidence re-run
  on that commit (which the done gate already demands).
- **Risk tiers tighten.** Low follows the stream, medium is at least block, and high is
  strict. The orchestrator or the owner can also make one task strict
  (`orchid gates set all strict --task <id>`). A task never loosens.
- **Loosening needs the owner.** `orchid gates set <gate|all> <mode> --stream <s>` tightens at
  once. Loosening run by an agent becomes a confirm question, applied when the owner says yes
  and dropped on a no. Run by the owner directly, it applies at once. Every change is a
  `gates.changed` event.
- **Shown where work is watched.** The board (dashboard and `/orchid streams`) shows each
  stream's modes and each open task's effective mode when it is block or strict.
  `orchid gates show` lists them all. `orchid gates report` adds a per-stream section: a
  stream still in warn whose tasks finished with nothing that would have been refused is
  "ready for block".
- **A project's "off" stays off.** A high-risk task does not switch on a gate the project
  disabled.
- Modes are stored in the ledger's settings table (`gates.stream:<id>`, `gates.task:<id>`), so
  this needed no schema change.

## Amended 2026-12-08: one approval per high-risk plan (#286 D3)

The owner approves a high-risk plan once. Where the spec gate holds the task (block or strict),
the spec is written before the plan approval is asked, and that yes approves the spec as well,
since both are the same file: the spec question is skipped while the plan reads as it did when
the owner was asked. Landing then needs no new yes: the plan approval covers it until the work
departs materially from the plan, risk or authority. That means the plan's scope, risk or spec
sections changed since the owner was asked (a different ## Files list or more tests do not count
on their own), a gate on the task was forced past after the yes, or no approval is on record.
Only then does landing ask, once per head commit, naming what departed. The adversarial review,
the evidence on the final commit, the protected-file question and the release question are
unchanged.

