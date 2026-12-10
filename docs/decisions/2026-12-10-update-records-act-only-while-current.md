---
description: Read before changing how update.json is read or acted on (src/update/record.ts, the keeper, the daemon's update check, orchid update --status) or how a rollback moves the install (rollback in src/update/update.ts, src/update/schema-guard.ts). A record is acted on only while the install is at the commit it expects; a rollback never moves below a known ledger's schema.
topic: stale update record update.json rollback schema version ledger newer than this Orchid keeper reset install moved by hand
areas: src/update/record.ts, src/update/schema-guard.ts, src/update/keeper.ts, src/update/update.ts, src/daemon.ts, src/cli/update.ts
status: active
---
# 2026-12-10: Update records act only while current; rollbacks never go below a ledger

Issue #488 (part of #317). On 2026-12-10 the owner's install had been moved forward by hand to
b99f062a. `update.json` still held a record from 2026-12-08 (5b647a5 → 65401c8) in status
`applied`. Its keeper had most likely stopped before the two minutes that mark an update healthy,
so nothing moved it to `done`. (The reflog shows no rollback on 12-08, and the keeper writes the
error "exited with null after starting" only when it rolls back, so the record read `applied`
until 00:09:37 on 12-10; `appliedAt` keeps the 12-08 time because a rollback does not change it.) The owner started `orchid supervise` in a new project; the daemon
migrated that project's ledger to schema 12 and exited soon after with no exit code (a signal).
The keeper read the old record, saw an "applied" update whose new version died within two
minutes, and rolled back (src/update/keeper.ts, the `applied` branch calling `rollback`, which
runs `git reset --keep <from>`): the install went back to 5b647a5, schema 8, and every daemon
start then failed with "Ledger schema version 12 is newer than this Orchid (8)". It then wrote
`rolled-back` with the error "exited with null after starting" into the record, which is the
file kept as `update.json.stale-2026-12-10`.

The class: acting on a persisted intent without checking that the world still matches it. Two
guards end it, each at one place every path goes through:

- **One currency check for the record (src/update/record.ts, `currentUpdateRecord`).** Every
  reader of update.json goes through it: the keeper after each child exit, the daemon's update
  check (announce, restart for a requested update), and `orchid update --status`. A record is
  current only while the install is at a commit its status expects: `requested` and
  `rolled-back` at `from`; `applied` and `done` at `to`; `ready` and `failed` at either (the
  keeper moves the install between them while it applies, and a failed rollback can leave
  either). For a global npm install the "commit" is the version it reports. Anything else is
  stale: the keeper and the daemon move the file aside into `update-stale/` beside it (kept, not
  deleted), say so once, and act on nothing. The move is a rename, so when two processes read at
  once only one says it, and a record rewritten between the read and the move is put back with
  a hard link, which never replaces a record written since. The folder has one fixed name so the
  agent sandbox hides it with the other files beside the job queue. `--status` only reports a
  stale record. When the install's commit cannot be read, or the move cannot be done safely,
  nothing acts and nothing throws.
- **A record names its install.** Several Orchid checkouts can share one state folder (on the
  owner's machine, the development checkout and the installed one). Each record carries the
  install it moves (`root`, its real path); a reader from another checkout leaves it alone,
  never dropping or acting on it. Records written before this have no `root` and are judged as
  above.
- **A schema floor in `rollback` (src/update/update.ts, src/update/schema-guard.ts).** `rollback`
  is the one way Orchid moves its install backwards, and its callers must pass the known ledgers.
  Before moving, it reads the target commit's ledger schema without running it: `git show
  <sha>:src/ledger/schema.ts` and the number of entries in its `MIGRATIONS` list, which is what
  that version's `SCHEMA_VERSION` is. The reader skips strings, template literals, comments and
  nested brackets, and matched `SCHEMA_VERSION` (and test/ledger/migrations.lock where present)
  at every commit that ever changed schema.ts, both shapes the list has had. The known ledgers
  are every project in the account database (every project this machine's Orchid has run), the
  projects the keeper's daemon runs, and those the record lists, each at the version the rollback
  would leave it: a backup the rollback restores counts at its own version. If any is newer than
  the target, or a ledger or the target's schema cannot be read, the rollback is refused: the
  install stays where it is, the record becomes `failed` with the reason, the keeper stops, and
  the message names each ledger and the commands to recover.

Why a schema floor and not only the currency check: a current record can still be wrong in a
way the commit cannot show. A record left `applied` by a keeper that was killed still matches
`to` for as long as the install sits there; a crash days later inside the next two-minute window
would still roll it back. The floor makes that harmless whenever a ledger has moved on.

Why refuse instead of rolling back and restoring every ledger: Orchid only restores backups it
knows were taken for this update (since it was applied, for the projects it recorded). A ledger
migrated by something else has no such backup, and guessing one would lose its newer work.

Left for later: a daemon ended by a signal (`exited with null`) inside the two-minute window is
still read as a failed start. With the floor and the currency check it can no longer move the
install below a ledger, but whether an owner's stop should roll an update back at all is its own
question.
