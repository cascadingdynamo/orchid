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

1. The owner's config: `merge.base`, else `release.branch`.
2. In the daemon's process: the base it resolved at its start. Nothing resolves it again until
   Orchid restarts.
3. The kept answer, `.orchid/base-branch.json`, Orchid's own state, else the base the daemon
   passed to its sessions as `ORCHID_BASE`, so hooks never resolve their own from refs an agent
   could move. The kept file comes first because any process can set an env var for itself.
   Only the daemon at start and owner commands (init, setup) write the file, never `loadConfig`
   or a hook, and init and setup don't write it while a supervisor runs (the watch would put it
   back as a forgery); they say it takes effect when Orchid restarts. While the daemon runs,
   its authority watch keeps it as owner-trust state: changed or removed, it is put back and the
   owner is alerted once. An agent moving origin/HEAD to its stream and deleting the file moves
   nothing (#89).
4. Read from git: the forge's default branch as `refs/remotes/<release.remote>/HEAD` records it
   (read locally, no network); a new repository's branch (unborn HEAD); the only local branch;
   the branch the first commit was made on, as the reflog says ("commit (initial)").

**When git can't tell.** A clone with no origin/HEAD, expired reflogs, an orphan branch with a
first commit of its own (gh-pages) or reflogs turned off give no evidence. Then Orchid is unsure,
and that is a setup problem: it lands nothing and keeps nothing. A single-project daemon stops
before development; a multi-project daemon skips that project. The message (also printed by
init) lists the local branches, main, master, trunk and develop first when present and the
checked-out one marked, proposes none of them, and says to set `merge.base`. Guessing HEAD's
branch would land work on a feature branch.

**Upgrades don't move work.** Before this, a project with no `merge.base` or `release.branch`
landed on main. A project that already has a ledger, where main exists and git's answer is
another branch or git can't tell (unsure), keeps main and is told once how to switch (the answer is then kept, so it is said
once).

**Releases.** Unchanged for now: an unset `release.branch` stays main where main exists
(locally or as the remote's copy), and an explicit `merge.base` does not move releases. Only
where there is no main does it take the base. Whether releases should follow the base everywhere
is the owner's call.

`loadConfig` carries the landing base as `config.base`, read through `baseOf`. Helpers that
compare a branch with the base (`baseRefs`, the docs, checks, bug, identity and ratchet readers,
and the agent clone's main line in `syncMirror`) take the base as given: there is no fallback to
guess. Orchid writes no branch into orchid.config.json: an Orchid write to owner config while a
supervisor runs is what the authority watch undoes as a forgery, and two mechanisms would
disagree. (#489's first-run fix recorded `release.branch` at init when HEAD was not on main; this
replaces it.)

`orchid init` and setup say which branch work lands on and why ("Orchid will land work on
master (the branch this new repository is on)."). A config naming a branch the repository has
neither locally nor as the remote's copy is a mismatch: init reports it, and `orchid supervise`
stops before anything starts with one sentence saying which key to set to what, and to fetch the
branch if it is on the remote. In a multi-project daemon only that project is left out. At start
the daemon also says when git now names another branch than the kept one; it never follows on
its own. Orchid never renames branches or rewrites history to fit.

**Setup's `git init`.** `orchid setup` used to run `git init -b main` (2026-12-05, "Git required,
setup offers git init"). That was an implementation detail, not something the owner asked for,
and it made setup's repository differ from a plain `git init`. Setup now runs plain `git init`
and names the branch git gave, so the user's init.defaultBranch is respected.

**Guards.** test/git/base-branch.test.ts: fresh repositories on main, master and trunk, unborn
and with a commit, with and without a remote whose default differs; explicit config wins; the
mismatch message; unsure and kept-main cases; the set-head + delete sequence while a supervisor
runs; and a source guard that no `"main"`/`"master"`, `refs/heads/main` or `<remote>/main` appears in src/
outside the resolver and an allow-list of uses that are not the base branch (the main checkout's
name in worktree lists, the HTML `<main>`, a scratch measurement repository).
