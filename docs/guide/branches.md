# Branch upkeep

<!-- orchid:description How merged branches and their worktrees are deleted, idle unmerged ones archived, and either restored; orchid branch tidy and restore. -->

With `branches.cleanup` on (the default), branches don't pile up, and nothing is beyond
undoing ([the decision](../decisions/2026-12-05-merged-branches-are-cleaned-up-unmerged-ones-archived.md)):

- **After a stream merges** (Orchid's merge, `orchid stream merge`, or recording one you made
  on the forge with `orchid stream update <s> --status merged`), its worktree is removed if it
  is clean, then its branch is deleted here and on the remote. Each is deleted only if its tip
  is on main. A worktree with uncommitted changes is left, with its branch, and the report says
  so.
- **Once a day**, and with `orchid branch tidy`, other branches already on main are deleted
  the same way. A branch with work that is not on main is never deleted: after
  `archiveAfterDays` (14) with no commits it is kept as `refs/archive/<name>`, here and on the
  remote, and only then is its name removed. Live streams' branches, the main branch and any
  branch checked out in a worktree are left alone. `orchid branch tidy --dry-run` shows what it
  would do.
- **Undo.** Before a name is removed, its tip commit goes in the ledger and in the report.
  `orchid branch restore <name>` recreates the branch at that commit (or from
  `refs/archive/<name>`, fetched from the remote if need be) and pushes it.

`"branches": {"cleanup": false}` turns the automatic part off; `orchid branch tidy` still works
by hand.
