---
description: Read before changing how Orchid picks the branch work lands on and releases are cut from (src/git/base-branch.ts, baseOf, loadConfig's release.branch, init's merge.base, setup's git init). One resolver, never a "main" literal; Orchid never renames a branch.
topic: base branch default branch main master trunk merge.base resolved at run time release.branch origin HEAD git init defaultBranch
areas: src/git/base-branch.ts, src/streams/landed.ts, src/config.ts, src/init.ts, src/cli/setup.ts, src/daemon.ts, src/git/refs.ts
status: active
---
# 2026-12-10: The base branch is resolved, not assumed

Issue #497 (part of #495). The owner's fresh `git init` made `master`, and Orchid expected `main`:
nothing could start until they added `"merge": {"base": "master"}` by hand. The name was assumed
as a literal in a dozen places (baseOf, release.branch's default, the shell rules, the authority
watch, the bug and identity gates, `baseRefs()` trying main then master).

**Decision.** One resolver, `resolveBaseBranch` in src/git/base-branch.ts, in this order:

1. The owner's config: `merge.base`, else `release.branch`. These already named one branch for
   landing and releases; an unset `release.branch` now follows `merge.base` instead of `main`.
2. The forge's default branch where a remote exists, as `refs/remotes/<release.remote>/HEAD`
   records it (`git clone` and `git remote set-head` write it). Read locally: no new network call.
3. The repository's own branch: the one its first commit was made on, while git's reflog still
   says so ("commit (initial)"), else the one HEAD is on, an unborn HEAD's included. That is the
   name git chose (init.defaultBranch, else git's default), and a main checkout switched to a
   feature branch still lands on the branch it started on.

`loadConfig` resolves and writes the answer into the loaded `release.branch` when the owner
named neither; every caller reads `baseOf(config)`. Helpers that compare a branch with the base
(`baseRefs`, the docs, checks, bug, identity and ratchet readers) take the base as a required
argument: there is no fallback to guess.

**Kept in Orchid's state, not the owner's config.** The first answer from steps 2 and 3 is kept in
`.orchid/base-branch.json` (written where `.orchid/` exists, which agents can't write), and every
later process reads it: the daemon, its hooks and the CLI land on one branch, and an origin/HEAD
that moves later, or that an agent points at its stream (#89), does not move it. Orchid writes no
branch into orchid.config.json: writing owner config from Orchid while a supervisor runs is what
the authority watch undoes as a forgery, and two mechanisms would disagree. (#489's first-run fix
recorded `release.branch` at init when HEAD was not on main; this replaces it.) At start the
daemon says which branch it lands on and, when git now names another (the remote's default
changed), says so and which key to set to follow it; it never follows on its own.

`orchid init` and setup say "Orchid will land work on master (this repository's own
branch)." A config naming a branch the repository has
neither locally nor as the remote's copy is a mismatch: init reports it, and `orchid supervise`
stops before anything starts with one sentence saying which key to set to what. Orchid never
renames branches or rewrites history to fit.

**Setup's `git init`.** `orchid setup` used to run `git init -b main` (2026-12-05, "Git required,
setup offers git init"). That was an implementation detail, not something the owner asked for,
and it made setup's repository differ from a plain `git init`. Setup now runs plain `git init`
and names the branch git gave, so the user's init.defaultBranch is respected.

**Guards.** test/git/base-branch.test.ts: fresh repositories on main, master and trunk, unborn
and with a commit, with and without a remote whose default differs; explicit config wins; the
mismatch message; and a source guard that no `"main"` or `"master"` literal appears in src/
outside the resolver and an allow-list of uses that are not the base branch (the main checkout's
name in worktree lists, the HTML `<main>`, a scratch measurement repository).
