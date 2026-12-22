---
description: Why a command that failed and passed on one commit is reported as mixed results, and when Orchid names missing setup as the cause (#712).
topic: flaky intermittent test mixed results missing dependency setup rerun same commit bug report
status: active
areas: src/bugs, src/jobs/run.ts, src/streams/heal.ts
---
# 2026-12-22: Mixed results are not a diagnosis

## Why

[Bugs by class](2026-12-04-bugs-by-class-pr-3-part-1.md) called a run flaky when the same command
on the same commit had both passed and failed on a clean tree. In a v0.7.0 trial a run in a fresh
checkout failed because a declared package was not installed. A later run passed after setup, and
Orchid called the test flaky four times. A clean checkout does not show that its packages are there.

## Decision

- Report what is known: both run numbers, both logs, and that the commit is the same. The event is
  `run.mixed`, with the run numbers and a `cause` of `setup` or `unknown`. It is recorded once per
  command, commit and cause.
- Name missing setup only when the failed run's log says so. Every missing-module line in it must
  give a package's name, and a manifest tracked in the run's folder or above it must declare that
  package. A path, a subpath or an undeclared name can be a file the tested code should have
  provided, so it stays unknown. So does a package only a sibling declares: installing would not
  help. The limit: when tests run from the root, a package only a workspace member declares is unknown.
- Two results rule it out. An earlier run in the same checkout that passed, from any of its folders,
  already had the package (one still running may have). A line the passing run prints too does not
  tell the runs apart.
- One failure without that evidence makes the whole command unknown again, so a test that really
  alternates stays visible after a setup failure. The bug report judges each bug by its own
  failures. One log can hold a missing package and another failure, so the run message and the
  report both say to check for others.
- `orchid run --repeat` compares its own runs. When they all went one way and another run on that
  commit went the other, it shows the two together, and does not call the failure real.
- Only Node's and Python's own messages are read. Any other form reads as unknown. Orchid installs
  nothing and keeps no list of environments.
- The weekly Discord event leaves the logs to #activity and puts the bug list last, so its length
  limit cuts that and not the usage and gate lines.

## What counts

- Which failures cost a retry is unchanged, and so are repeated failures. A later pass is evidence
  for its own commit only.
- Orchid still judges a worker by the oldest failure of the task's last 20 runs, so an old mixed
  result can excuse a later, different failure. The worker's note therefore names the run that was
  not counted and gives no cause. Changing that rule is a separate decision.
- One count changes. A failure with uncommitted changes is not a result of the commit, so a mixed
  result there no longer takes it out of its bug's hits and cases. Such a bug can reach
  `bugs.rootCauseAt` sooner. It could before too, until the next clean run on that commit.
