---
description: A task whose source is a bug report (its wording, a bug or security label, a reproduced bug, or a bug-fix answer about the next release) goes to the fix lane wherever it is made, unless a lane was chosen; Orchid's own adopt checks are never a task in front of the owner's first request (#241).
topic: lane fix feature bug report classification adopt pacing first request
status: active
areas: all
---
# 2026-12-08: Bug reports go to the fix lane; the owner's first request comes first

## Context

In the #107 pilot the owner gave Orchid one request: a bug report to fix. The version under test
(v0.1.0) made two tasks, Orchid's own adoption checks and the owner's fix depending on them, both
in the feature lane by default. Usage pacing at 88% of the week opened only the fix lane, so
neither could start, and after 40 minutes no worker had run. Plain Claude Code fixed it in 64 s.

## Decision

- **One rule for the lane** (`laneFor` in src/streams/lane.ts). A lane someone chose (`--lane`, a
  `lane:<x>` label) stands. Otherwise a task is fix work when it serves a reproduced bug
  (`--serves bug:<proof>`), carries a `bug`, `regression` or `security` label, or its wording
  reads as a bug report: a line starting "Bug:", "bug report", or fixing a bug, crash, regression
  or defect. The wording test is narrow on purpose: "Debug view" or "bug tracker" stays a feature.
- **Every place that makes a task uses it**: `orchid task add` (no longer defaulting to feature),
  an accepted plan piece, an issue the sync takes in, and work Orchid files itself
  (`addFoundTask`).
- **Plan pieces read the owner's request too.** An accepted task piece is fix work when it, its
  goal, or the owner's answer about the next release reads as a bug report, since the first plan
  is drafted from that answer. A drafter marks a task under a bug-fix answer that is not a fix with
  `orchid plan propose-task --lane feature`. When the answer is a bug report, the orchestrator's
  prompt says so and says to put nothing before the fix.
- **Adopt's checks are not a gate.** Since [Plan from the owner's intent](2026-12-08-plan-from-the-owners-intent.md)
  adopt drafts no "Adopt Orchid" phase, so nothing turns its checks (doctor, tests, docs check,
  health baseline) into a task the owner's request depends on. The checks stay the owner's steps
  after `adopt --apply`, and a fix's own checks cover the rest. Of the issue's two options (run
  them as fix-lane or maintenance work alongside, or fold them into the first task's checks), this
  is the second, with nothing new to build.
- **Saying why nothing starts** was done with #232: `orchid next` names the setting that holds work
  back, and the prompt tells the orchestrator to pass it on and not to promise a worker.

## Consequences

A request that mixes a bug fix with features ("fix the crash and add dark mode") makes every task
of that first plan a fix unless the drafter passes `--lane feature` for the features. That errs
toward starting the owner's work under pacing, which is the failure #241 reported.
