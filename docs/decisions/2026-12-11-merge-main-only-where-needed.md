---
description: Why main goes into a stream right before it lands (checked again there) instead of into every open stream after every merge, and when a merged stream's clone is removed.
topic: sync task merge main before landing checks merged result worktree cleanup clone stash env
areas: src/streams/merge.ts, src/streams/local-land.ts, src/streams/land.ts, src/git/branches.ts
status: active
---
# 2026-12-11: Main goes in right before landing (#622)

In #605's Discord run every local merge queued "Merge main into <stream>" for each open stream
with work left (5 in about 20 minutes, each a worker session; all 5 merged cleanly, none depended
on the merged stream), and every merge warned "could not remove worktree".

- **Where syncing happens.** After a merge, only an open stream with work left that depends on the
  merged one gets a merge-main task. Every other stream gets main right before it lands
  (`mainFirst`): when the commit its checks passed on does not hold main (local main, or the
  forge's head of main for a PR), the landing waits and a task is queued for a worker to merge
  main in and run the checks again (`<stream>-sync-<12 hex of main>`: keyed to the main it lacks, so an owner's own commit to main gets one too, not only a stream's merge). So main never gets a
  merged result no check ran on: a rename on main plus a new call to the old name on the branch is
  caught by the stream's checks, where a text-only conflict check would let it through (review of
  the first version of this fix). Local landing no longer makes a merge commit itself.
- **The owner's ✅ after a sync.** It still covers the new commit when that commit is exactly the
  approved one merged with a commit on main: two parents, and the tree git's own merge of them
  makes (`onlyMainMerged`). A conflict resolved by hand or a fix after it is changed work, so the
  owner is asked again.
- **Cleanup.** Orchid's places are clones beside the project (src/git/admin.ts), not linked
  worktrees, so `git worktree remove` always refused them. A merged stream's clone is now removed,
  with its mirror, only when nothing in it would be lost: clean; no unfinished agent works there
  (its own place or its task's stream's); no stash; every ref and its head on a ref of the main
  repository, and so is every commit its reflogs name (a detached commit left behind); no ignored `.env`/`.env.*` at any depth; and its real path, links resolved, is one of
  Orchid's stream places. The clone's refs are read as files: Orchid's git there reads a mirror
  that holds only its branches. Otherwise it is kept and the report says which of these holds.
