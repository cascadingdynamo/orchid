---
description: Database.transaction (src/db/sqlite.ts) is the one way to open a SQLite transaction; every one counts toward inWriteTransaction from its BEGIN, deferred ones too; exec and prepare refuse a statement that opens one, and test/db/raw-transactions.test.ts keeps BEGIN, COMMIT, ROLLBACK and SAVEPOINT out of every other module (#379, #317 class 5).
topic: transaction inWriteTransaction write lock deferred immediate BEGIN COMMIT ROLLBACK SAVEPOINT raw exec prepare account migration lease git under lock
status: active
areas: src/db, src/streams, src/ledger
---
# 2026-12-09: Every transaction goes through one counted entry point

## The class

`inWriteTransaction()` tells code that must never run under the ledger's write lock (a git read,
`readPlace`, a lease claim) that it is inside one. It counted only `.immediate` transactions
opened by `Database.transaction`. Two paths escaped it (#379, found reviewing #372):

- a `.deferred` transaction, which takes the write lock at its first write;
- `src/streams/account.ts`, which ran its own `BEGIN IMMEDIATE` ... `COMMIT` for the spend-table
  migration.

That is #317 class 5: a rule enforced in one path only.

## The decision

- `Database.transaction` is the one way to open a transaction. Every transaction it opens counts
  from its BEGIN to its end, whatever the mode. A deferred one may write at any point inside, and
  the count cannot see that coming, so it counts from the start. Savepoints inside one add nothing:
  the outer transaction is already counted.
- `Database.exec` and every prepared statement's `run`, `get` and `all` check whether the
  statement left a transaction open that was not open before. If so they roll it back and throw,
  so a raw `BEGIN` or `SAVEPOINT` fails at once instead of holding the lock uncounted.
- `test/db/raw-transactions.test.ts` scans every string literal in `src/` for transaction
  statements (any case, extra whitespace, template strings, `exec`, `prepare` and `run` calls, more
  than one statement per string) and allows them only in `src/db/sqlite.ts`, with the reason
  written beside it. This also catches what the run-time check cannot see: a balanced
  `BEGIN; ...; COMMIT` in one `exec`, and a `COMMIT` or `ROLLBACK` that ends a transaction someone
  else opened. A self-test checks the scanner still sees the entry point's own statements, and
  mutation cases list the forms it must catch and the non-SQL words it must leave alone.
- `account.ts` now migrates in `db.transaction(...).immediate()`: still IMMEDIATE, still looks
  again for the billing column under the lock, still rolls back on a throw. It never nested.

## Why not count only deferred transactions that have written

SQLite does not say when a deferred transaction takes the write lock, and asking after every
statement would cost more than it saves. No caller in `src/` uses `.deferred` today. Counting it
from the start is the conservative choice: a reader that wants to run git can do it outside the
transaction.
