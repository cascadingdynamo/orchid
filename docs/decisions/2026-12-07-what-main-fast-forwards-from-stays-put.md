---
description: Main and what it fast-forwards from are guaranteed by a result check after every agent Bash command and before every land (main, origin/main, origin/HEAD and the upstream config are put back when they moved); the command parser that refuses the known ways is only an early warning, not extended per bypass.
topic: main fast-forward upstream tracking ref
status: active
areas: src/authority, src/streams, src/hooks, src/backup
---
# 2026-12-07: What main fast-forwards from stays put

Issue #89, found in the independent review of #88. The orchestrator may fast-forward the main
checkout to landed work, and each command of two chains passed the checks on its own:
`git branch -u origin/<stream>` (or `git config branch.main.merge refs/heads/<stream>`) then
`git pull --ff-only`, and `git fetch origin <stream>:refs/remotes/origin/main` then
`git merge --ff-only origin/main`. Either fast-forwarded main onto a stream's unmerged commit.

A first fix read the commands better (src/authority/base-source.ts). An adversarial review of it
reproduced more ways past both checks: a symbolic ref aliasing origin/main and written through
(`update-ref`, `fetch`, `branch -f`, or origin/HEAD after `remote set-head`), `git update-ref HEAD
<sha>` in the main checkout, abbreviated long options (`--refm=`, `--set-upstream-t=`), main
renamed away and made again by `git worktree add .../main`, and `git fetch --set-upstream`. Each
could be patched, and the next one found. This is the loop that #103 rule 3 (boundaries over
parsing) rules out.

## Decision (owner, 2026-12-07): check the result, not the command

**The guarantee** is one result check, `checkBase` in src/authority/base-invariant.ts, on the
project's repository:

- refs/heads/<base> exists, is not a symbolic ref, and moved during the command, if at all, only
  to an ancestor-or-equal of the remote's real base;
- refs/remotes/<remote>/<base> is a plain ref at the remote's real base, and
  refs/remotes/<remote>/HEAD, if there, is a symbolic ref to it;
- `branch.<base>.remote`, `branch.<base>.merge`, `remote.<remote>.url` and `remote.<remote>.fetch`
  equal their recorded values.

The remote's real base is recorded by Orchid's own fetch (`fetchBase`: an explicit refspec into the
tracking ref, used when Orchid lands a PR and syncs main), or asked of the remote with ls-remote
when nothing is recorded yet or the tracking ref differs (an agent's plain fetch of newly landed
work is confirmed that way and recorded). It is never read from refs/remotes/<remote>/<base>. The
config is recorded at the first check. The record sits beside the saved tips in
.orchid/backup.git, which the sandbox keeps read-only for agents.

**When it fails**, what moved is put back: main to its tip saved before the command (the snapshot
taken before every agent command, src/backup, reused rather than a second store), the tracking ref
and origin/HEAD and the config to the recorded values. In a main checkout with main out, its files
follow only when they are the moved commit's, and local changes are never touched. The agent gets
one message naming what moved, and the ledger an `authority.base_restored` event. Nothing is
deleted: a symbolic ref that writes through to main or its tracking ref is reported and left, and
every write through it is put back.

**Where it runs**: after every agent Bash command, in the PostToolUse hook (outside the sandbox;
its matcher is now `Read|Bash`), in every mode: it is a few git reads, so one code path is simpler
than one per mode. And before Orchid lands a PR or syncs main (`mergeStreamPr`, `syncBase`).

**The command parser stays as an early warning**: it still refuses the known ways up front (so an
agent learns before it acts), in both shell checks, but it is not extended per bypass. In
restricted mode agents work in git worktrees of the project repository, which share its refs and
config, so it applies in any checkout there; in sandboxed mode agents work in their own clones.
The orchestrator's pull in the main checkout names the base (`git pull --ff-only origin <base>`);
a bare `git pull --ff-only` follows main's upstream config and is refused there.

## Considered

- **Patching the parser for each bypass**: what #103 rule 3 rules out. Git has too many ways to
  write a ref (symbolic refs, abbreviations, side effects of other commands).
- **Trusting origin/<base> as the reference**: it is the very ref the second route moved.
- **Asking the remote on every check**: one ls-remote per agent command costs the network; it is
  asked only when the record is missing or the tracking ref moved.

## Limits

- Between a command and its check main could be moved, and without the hook installed nothing
  checks after the command; the next check (or the land step) puts it back, unless a timed
  snapshot saved the moved tip as the pre-command value first. Branch protection on the forge stays
  the hard boundary for what reaches origin.
- The config recorded at the first check is trusted. An owner who changes the remote's URL or
  main's upstream on purpose must also update .orchid/backup.git/orchid-base.json (or remove it to
  record afresh).
- Agents' own clones (sandboxed mode, `.orchestrator`) have their own main; changing it there is
  cosmetic and not checked. Which branch the main checkout has out is not part of the invariant.
