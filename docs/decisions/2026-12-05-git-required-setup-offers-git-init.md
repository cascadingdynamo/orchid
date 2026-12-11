---
description: Git required, setup offers git init. Marc: encourage git at a minimum; GitHub optional.
topic: git required setup offers git
status: active
---
# 2026-12-05: Git required, setup offers git init

Marc: encourage git at a minimum; GitHub optional. Orchid needs git for branches, worktrees
and evidence, so `orchid setup` offers `git init` and a first commit in a folder that
is not a repository (`--yes` accepts). It never writes git identity (that would touch global
git config): without user.name and user.email, it stops after `git init` and prints the
commands. `orchid doctor` links the git installer per platform. Without GitHub, the issue sync
and PR links are off.

Amended 2026-12-10 (#497): setup ran `git init -b main` until then; it now runs plain `git init`, so
git's own default branch (init.defaultBranch) is kept, and Orchid lands work on whichever branch
that is ("The base branch is resolved, not assumed").
