---
description: The job queue admits the next run of a kind only when its measured peak memory plus headroom is free while other jobs of its pool run; peaks come from the drop in available memory during a run (vm_stat on macOS, #217); doctor recommends pools.test by a stated heuristic; the pool stays the ceiling (#150).
topic: test concurrency memory admission peak pools recommendation
status: active
areas: jobs, setup
---
# 2026-12-07: Test concurrency from measured memory

Owner request (#150, approved for phase D): two large test runs exhausted RAM on the Deck while
the owner used it, and agents had to be held to 2 vitest workers by hand. Pools were static and
only builds waited for memory.

## Decision

- No new subsystem: the machine-wide queue (`src/jobs/queue.ts`) keeps each finished run's peak in
  its `history` table (new nullable `peak_mb` column) and a waiting job's reason (`wait_reason`).
  Both columns are added in place to an older jobs.db; it is not backed up first, unlike the
  ledger, because it holds only live jobs and recent measurements, and an older Orchid still
  reads it.
- Admission reuses the `minFreeMb` path: while another job of the same pool runs, a kind needs its
  recorded peak (highest of the last 5 runs) plus `headroomMb` (default 1024) free. Same pool
  only: a running build does not hold tests (review of the branch; `minFreeMb` still covers the
  machine). With nothing of its pool running, a job starts as before, so a peak measured high (it counts concurrent jobs) slows the queue but never
  stalls it. A kind with no history behaves as today. Slots stay the ceiling.
- Peak = available memory at the start minus the lowest reading during the run, read every
  second with `os.freemem` (Linux, Windows) or `vm_stat` (macOS). Considered: `process.resourceUsage()` covers only Orchid's own process, Node
  exposes no child rusage, and walking the process tree needs /proc on Linux and a separate
  command on Windows. The available-memory drop works on Linux, macOS and Windows with no
  per-process lookup; its limits (counts other growth, nothing for sub-second runs) are in
  docs/guide/quality.md.
- Amended 2026-12-08 (#217): measured admission was first skipped on macOS, because `os.freemem`
  there counts only free pages. That reading also held a kind's `minFreeMb` (2400 MB for builds)
  against a Mac with plenty of cache to spare, until the run gave up. macOS now reads available
  memory from `vm_stat` (free + inactive + speculative pages, as Linux's MemAvailable and Windows'
  available memory count), falling back to `os.freemem` if it can't, and admission is the same on
  every system.
- `jobs.db` (and the ledger, account and Discord databases) set `busy_timeout` before switching
  to WAL and retry the switch until it, in the one opener (`src/db/sqlite.ts`; SQLite skips its
  busy wait for that lock upgrade), and the jobs.db columns are added in one
  immediate transaction with the check inside: concurrent opens of an old file otherwise failed
  with "database is locked" or "duplicate column name".
- `orchid doctor` (and so setup) recommends `pools.test` as min(half the CPU threads, (GB - 4) / 4), at
  least 1, and says it is a heuristic (#140: metrics inform, they don't dictate).
- The wait reason is printed once by the waiting run and shown as one line in `orchid run --queue`,
  `orchid status` and the dashboard.
