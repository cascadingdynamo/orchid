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
- Point to missing setup only when the failed run's log says so. Every missing-module line in it must
  give a package's name, and a manifest tracked in the run's folder or above it must declare that
  package (an npm alias by the name the code imports). A path, a subpath or an undeclared name can be
  a file the tested code should have provided, so it stays unknown. So does a package only a sibling
  declares: installing would not help. The limit: when tests run from the root, a package only a
  workspace member declares is unknown.
- Orchid quotes the log and does not check what is installed. The package can be there but not
  built, or its name can be in a test's own text. So the message says what the log says, advises to
  install or build, and asks for a check with `--repeat 5`.
- Two results rule a package out. An earlier run in the same checkout that passed, in a folder whose
  manifests (its own or above it) declare the package too, already had it. A pass in a package that
  never declared it does not count. And a package the passing run did not find either does not tell
  the runs apart; the first one that does is named.
- An earlier run with no exit code may still be running, and may have had the package. After a
  `kill -9` the exit code stays empty for good, so that command reads as cause unknown in that
  checkout and commit.
- One failure without that evidence makes the whole command unknown again, so a test that really
  alternates stays visible after a setup failure. The bug report judges each bug by its own
  failures. One log can hold a missing package and another failure, so the run message and the
  report both say to check that nothing else fails.
- The bug report also lists mixed results whose failed log had no error line and so recorded no bug,
  by their command. No bug is made for them, so bug counts stay as they were.
- `orchid run --repeat` compares its own runs. When they all went one way and another run on that
  commit went the other, it shows the two together, and does not call the failure real. A run from
  another folder of the checkout does not count here: it can be another package's test. One whose
  checkout is gone does, because Orchid can't tell its folder. Elsewhere the message names both folders.
- Only Node's and Python's own messages are read. Any other form reads as unknown. Orchid installs
  nothing and keeps no list of environments.
- The weekly Discord post and event give run numbers without commands or log paths, which can hold the
  home folder's name; `orchid bug report` has both. The event puts the bug list last, so its length limit cuts
  that and not the usage and gate lines.

## What counts

- Repeated failures are counted as before. A later pass is evidence for its own commit only.
- A worker is excused only when every run of its task that failed since the worker started was on a
  clean tree, and the same command also passed on that commit. Up to v0.7.0 any mixed result among the
  last 20 runs excused every later worker, one that failed on its own uncommitted changes included, so a
  task could be retried without end. The limit: when every worker has a failure of its own that a rerun
  explains, none is counted, and the task is still retried. The worker may still have failed on something no run shows, so its
  note names the latest run that was not counted and gives no cause.
- Bug hits, cases, areas and escalation are unchanged too. A mixed result still takes every failure of
  that command and commit out of its bug's hits, one with uncommitted changes included. The report
  does not explain that one as the same code: it marks it and says the code may have differed.
