---
description: Read before keeping any answer about files, git or config in memory, or changing src/fs/stamp-cache.ts, src/ledger/lease.ts or src/fs/process-holder.ts. Every such cache is a StampCache (stamps hold ctime; an input that cannot be stamped means no caching), a guard over all of src enforces it with a reasoned allowlist; the project's places, program and bash lookups moved onto it; orchid-tips.json is read and written under a lease in the project's ledger (#324, #369, #317 class 3).
topic: cache stamp stale stampcache ctime guard places worktree list program path bash tips lease lock backup prune
areas: src/fs, src/authority/places.ts, src/shell/posix.ts, src/backup, src/ledger/lease.ts
status: active
---
# 2026-12-09: Caches answer only while their inputs are unchanged

Part of #317, class 3 (a cache or derived state answering after what it describes has changed).
#312 made `StampCache` for the git answers kept in src/backup (2026-12-08-fewer-git-per-snapshot.md);
#324 found the same class elsewhere. This makes the helper the one way for all of src.

**The helper moves to src/fs/stamp-cache.ts**, beside the other file primitives, so any area can
use it. What changed in it:

- Stamps hold ctime as well as mtime, size and inode. Ordinary writes do not change ctime back:
  a file rewritten to the same size with its old mtime restored (utimes) still changes the stamp.
  That matters for the caches below that feed a gate, whose inputs an agent may be able to write.
  It is not a proof against everything: on Windows a program can set ChangeTime
  (SetFileInformationByHandle), and on FAT ctime is the creation time or a copy of mtime. The coarse-time
  rule (no trust within two seconds) now counts the newest of mtime and ctime.
- `stampEntries(paths)` stamps paths themselves, links followed, folders not walked: an answer
  about which names exist (programs on PATH, the worktrees git records) changes with a folder's
  entries, not with every write inside it. A missing path stamps as missing, so one that appears
  changes the stamp.
- `joinStamps(...)` combines inputs of different kinds, with no stamp when any one has none. #361
  (git config reads per command) can key on the config files (`ownerConfigFiles` lists them) and
  the refs with it.

**Converted.**

- `ownerCache` in src/git/daemon-git.ts: the owner's global git config per place, kept against its
  own file stamp without the before-and-after check or the coarse-time rule. It now uses
  `StampCache.getFound`, for an answer whose input files are found as it is made (the global config
  and the files it includes); kept answers are checked against the files found when they were made.

- `projectPlaces` (src/authority/places.ts): the places the daemon acts in for an agent, a gate.
  Its `git worktree list` was kept two seconds on a timer, so a worktree removed or a gitdir record
  rewritten was trusted in that window. It is now kept against the root's `.git`, the git folder,
  the common folder, its `config` and `config.worktree`, `worktrees/` and each worktree's folder and
  `gitdir` file. A config with an `[include` section is not cached (the included files are not
  stamped), nor a listing with a relative gitdir (`worktree.useRelativePaths`): git lists that by its
  real path, which a link along it can change with no stamped file changing. The agents' area folders are listed afresh each time (a readdir, no git).
- `programPath` (src/fs/program.ts): the program Orchid starts by name. It kept a found path while
  it stayed runnable, so a program installed earlier on PATH was not seen until a restart. Now
  kept against every name the search tries in every folder (links followed). Not found is never kept.
- The Windows bash lookup (src/shell/posix.ts, now `findGitBash`): kept the bash found while it
  existed, with the same gap. Now kept against each folder's git.exe and the install's `usr\bin`
  and `bin\bash.exe`.

**The guard** (test/fs/cache-guard.test.ts, with test/fs/cache-scan.ts) replaces the line regex
over src/backup. It reads all of src as syntax trees, with the TypeScript parser the test runner's
bundler already carries (its parseAst export), declared as a dev dependency pinned to the
version the test runner installs. Nothing in src uses it; TypeScript 7 has no JavaScript API to
parse with. It reports:

- module level: any `let` or `var`; a `const` container (Map, Set, WeakMap, WeakSet, WeakRef,
  Array, Object.create, an object or array literal) that is empty, a WeakRef, holds a Map, Set or
  WeakRef in a property, or is changed anywhere in src (`.set`, `.push`, `x.y = ...`, `delete`,
  `Object.assign`), followed through imports, namespace imports and re-exports; and a `const` made
  by a function that keeps state in a closure, written in place or imported;
- classes: a static field that is not readonly, and a field holding a Map, Set, WeakMap, WeakSet,
  WeakRef or Object.create(...);
- at any depth: a variable or field named for a cache holding a container, or made by a call of a
  function whose name starts with cache or memo.

An UPPER_CASE table built with contents is a constant only while nothing changes it. Every
exception is listed with its reason: the process's own records (what it wrote, started or was
told), handles, fakes, things kept for one call, settings tests change, and the Discord route cache
(an answer from Discord, nothing on disk to stamp; it decides which project answers, not what an
agent may do). An entry that matches nothing fails, so the list stays true. An opt-out comment in
the source was the other choice; the list keeps the reasons in one place. Its own test holds a case
for each form a reviewer found the first version missed.

**One spelling for listed places.** `git worktree list` on Windows writes `C:/Users/...` (and may
keep an 8.3 short name), where every other path Orchid holds is `C:\Users\...` in its long form.
The listing is kept in the resolver's spelling (listedPlaces, through real()), so a cached answer
and a fresh one, and the places and the paths checked against them, are spelled alike (#317 class
4; found by the first Windows run). The stamp needs nothing Windows-specific: a worktree added or
removed changes the set of names under `worktrees/`, which the stamp lists, whatever NTFS does with
folder times.

**orchid-tips.json under a lease in the ledger.** saveTips runs in the daemon, in each hook
process and in `orchid undo`; pruneBackups in the daemon. Both read, changed and wrote the file
with no lock, so interleaved, a pruned tip's record came back naming a ref that was gone, and that
tip was not saved again until its branch moved. Both now run whole under one lease, a row in the
project's ledger (`lease:backup` in kv; src/ledger/lease.ts). Every process that reaches them (the
daemon's timed pass and approvals, the hooks' snapshot and undo point, `orchid undo`, a place
made again) already holds that ledger: backup.git and the ledger are both under `<root>/.orchid/`.

- **Claimed** in one short write transaction (BEGIN IMMEDIATE): the row is written only when there
  is none, or its holder is provably gone. A row is written whole, so none is seen half written.
- **The work runs between two transactions**, never inside one: it runs git (a fetch, a gc), which
  never runs under the ledger's write lock (#372). Claiming inside an open write transaction is
  refused; no caller does (checked: the hooks' claim transaction, the supervisor's and the CLI's
  transactions hold no backup work).
- **Released** in a `finally`, by deleting the row only where it still names this holder.
- **Who holds it** (src/fs/process-holder.ts): process id, host, the process's start and a random
  token. The start is read by one function for the holder and every checker, never worked out
  from the wall clock: Linux the boot id and the start ticks from /proc; macOS `ps -o lstart`, run
  in a fixed environment (LC_ALL=C, TZ=UTC0, a minimal PATH), because ps prints that time in its
  caller's locale and time zone. A clock step or a different caller cannot make a live holder look
  gone (#369 reviews). Windows has no cheap reader, so there no start is recorded, and a holder is
  judged by its pid alone.
- It is **never taken from a live holder**, however long it holds (a long gc), nor from another
  host. It is taken over when its holder is provably gone: not running, or its process id now
  names a process with another start. A ledger reset (the row gone) is like a holder that crashed.
  On Windows a lease left by a crashed process whose id was then reused waits for that process to
  end; each save meanwhile fails after its wait, and deletes ask.
- **Waiting** reads the row a few times a second, each read its own short read transaction, up to
  30 s; then the save fails like any failed snapshot (deletes ask). A ledger that cannot be used
  fails the same way, with the reason. The callers are synchronous chains of git spawns that
  already block the daemon's event loop while they run; making them async is a change to the git
  runner and the launch state machine (2026-12-08-fewer-git-per-snapshot.md, "Async git").
- Tests run two and three processes that each "die" holding the lease every fifth round, and prove
  no two are ever inside at once and no update is lost; another holds the lease in a child while
  the clock steps an hour either way; a static check keeps the clock out of judging holders.

**Why a lease and not a lock file (#369).** The first form was a lock made of folders: built under
a temporary name and renamed into place, with takeover markers, a sweep of what crashes left, a
release retried while Windows refused the rename, a grace for locks that named no holder, and a
read-back after the rename. Each review found a race in one of those, and the first Windows run
found two more: Windows' rename replaces a file at its target, where POSIX refuses. They all came
from one cause: a filesystem has no compare-and-swap, so the lock had to build one out of renames
whose rules differ by OS and filesystem. The ledger has one (a write transaction), every process
involved already holds the ledger, and the ledger already relies on SQLite's locking on every
platform Orchid supports (native Windows uses LockFileEx; on WSL2 the project stays off
/mnt/<drive>, docs/guide/sandbox.md#platforms, which the ledger needs anyway). The part that is
truly needed, judging whether a holder is alive, was kept as it was. About 370 lines of lock and
their tests went.

The prune's `gc --prune=now` runs under the lease too, so it never deletes objects a tip fetch has
written and not yet named. The other choice in #324, checking that each saved ref still exists, costs a git per
ref on every save.

**Not done here** (follow-ups):

- `carried` in src/git/daemon-git.ts: on Windows the system git config settings carried into
  Orchid's git are read once per process. To stamp the system config file (#367).
- The reuse catalog (src/reuse/guard.ts) is a file on disk rebuilt hourly, not a memory cache; it
  feeds a suggestion, not a gate.
- `snapshotWorktree` writes objects into backup.git outside the lock while the daily prune's
  `gc --prune=now` may run in another process; git's own locks do not cover that (#368).
- #324 item 4, whether a failed snapshot of another agent's place makes deletes ask, is a
  decision of its own (#366).
