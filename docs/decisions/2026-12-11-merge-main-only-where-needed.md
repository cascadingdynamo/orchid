---
description: Why a merge queues "Merge main into <stream>" only for a stream that depends on the merged one or now conflicts with it, and how a merged stream's clone is removed.
topic: sync task merge main after merge conflict dependency worktree cleanup clone
areas: src/streams/merge.ts, src/git/branches.ts, src/streams/land.ts
status: active
---
# 2026-12-11: Merge main in only where it is needed (#622)

In #605's Discord run every local merge queued "Merge main into <stream>" for each open stream
with work left (5 in about 20 minutes), each a worker session, and every merge warned
"could not remove worktree".

- **Sync tasks.** A stream's branch needs main merged in by a worker only when it depends on the
  stream that landed, or its branch now conflicts with it (`git merge-tree` through gate-read,
  the same merge local landing makes; branch tips as brought back). Otherwise nothing is queued:
  local landing already merges main and the stream's commit with git when they merge cleanly
  (`mergeTarget`), and gives a conflict back to the stream; a forge merges a clean PR. When git
  can't tell, or a stream has no branch yet, the task is queued as before. In #605's run that
  is 5 worker sessions saved: none of the 5 synced streams depended on the merged one.
  Limits: a conflict that only appears once later uncommitted work lands is found at landing,
  as before; a forge that requires branches to be up to date before merging was never served
  by these tasks for finished streams either.
- **Cleanup.** Orchid's places are clones beside the project (src/git/admin.ts), not linked
  worktrees, so `git worktree remove` always refused them. A merged stream's clone is now
  removed with its mirror when it is clean, its head is on main, and no agent that has not
  finished works in it (its own place, or its task's stream's). Otherwise it is kept and the
  report says which of these holds. A linked worktree is still removed with `git worktree remove`.
