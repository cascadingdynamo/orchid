---
description: A fresh stream worktree runs the project's worktreeSetup (npm ci from the lockfile) once, through the build queue, recorded in the ledger.
topic: worktree setup dependencies stream open
status: active
---
# 2026-12-04: Fresh stream worktrees are set up once, from the lockfile

Task BUG-1 (bug #1). A worktree made by `git worktree add` has no `node_modules`, so every new
stream's first typecheck or test failed (TS2688 on this repo) and workers installed by hand,
each a different way. Fixed for the class, where worktrees enter Orchid:

- A new config key, `worktreeSetup`, lists the install commands (default: none). `orchid init`
  and `orchid adopt` draft it from the lockfile: `package-lock.json` or `npm-shrinkwrap.json`
  gives `npm ci`, `pnpm-lock.yaml` and `yarn.lock` their frozen-lockfile installs, no lockfile
  gives none. With no lockfile there is nothing to reproduce, so Orchid does not guess an
  `npm install`. Existing projects add the key themselves; this repo's config now has `npm ci`.
- `orchid stream open --worktree` runs the commands once in that worktree, as `build` jobs
  (installs are heavy) through `orchid run`'s machine-wide queue, so they wait for a slot and
  their logs are evidence. The runs carry the stream but no task: a failed install should not
  send a task back to running or count toward its repeat-failure limit.
- The outcome is kept in the ledger as the setting `worktree.setup:<path>` (status, commands,
  run ids), plus a `worktree.setup` event. A setting rather than a new table: it is one small
  record per worktree, and a migration would cost a schema version for it. Keyed by worktree,
  not stream, so a second stream on the same worktree does not install again.
- `orchid run` in a stream worktree with no record sets it up first (covers a worktree given
  later with `stream update --worktree`). With a failed record it refuses with exit 78
  (EX_CONFIG), naming the command, its log and `orchid stream setup <name>`, the rerun. The
  setup commands themselves are let through, so the owner can run them by hand. A failed setup
  is not retried automatically; the rerun is explicit.
- A wait timeout for a slot leaves no record, so the next open or run tries again.
- The main checkout is never set up this way, and nothing is deleted.

Not done: Orchid creating the worktree itself in `stream open` (phase 13), and `orchid doctor`
suggesting `worktreeSetup` for an existing project that has a lockfile but no key (follow-up).
