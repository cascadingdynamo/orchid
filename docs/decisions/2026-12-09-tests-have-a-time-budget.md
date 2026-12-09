---
description: Read before changing vitest.config.ts, test/time-budget.ts, test/setup-env.ts or the CI test jobs. Every test has a time budget and fails past 75% of it; the suite caps its workers by free cores; CI jobs fail past 75% of their timeout, and Windows runs in two parts.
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
  passes only when both of its parts passed. Linux (140–210 s of 20 minutes) and macOS (360–600 s
  of 20 minutes) stay whole.

**Rejected.** Raising timeouts or retrying failed tests: both hide the cost instead of showing it.
A per-file budget table: vitest's own per-test timeout already states a budget beside the test,
and a table would drift from the files.
