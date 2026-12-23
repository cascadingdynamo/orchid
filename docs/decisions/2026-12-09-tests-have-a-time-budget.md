---
description: Read before changing vitest.config.ts, test/time-budget.ts, test/setup-env.ts or the CI test jobs. Every test has a time budget and fails past 75% of it; the suite caps its workers by free cores; CI jobs fail past 75% of their timeout, and Windows and macOS split the suite across runners. On Windows CI the hard timeout adds up to 120 s of room for runner slowdowns (#412).
topic: test time budget timeouts flaky load ci windows shards
areas: test, vitest.config.ts, .github/workflows
status: active
---
# 2026-12-09: Tests have a time budget, and a guard at 75% of it

Stabilization group G11 (#218, #336, #317 class 4). Tests failed by host and load rather than by
change: 15 s timeouts in the git-heavy real-base, merge and supervisor files at a load of 40 or
more, and Windows CI jobs running 1053–1466 s of their 35 minutes (main, five runs on 2026-12-09),
one cancelled at the old 20-minute limit with every test passing.

**Decision.**

- **One budget per test, in one place.** `test/time-budget.ts` holds the default (15 s; 60 s on
  Windows, where starting a process is several times slower) and is what vitest.config.ts uses. A
  test whose cost is inherent states its budget with `budget(ms, reason)`, in Linux milliseconds and
  scaled on Windows as the default is; a guard refuses a bare number as a test's timeout.
- **A guard at 75%.** test/setup-env.ts fails any test that took more than 75% of its budget on a
  developer's machine, with its numbers and what to do, so a test creeping toward its limit fails
  where the change that slowed it is made. On CI it prints a warning annotation instead. Windows
  runners have a long tail: over 39 Windows jobs on 2026-12-09, single tests took 2.6 to 3.6 times
  their 95th-percentile time once each, in different runs (gates.test.ts's walk: p95 20.8 s, once
  54.4 s; a merge test: p95 13.0 s, once 47.1 s). Failing there would fail on host variance, not on
  drift. No test with the default budget has a Windows p95 past 75% of it (the highest is 27.8 s of 60 s).
- **Workers by free cores.** The tests that time out spend their time in serial git and node
  processes, so their time grows with every runnable process on the machine (a 3 s merge test took
  16 s at about 3× oversubscription). Locally, the suite starts one worker per idle core, sampled
  for 300 ms when it starts, between a quarter of the cores and vitest's default. CI runners are the
  suite's alone and keep vitest's default.
- **Each file starts from an empty machine.** The home folder, job queue, account database and
  user config are per worker slot and emptied before each file (#354: `orchid status` read the job
  queue only when another file had made one).
- **Timing assertions count instead.** A test asserts order or counts, never that something
  finished within a fixed time (the wrong-key flood test, #218).
- **CI jobs: a guard at 75% of `timeout-minutes`.** The last step of every test job fails when the
  job used more than 75% of its timeout, so drift shows on a green run before a job is cancelled.
- **Windows runs in two parts.** Its test files add up to about 3,600 s on a 4-core runner, and
  merge.test.ts alone takes 400–580 s; `vitest --shard` splits them into about 1,600 s and 2,000 s.
  Each part has 30 minutes. The required checks keep their names: one job per Windows Node version
  passes only when every one of its parts passed. Linux (140–210 s of 20 minutes) stays whole.
- **Windows runs in three parts (2026-12-10).** In two parts, part 1 ran 820–1,223 s of its 30
  minutes on main (four runs, 2026-12-10), so a PR that adds tests could cross the 1,350 s guard
  with every test passing: PR #513 took 1,403 s (run 48551043938). It is split once more rather
  than given a longer timeout, as the guard says. The required check names are unchanged.
- **macOS runs in two parts too (2026-12-10).** Whole, it grew to 918–1,045 s of its 20 minutes,
  past the 75% guard with every test passing (PR #519, run 48518000208). It is split like Windows,
  and the same joining job reports `macos-latest · Node N`. This doubles macOS runner jobs, which
  #260 counts as scarce; the landing-candidate deferral (#339) keeps them to ready heads.

- **Split the runs that crossed the guard (2026-12-16).** Windows Node 22 part 3 took 1,429 s
  against a 1,350 s limit (run 49750154998). It now runs in four parts. Windows Node 24 and 26
  stayed below the limit across six PRs, so they keep three parts. On macOS, Node 22 took 1,013 s
  (49750253946) and Node 26 took 979 s (49750919685) against 900 s. Each now runs in three parts.
  This adds three runner starts to a full run. Every part must pass under the same time limits
  before the existing required check passes.

- **Linux runs in two parts, and the runs near the guard are split once more (2026-12-22).** With
  v0.7.1's tests, Linux took 878–934 s against 900 s (PR #718), Windows Node 24 part 3 took 1,539 s
  against 1,350 s (PR #714) and Windows Node 26 part 3 1,541 s (PR #718). macOS Node 22 part 3 took
  14 min 29 s of 15 (PR #718). So Linux runs in two parts, Windows Node 24 and 26 in four like
  Node 22, and macOS Node 22 in four. This adds three Linux, two Windows and one macOS runner start.

**Rejected.** Raising timeouts or retrying failed tests: both hide the cost instead of showing it.
A per-file budget table: vitest's own per-test timeout already states a budget beside the test,
and a table would drift from the files.

**Later the same day (#362, #363, #317 class 4).** The guard against bare timeouts read test files
line by line, so a named constant, `30 * 1000`, an options object or `timeout:` on its own line
passed it. It now reads them through the TypeScript program (`test/timeout-check.ts`, with the
`typescript` dev dependency's API): every timeout of it/test/describe, a hook or `vi.setConfig` is
followed through constants and imports, and only a call to test/time-budget.ts's own `budget()`
passes. Its self-test writes each form bare and through `budget()`. That API is marked unstable in
TypeScript 7; if it changes, the self-test fails rather than passing vacuously. CI is read as CI only
when `CI` is `true` or `1`, or GitHub Actions runs the job, so a leftover `CI=false` fails a slow test
locally. merge.test.ts was split by area into seven files (shared fixtures in
test/streams/merge-world.ts), so its time spreads across workers.

**Later again: the hard timeout and the budget are two numbers (#412).** On Windows CI, tests that
do not hang kept passing the 60 s timeout. GitHub's Windows runners have short slowdowns: for a
minute or two, every test running at that moment, in every worker, runs 4 to 15 times slower than
usual. In absolute time: tests that usually take 3 to 12 s took 65 to 74 s; sandbox.test.ts:245,
with a 21 to 23 s median, took 64 s; the worst, an 8 s test, took 104 s, about 96 s more than usual.
Linux and macOS runners showed none. The one 60 s number did two jobs: it was the hard timeout that
catches a real hang, and the budget the 75% guard measures drift against. They are now split.

- **On Windows CI a test gets fixed room on top of its budget.** A slowdown lasts a stretch of time,
  not a share of the test, so the room is a fixed amount: twice the budget, at most 120 s
  (`SLOWDOWN_ROOM_MS`). That covers every slowdown seen, the 96 s one included. A test that states no
  budget gets 180 s. A large budget gets 120 s more, not three times more, so a hang in it is still
  reported as that test's failure before the job's own timeout cancels the job, except in the nine
  pinned budgets listed below: history-scale's 600 s is 2,520 s on Windows against a 1,800 s job, and
  the 300 s ones (1,320 s) only fit if they start early in the job. Shrinking those is #421. This
  hard timeout is what vitest gets: `testTimeout`, `hookTimeout`, and what `budget()` returns.
- **The 75% guard keeps measuring the budget.** test/setup-env.ts reads it back with
  `nominalBudget(ctx.task.timeout)`, the exact inverse of the hard timeout, so a 45 s test still
  warns. Whether the run is CI is read once, when test/time-budget.ts loads, so a test that stubs `CI`
  cannot change its own timeout or turn its guard failure into a warning.
- **Linux, macOS and local runs get no room**, as before.
- **A guard holds every hard timeout within a quarter of the Windows job's timeout** (read from
  ci.yml), so a hang fails as a named test. Nine stated budgets were already past that share on
  Windows before any room (4 times 120 s or more); they are pinned in the guard, so the list only
  shrinks. Giving them smaller budgets or making them cheaper is #421; making the heaviest Windows
  tests cheaper is a separate task. A test skipped on Windows (its own or its describe's
  `skipIf`/`runIf` on `process.platform === "win32"`) never starts there, so its budget is not
  counted; test/timeout-check.ts reads that from the test file, with a self-test of each form.
