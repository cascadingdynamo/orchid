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
  name a package that a manifest tracked in that checkout declares. A path, a subpath or an
  undeclared name can be a file the tested code should have provided, so it stays unknown.
- Two results rule it out. A pass earlier in the same folder already had the package. A line the
  passing run prints too does not tell the runs apart.
- One failure without that evidence makes the whole command unknown again, so a test that really
  alternates stays visible after a setup failure. The bug report judges each bug by its own failures.
- Only Node's and Python's own messages are read. Any other form reads as unknown. Orchid installs
  nothing and keeps no list of environments.
- Nothing changes in what counts. These failures still cost no retry, are no case of a bug and don't
  count as repeated failures. A later pass is evidence for its own commit only.
