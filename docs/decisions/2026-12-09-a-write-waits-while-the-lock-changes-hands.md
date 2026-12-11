---
description: Read before changing how src/db/sqlite.ts waits for SQLite's write lock. A write (BEGIN in Database.transaction, or run, one-statement exec or pragma outside a transaction) waits as long as another connection committed during the last busy timeout, up to LOCK_WAIT_WINDOWS timeouts or a caller's deadline; it fails with "database is locked" at once only when the holder made no progress for a whole timeout. Several statements in one exec run in one waited transaction; get and all only read; the driver is private; a deferred transaction is query_only; every connection has a positive busy timeout (#438, #317).
topic: database is locked SQLITE_BUSY busy_timeout busy handler starvation data_version write lock wait deferred query_only RETURNING get all read only exec several statements raw driver private lease deadline waitingUntil LOCK_WAIT_WINDOWS Windows parallel writers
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
  BEGIN of `Database.transaction` (every mode), and `run`, a one-statement `exec` and `pragma` when
  no transaction is open. On SQLITE_BUSY it reads `PRAGMA data_version`, which changes exactly when
  another connection commits. If it changed since the last try, the other writers are making
  progress, and it waits another busy timeout. If not, the holder is stuck, and the error is passed
  on. The busy timeout keeps its meaning (how long a stuck holder is waited for); it is not raised.
- Only one statement is ever tried again. A BUSY statement changed nothing, so running it again is
  safe; a string of several had committed the ones before it. So `exec` outside a transaction runs
  several statements in one transaction of its own, whose BEGIN waits (the review of #443 saw the
  first of two statements run sixteen times without this). A string with several statements and a
  transaction statement among them is refused before any runs.
- The wait has two limits though others keep committing: `LOCK_WAIT_WINDOWS` (10) busy timeouts in
  a row, after which it fails with "database is locked: waited 10 busy timeouts ...", relative to
  the connection's own timeout rather than a fixed time; and a caller's deadline, set with
  `waitingUntil(deadline, fn)`.
- `withLease` (src/ledger/lease.ts) runs each try under `waitingUntil` with its own deadline, so a
  lease wait ends near `waitMs` (30 s by default), past it by at most about one ledger busy timeout
  (5 s), instead of after up to ten of them: the lease's `waitMs` is its caller's limit for the
  whole wait, and the ledger wait inside one try must not outlast it.
- The lease had the same starvation one level up (#549): a holder that released and claimed again
  at once always beat waiters that read the row every 50 ms, so the third of three busy processes
  waited out its whole `waitMs` on a slow Windows runner. Waiters now take turns in a line of
  `lease-wait:<name>:<token>` rows, first come first served. One rule (livePlace) says whether a
  place counts, for every reader of the line: its waiter is not provably gone (holderGone, as for a
  holder) and its row still moves. A waiter rewrites its place with a new beat every 250 ms, and a
  reader that has seen the same row for 2 s on its own monotonic clock skips it, so a place left by
  a crash, a reused pid (Windows records no start), another host, or a removal that failed holds
  the line up for 2 s at most, with no wall clock compared. Removing a place on give-up is bounded
  by the wait's deadline like every other write here, so it never stretches the wait past `waitMs`.
  A waiter whose place vanished (a ledger reset) takes a new one, and a ledger it cannot write
  (read-only) is waited on without a place, so the wait still ends as a lease wait.
- `get` and `all` only read: in WAL a reader never waits for a writer, so they do not wait for the
  write lock or pay for the extra pragma. They refuse, before running, any SQL that is not a read:
  SELECT, VALUES, EXPLAIN, WITH whose main statement is a SELECT or VALUES, or a PRAGMA from a list
  of known reads (`table_info(t)` and the like; an argument-less PRAGMA can act, as `wal_checkpoint`
  does). A statement with `RETURNING` is a write by its verb (INSERT, UPDATE, DELETE, REPLACE). The SQL is read past strings, quoted names and comments
  (`sqlShape`), once per prepared statement.
- The driver is the private field `#raw`, so the compiler keeps every other module on the methods
  that wait and count. Tests that need the driver open their own `node:sqlite` connection.
- A deferred transaction runs with `PRAGMA query_only = ON`. It takes the write lock at its first
  write, and if another connection committed since it began reading, SQLite answers "database is
  locked" at once, without waiting, so a write in one is refused every time, not only under load.
  The switch is made inside the transaction's try, so a throw there rolls back and keeps the count
  right. No caller in `src/` uses `.deferred`.
- The constructor refuses a busy timeout that is not a positive whole number of milliseconds: a
  connection that does not wait fails whenever another process writes.

## Guards

- `test/db/contend.ts` stages contention in the test's own process: the next attempts at a write
  fail with SQLITE_BUSY, with or without another connection committing before each failure. Tests
  count attempts instead of trusting another process to commit within one busy timeout, which a
  loaded CI runner does not promise: the first version of the exec test failed on CI that way (its
  helper process also crashed when it lost the lock between its own COMMIT and BEGIN). It drives
  time the same way: a busy attempt that takes `advanceMs` moves `performance.now()` on by exactly
  that much and sleeps not at all, so a deadline passes after a known number of attempts. With real
  sleeps, a slow runner's commits ate into the deadline and fewer attempts fit (PR #443's CI). Its
  connection is closed through `onCleanup`, before the test's folder is removed, whatever order the
  test file imported its helpers in; `test/env/host-neutral.test.ts` refuses a helper module's own
  `afterEach`.
- `test/db/lock-wait.test.ts`: for each write path (transaction, `.exclusive`, `run`, `exec`,
  `pragma`), three busy attempts while another connection commits are waited through and the write
  lands once; SQLITE_BUSY_SNAPSHOT (517) counts as busy too; with no commit in between, the first
  busy attempt is reported. One busy attempt more than the cap, with commits, fails with the
  `LOCK_WAIT_WINDOWS` error after exactly that many; a `waitingUntil` deadline ends the wait at the
  first attempt that ends at or past it (the third of 50 ms for 120 ms) and ends with its call. Two statements in one `exec`, with the lock
  lost after the first commits, each run once. Every form of a write through `get`/`all` is refused
  (19 forms) and every form of a read passes (13 forms). A failing `query_only` switch leaks
  neither transaction nor count. One real second process that holds BEGIN IMMEDIATE until it is
  killed checks that SQLite's own busy wait ends and is reported.
- `test/ledger/lease.test.ts`: a lease wait with `waitMs: 300` against endless busy attempts with
  commits ends with `LEASE_WAIT` after fewer than `LOCK_WAIT_WINDOWS` of them.
- Opening a connection is limited to the files listed in `test/authority/supervised-ledger.test.ts`,
  and every connection goes through the constructor; the driver under it is private.

## What it does not do

A waiter is not given a place in a queue: SQLite has none. While other writers keep committing it
may wait up to `LOCK_WAIT_WINDOWS` busy timeouts (50 s for a ledger) before it fails. Every Orchid
writer runs a bounded amount of work, so in practice the wait ends long before that.
