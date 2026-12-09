---
description: Read before changing how src/db/sqlite.ts waits for SQLite's write lock. A write (BEGIN in Database.transaction, or run or exec outside a transaction) waits as long as another connection committed during the last busy timeout, and fails with "database is locked" only when the holder made no progress for a whole timeout; a deferred transaction is query_only; every connection has a positive busy timeout; no module reaches the driver under Database or writes through a read (#438, #317).
topic: database is locked SQLITE_BUSY busy_timeout busy handler starvation data_version write lock wait deferred query_only RETURNING raw driver Windows parallel writers
status: active
areas: src/db
---
# 2026-12-09: A write waits while the lock changes hands

## What failed

`test/cli/parallel-writes.test.ts` failed once on Windows CI (Node 22, run 48393422710): one of
four writer processes printed `database is locked`. Every `addTask` there is a `BEGIN IMMEDIATE`
transaction on a connection with a 5 s busy timeout, so the failure was not a write that skipped
the wait. The test took 8.3 s that run, against 2.0 to 4.6 s on the 42 passing Windows runs in the
other CI logs searched (118 failed jobs of the last 150 CI runs; this was the only "database is
locked" among them), and other tests in the same job were slow too: one writer waited a whole busy
timeout.

## Why a busy timeout runs out while the database is busy, not stuck

SQLite's busy handler sleeps and tries again, up to 100 ms between tries, until the busy timeout is
spent in total. A writer that has just committed starts its next transaction at once and takes the
lock again without sleeping. So the lock stays with one process for most of its work, and a waiter
gets in only when its try lands in the instant between another process's COMMIT and next BEGIN.
Measured on Linux with four writers of 25 transactions each: the lock changed hands only 3 to 5
times in 100 transactions, and the last writer waited for nearly all the others' work. When that
work takes longer than the busy timeout (a loaded Windows runner, where each commit flushes to
disk), the waiter fails though no process is stuck. With small timeouts the same harness failed
every run before this change (112 failures in 12 runs, each after exactly one busy timeout, error
code 5), and never after it.

## The decision

- `Database.waitForLock` wraps every attempt to take the write lock outside a transaction: the
  BEGIN of `Database.transaction` (every mode), and `run` and `exec` when no transaction is open.
  On SQLITE_BUSY it reads `PRAGMA data_version`, which changes exactly when another connection
  commits. If it changed since the wait began, the other writers are making progress, and it waits
  another busy timeout. If not, the holder is stuck, and the error is passed on. The busy timeout
  keeps its meaning (how long a stuck holder is waited for); it is not raised.
- `get` and `all` are reads: in WAL a reader never waits for a writer, so they do not pay for the
  extra pragma. A statement that writes and returns rows (`RETURNING`) would write through them,
  so the guard keeps `RETURNING` out of `src/`.
- A deferred transaction runs with `PRAGMA query_only = ON`. It takes the write lock at its first
  write, and if another connection committed since it began reading, SQLite answers "database is
  locked" at once, without waiting, so a write in one is refused every time, not only under load.
  No caller in `src/` uses `.deferred`.
- The constructor refuses a busy timeout that is not a positive whole number of milliseconds: a
  connection that does not wait fails whenever another process writes.

## Guards

- `test/db/lock-wait.test.ts`: for each write path (transaction, `.exclusive`, `run`, `exec`), a
  second process holds the write lock for five busy timeouts, committing every 20 ms; the write
  must succeed. A stuck holder must still fail the write after one timeout, not when it lets go. A
  deferred write is refused; a zero, negative, fractional or infinite busy timeout is refused.
- The same file scans `src/` so no module but `src/db/sqlite.ts` reaches the driver under
  `Database` (`.raw.exec`, `.raw.prepare` and every other `DatabaseSync` member) and no statement
  uses `RETURNING`. Opening a connection is already limited to the files listed in
  `test/authority/supervised-ledger.test.ts`, and every connection goes through the constructor.

## What it does not do

A waiter is not given a place in a queue: SQLite has none, and while other writers keep committing
it may wait longer than the busy timeout. Every Orchid writer runs a bounded amount of work, so the
wait ends when they do.
