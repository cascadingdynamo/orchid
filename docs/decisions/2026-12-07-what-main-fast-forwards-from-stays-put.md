---
description: Agents may not change what main fast-forwards from (its upstream config, the remotes' settings, main's tracking ref or a name that shadows it), in any checkout; both shell checks ask one rule, and the orchestrator's pull in the main checkout names the base.
topic: main fast-forward upstream tracking ref
status: active
areas: src/authority, src/streams
---
# 2026-12-07: What main fast-forwards from stays put

Issue #89, found in the independent review of #88. The orchestrator may fast-forward the main
checkout to landed work, and each command of two chains passed the checks on its own:
`git branch -u origin/<stream>` (or `git config branch.main.merge refs/heads/<stream>`) then
`git pull --ff-only`, and `git fetch origin <stream>:refs/remotes/origin/main` then
`git merge --ff-only origin/main`. Either fast-forwarded main onto a stream's unmerged commit
(tests reproduce both in a real repository). The allowance trusted that `origin/main` and main's
upstream point where they did when it was written; nothing kept them there. The OS sandbox lowers
the risk, but the command check has to be right on its own.

## Decision

One rule, `baseSourceProblem` in src/authority/base-source.ts, asked by both shell checks: the
authority check every agent's command passes (src/authority/bash.ts) and the main-landing hook
(src/streams/landing.ts). It refuses, for every agent and in any checkout (refs and config are
shared by all worktrees), what moves main or changes what its fast-forward reads:

- **Main's upstream**: `branch -u`/`--set-upstream-to`/`--unset-upstream` on main (named, or
  checked out where it runs), `push -u` of main to anything but the remote's main, and config
  writes to `branch.<base>.*`.
- **The remotes**: config writes to `remote.*` and `url.*` (a second remote's fetch mapping can
  write into refs/remotes/origin/; insteadOf can swap origin's URL), `git remote set-url`,
  `set-branches`, `rename` and `remove` of the remote, `add` of it or `add --mirror`, and `-c`,
  `--config-env` or `GIT_CONFIG*` setting any of those for one call.
- **The refs**: main, `refs/remotes/<remote>/<base>`, and the names that shadow their short forms
  (`main` resolves through refs/main and refs/tags/main before refs/heads/main; `origin/main`
  through refs/origin/main, refs/tags/origin/main and refs/heads/origin/main first). Writing any
  of them with fetch or pull refspecs, `--refmap`, push (to `.` or anywhere: a tag `main` on the
  remote makes `git pull origin main` fetch the tag), `update-ref`, `symbolic-ref`, `branch`,
  `tag`, `checkout -b`, `switch -c` or `worktree add -b` is refused; only main fetched from the
  remote may go to main or its tracking ref (`git fetch origin main:refs/remotes/origin/main`,
  the standard `refs/heads/*:refs/remotes/origin/*`). `git replace`, `fast-import`, `replay` and
  `update-ref --stdin` are refused: they write what Orchid cannot read first, or make one commit
  stand in for another.
- **A second checkout of main** (`--ignore-other-worktrees`, `worktree add -f`,
  `symbolic-ref HEAD refs/heads/main`), where the rest would no longer see main as checked out.
- A value only known when it runs in any of those places is refused.

At the fast-forward itself, defence in depth: the orchestrator's pull in the main checkout must
name the base (`git pull --ff-only origin <base>`); a bare `git pull --ff-only` is refused there,
as the issue asked. `git merge --ff-only origin/<base>` is refused when a branch or tag of that
name stands in front of the tracking ref (`refs/remotes/origin/<base>` in full is accepted). The
landing hook lets a bare pull or a merge of `@{u}` through only while main's upstream is the
remote's main, read from the config at check time.

Normal stream work is unchanged: fetching (`git fetch origin`, `git fetch origin main`), merging
or rebasing origin/main into a stream branch, a stream branch's own upstream (`git branch -u`,
`git push -u origin HEAD` in its worktree), tags, and pushing the stream.

## Considered

- **Only refusing the follow-up commands** (allow only `merge --ff-only origin/main` with the
  ref checked against the remote): `origin/main` itself is what the fetch moved, and checking the
  remote would need the network in the check. Keeping its sources put is local and readable.
- **Refusing these only in the main checkout**: refs and config are shared, so a worker's fetch
  into refs/remotes/origin/main moves what the orchestrator then merges.

Limits, as in [One authority check](2026-12-05-one-authority-check.md): a program an agent may
run (node, python) can still write .git directly; the shell check refuses writes to `.git` it can
read, and the OS sandbox and branch protection on the forge are the harder boundaries.
