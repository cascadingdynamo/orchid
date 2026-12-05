---
description: Bugs by class (PR 3, part 1). Marc: "same issue coming up multiple times".
topic: bugs class
status: active
---
# 2026-12-04: Bugs by class (PR 3, part 1)

Marc: "same issue coming up multiple times". Built on a new branch, `claude/orchid-quality`
(PR 3, stacked on PR 2), so PR 2 stays stable for his round 3 test.

- **Fingerprint.** `bugFingerprint` keeps the lines that say what went wrong (error,
  assertion, FAIL, ✗ and so on) and the top three stack frames, with paths reduced to file
  names, line and column numbers, hex ids and numbers blanked, and run summaries (Tests,
  Duration) dropped. So the same failure on another machine, path or line is one bug.
- **Storage.** Migration 4 adds `bugs` (one row per fingerprint) and `bug_hits` (one per
  sighting, with task, stream, run, commit, and whether it was flaky).
- **Sources.** Every failed `orchid run` is recorded. Agents report errors and stack
  traces with `orchid bug add` (text, `--file` or stdin); worker rules say so.
- **Recurrence and root cause.** Repeats inside one task are one case (that is normal work
  in progress). When a bug shows up in `bugs.rootCauseAt` (2) distinct tasks or streams,
  Orchid files one inbox item, `BUG-<n>`, lane fix, listing every case: the cross-stream
  merge from research round 2. Later sightings update its list. The owner promotes it, as
  with every agent-found item.
- **Regression test required.** The done gate for a `BUG-<n>` task also needs a test file
  (`bugs.testPattern`) changed on its branch since it left main. Gate name `regression`.
- **Fixed, then reopened.** Done marks the bug fixed at the task's commit. If the same
  fingerprint shows up again, the bug reopens, its task goes back to the inbox, and the
  message names the commit whose fix did not hold.
- **Lessons.** `orchid bug lesson <id> "<line>"` stores the lesson and appends it to the
  owning stream's NOTES.md, which every fresh agent there reads. Done on a bug task asks
  for one. A later sighting of a bug with a lesson prints it.
- **Report.** `orchid bug report` (and #activity every `bugs.reportDays`, 7): recurring
  classes, hits by stream, fixes that did not hold, flaky tests.
- **Flaky tests.** A run is flaky when the same command on the same commit has both passed
  and failed on a clean tree. Its failures are marked flaky, are not counted as cases,
  do not trigger the repeated-failure escalation, and a worker that failed on one is not
  charged a retry. `orchid run --repeat N` reruns to tell flaky from real.
- Gate refusals now name their gate (promote, plan, approval, order, deps, evidence,
  regression), for per-gate enforcement later in this PR.
