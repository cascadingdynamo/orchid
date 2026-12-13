---
description: Snapshots and tip saves start fewer git processes (#284, #193); an unchanged place costs one git once settled; two in-memory caches go through one stamp-validated helper (stamped before and after, real git folders, not within two seconds of a write; #317); they feed backup.git and the tips undo points record, never the head the destructive-command checks judge against; pruning drops the snapshot indexes and the saved-tip records it removed.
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
| A judged command, three unchanged places | 28 git | 9 git (two per place, plus three); 6 once the indexes settle |
| A judged command in restricted mode (main checkout) | 11 | 5 |
| A relaunch (the orchestrator's place made again) | 20 | 12 |
| The first command after a relaunch | 38 | 21 |

**What changed, by class.**

- Per place, an unchanged snapshot is one `ls-files`. `add -A` runs only when it lists something
  untracked or modified (ls-files checks racily clean entries by content): an `add` with nothing to
  do still rewrites the index whenever an entry is racily clean (a file's mtime in the index's own
  second; git compares whole seconds unless built with USE_NSEC), dropping its cached trees, so the
  tree cache below never held. That was the ubuntu git 2.56.1 CI failure on #312. The head is read only when a commit
  is stored (as its parent). The last snapshot's tree comes with its listing (`%(tree)`), so no
  `rev-parse` of it. A new snapshot ref is created with `update-ref <ref> <commit> ""` (only where
  none is), so no existence check first. What a snapshot holds against its parent is one
  `diff-tree --root`.
- Per judged command, one `for-each-ref refs/snapshots/` serves every place (`latestSnapshots`).
- Two caches, in memory only, both `StampCache`s (src/backup/stamp-cache.ts, now src/fs/stamp-cache.ts, the foundation for the
  bug class "caches that can return stale answers", #317). The helper stamps the files git writes
  for an answer (size, mtime, inode) before and after computing it, and keeps the answer only when
  the two match, keyed on the stamp before: a write by anyone during the computation is never tied
  to the old answer. It stamps real paths, and keeps nothing when it cannot resolve them. It does not
  trust a stamp whose newest mtime is within two seconds of now (FAT and exFAT keep two-second
  times, SMB may keep one). What removes the thing an answer describes forgets it. A guard test
  fails on any other module-level cache in src/backup.
  - a repository's `for-each-ref` answer (the main repository's branches and tags, each mirror's
    branches), against HEAD in its git folder and packed-refs, reftable and the loose refs asked
    about in its common folder. Both are resolved from a `.git` file (`gitdir:`) and `commondir`, so
    a separate git dir, a submodule or a linked worktree as the root is stamped where its refs are.
    Git writes a ref by renaming a lock file over it, so a ref write changes the stamp.
  - the tree `write-tree` gave for a snapshot index, against the index file's content: its size and
    the checksum git writes at its end (amended 2026-12-13, #667: it was keyed on size, mtime, inode
    and the checksum, but Apple Git 2.54's write-tree renames a byte-identical copy over the index on
    every run, so the key moved each time and the index never settled on a Mac). A content hash has
    no timestamp tick, so the two-second rule does not apply to it. Orchid's git on snapshot indexes
    pins `index.skipHash=false` (the owner's `feature.manyFiles` would leave no checksum, and nothing
    would be cached) and `core.splitIndex=false` (a split index keeps half of itself in a second file
    the scratch copy does not take). The same Apple git trusts a cached tree whose object is gone, so
    the root tree write-tree names is checked to be in backup.git (a stat while loose, a `cat-file`
    once packed), and the trees are built again from the entries (`--ignore-cache-tree`) when it is not.

**What is never cached.** The head the destructive-command checks judge against
(`worktreeHead` in `before()`) is read fresh for every command, and the checks' own lazy git
(`gitWorkState`) is untouched. The caches feed what backup.git keeps and the branch tips an undo point
records (`currentTips` in src/authority/undo.ts, which `orchid undo` compares against to put moved
branches back). A stale answer there would need a ref write that changes no size, mtime or
inode and lands more than two seconds after the last one, or an index whose bytes change while its
size and git's checksum stay the same. Protected paths,
branch checks and the planted-repository rule run no code changed here.

**A bug found on the way.** `pruneBackups` lets git delete what no ref names, but the persistent
snapshot indexes still list blobs of files unchanged since; `add` skips those by their stat data, so
`write-tree` failed for that worktree after a prune (the snapshot failed, and every delete then
asked). Pruning now removes the indexes; each worktree's next `add` hashes its files once.

**A second one, the same class.** `orchid-tips.json` records which tip of each ref backup.git holds.
Pruning deleted old saved tips but kept the record, so a tip that had not moved was never saved
again, and a branch deleted after its save was pruned could not be restored. Each record now names
the ref its tip is saved as, and pruning drops the records whose ref it deleted.

**Two Orchid processes at once.** There is no lock for backup writes. Git's own `index.lock` and
ref locks keep two processes (the daemon and `orchid undo`) from writing the same index or ref at
once (the loser's snapshot fails, and a failed snapshot makes deletes ask), and the before-and-after
stamp keeps either from caching an answer the other changed under it.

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
