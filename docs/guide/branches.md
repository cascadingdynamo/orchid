# Branch upkeep

<!-- orchid:description How merged branches and their worktrees are deleted, idle unmerged ones archived, and either restored; orchid branch tidy and restore. -->

With `branches.cleanup` on (the default), branches don't pile up, and nothing is beyond
undoing ([the decision](../decisions/2026-12-05-merged-branches-are-cleaned-up-unmerged-ones-archived.md)):

- **After a stream merges** (Orchid's merge, `orchid stream merge`, or recording one you made
  on the forge with `orchid stream update <s> --status merged`), its worktree is removed if it
  is clean, then its branch is deleted here and on the remote. Each is deleted only if its tip
  is on main. A worktree with uncommitted changes is left, with its branch, and the report says
  so. Orchid's own places are clones, not linked worktrees, and one is removed only when nothing
  in it would be lost: no session that has not finished works there, it has no stash, every
  branch, tag and its head are on main or another branch of the project, and it has no ignored
  `.env` or `.env.*` file at any depth (ignored build output such as `node_modules` may go). It
  must really be one of Orchid's stream places, links resolved. Otherwise it is left and the
  report says which of these holds.
- **Once a day**, and with `orchid branch tidy`, Orchid's own branches (those of its streams)
  are tidied; any other branch (gh-pages, release branches, someone's PR) is never touched. A
  merged stream's branch already on main is deleted the same way. A branch with work that is
  not on main is never deleted: after `archiveAfterDays` (14) with no commits it is kept as
  `refs/archive/<name>`, here and on the remote, and only then is its name removed. A branch
  with no commits of its own is left as it is. Live streams' branches, branches with an open
  PR, the main branch and any branch checked out in a worktree are left alone.
  `orchid branch tidy --dry-run` shows what it would do.
- **Not now.** Pressing Not now on a stream archives its branch as `refs/archive/<name>` at
  once, here and on the remote, and keeps the branch ([what the work serves](direction.md)).
- **A spike's branch** is archived as `refs/archive/<name>` here only, never pushed: when every
  task of its stream is done or dropped (the branch is kept), and again when tidying archives it
  after `archiveAfterDays` ([spikes](building-well.md#spikes)).
- **Undo.** Before a name is removed, its tip commit goes in the ledger and in the report.
  `orchid branch restore <name>` recreates the branch at that commit (or from
  `refs/archive/<name>`, fetched from the remote if need be) and pushes it. A spike's branch is
  restored here only, not pushed.

`"branches": {"cleanup": false}` turns the automatic part off; `orchid branch tidy` still works
by hand.
