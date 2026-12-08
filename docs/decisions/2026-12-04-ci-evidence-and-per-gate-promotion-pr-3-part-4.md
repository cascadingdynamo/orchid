---
description: CI evidence and per-gate promotion (PR 3, part 4). Every gate is named, and each has its own mode.
topic: ci evidence per-gate promotion
status: active
---
# 2026-12-04: CI evidence and per-gate promotion (PR 3, part 4)

- **Every gate is named, and each has its own mode.** Gate events now carry `gate`, and
  every check reads `gateMode(config, gate)`: task moves (promote, plan, approval, order,
  deps, evidence, regression), `unwrapped_run` (tests outside `orchid run`), `editor` (one
  editing agent per stream), `slots` (the stream cap), and the code gates (reuse, patterns,
  duplicates, boundaries). Older events without the field are mapped by their shape.
- **`orchid gates report [--days 7]`.** Per gate: how often block mode would have refused,
  how often it did and was forced, the most common reasons (task ids and hashes masked, so
  the same reason groups), and advice. A warn-mode gate with nothing in the window is
  "ready for block", with the exact config line; one that still fires says how often.
  Promotion stays a human decision: the report suggests, it never changes the config. The
  daily warn-mode tally in #activity now groups by gate and points at the report.
- **CI as evidence.** `orchid ci sync [--task] [--stream] [--sha]` reads the GitHub check runs
  on the task's head commit (`gh api repos/<repo>/commits/<sha>/check-runs`, behind the
  `CiSource` interface with a fake for tests) and records a `ci` run on that commit: exit
  0 when every check completed as success, neutral or skipped, 1 when any failed. Pending
  or absent checks record nothing. A changed verdict adds a row; the same verdict does not.
  `checks.requiredKinds: ["ci"]` makes the done gate wait for green CI. A ci run also
  counts as the test evidence, since CI runs the tests on that exact commit.
  Amended 2026-12-08 (#317): `--sha` is resolved to a full commit id before the forge is asked,
  and nothing is recorded when the forge reports checks on another commit. With `--stream`
  naming another stream, the run counts for that stream's task at hand, never the caller's; an
  agent may name only its own task. The run is marked as read from the forge, which is what
  lets it prove a failure ([Plan from the owner's intent](2026-12-08-plan-from-the-owners-intent.md)).
  `orchid check` follows the same stream rule, and a check against another `--base` counts for
  no task.
- **Repeated failures across streams** were already merged by part 1: a bug's fingerprint
  is the same whichever stream hits it, so hits from different streams count toward one
  bug, and the root-cause task is one inbox item.
