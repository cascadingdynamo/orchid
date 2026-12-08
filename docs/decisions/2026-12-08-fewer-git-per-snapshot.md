---
description: Snapshots and tip saves start fewer git processes (#284, #193); a judged command costs two git per unchanged place plus three; two in-memory caches, checked against the files git writes, spare git whose answer cannot have changed; the head the destructive-command checks judge against is never cached; pruning drops the snapshot indexes.
topic: performance git processes snapshots backup cache launch judged command
status: active
areas: src/backup, src/supervisor
---
# 2026-12-08: Fewer git processes per snapshot

**Measured cost.** Every git Orchid runs is a synchronous spawn: the daemon's event loop (the
Discord bot, the dashboard, timers) waits for each one, and on Windows each one is slow to start.
Before every agent command that can change files, Orchid snapshots every agent place and saves
every branch tip. Counted with git's own trace (test/supervisor/git-cost.test.ts):

| What | Before | After |
| --- | --- | --- |
| A judged command, three unchanged places | 28 git | 9 git (two per place, plus three) |
| A judged command in restricted mode (main checkout) | 11 | 5 |
| A relaunch (the orchestrator's place made again) | 20 | 12 |
| The first command after a relaunch | 38 | 21 |

**What changed, by class.**

- Per place, an unchanged snapshot is `ls-files` and `add -A`. The head is read only when a commit
  is stored (as its parent). The last snapshot's tree comes with its listing (`%(tree)`), so no
  `rev-parse` of it. A new snapshot ref is created with `update-ref <ref> <commit> ""` (only where
  none is), so no existence check first. What a snapshot holds against its parent is one
  `diff-tree --root`.
- Per judged command, one `for-each-ref refs/snapshots/` serves every place (`latestSnapshots`).
- Two caches, in memory only, keyed on the files git itself writes:
  - a repository's `for-each-ref` answer for saveTips (the main repository's branches and tags, each
    mirror's branches), kept with a stamp (size, mtime, inode) of its ref files: HEAD, packed-refs,
    the loose refs asked about and reftable. Git writes a ref by renaming a lock file over it, so a
    ref write changes the stamp and git is asked again. The stamp is taken before git runs, so a
    write during the run is seen on the next call.
  - the tree `write-tree` gave for a snapshot index, kept with the index file's stamp (size, mtime,
    inode and the checksum git writes at its end; with `index.skipHash` there is no checksum and
    nothing is cached). `add -A` runs every time and rewrites the index whenever the worktree
    differs from it.

**What is never cached.** The head the destructive-command checks judge against
(`worktreeHead` in `before()`) is read fresh for every command, and the checks' own lazy git
(`gitWorkState`) is untouched. The caches feed only what backup.git keeps, and a stale answer
there would need a ref or index write that changes no size, mtime or inode. Protected paths,
branch checks and the planted-repository rule run no code changed here.

**A bug found on the way.** `pruneBackups` lets git delete what no ref names, but the persistent
snapshot indexes still list blobs of files unchanged since; `add` skips those by their stat data, so
`write-tree` failed for that worktree after a prune (the snapshot failed, and every delete then
asked). Pruning now removes the indexes; each worktree's next `add` hashes its files once.

**Not done here.**

- Launch still makes the orchestrator's place afresh every time. Skipping that when the place is
  clean would trust the clone's own git folder, which agents write, and that is what remaking it
  defends against.
- makePlace removes the place's mirror, so the first command after a launch builds it again
  (about ten git). Keeping the mirror and dropping only its sync stamp would spare most of that;
  it belongs in src/git/daemon-git.ts, which #283 is rewriting.
- Async git: the snapshot pass and the launch are synchronous chains through the git runner; moving
  them to async spawns is a change to the runner and to launch's state machine, and wants its own
  note.
