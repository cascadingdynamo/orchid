---
description: Git config an agent controls never reaches git Orchid runs - overrides come last as -c, scratch worktrees live in the state folder pinned to their repository, probes of agents' commands carry only location - and agents may not name a repository that is not a .git folder (#228, #239, #240).
topic: git config agent control daemon overrides -c GIT_CONFIG scratch worktree pin insteadOf fsmonitor gpg filter git-dir bare separate-git-dir
status: active
areas: src/git, src/streams, src/release, src/authority
---
# 2026-12-08: Git config an agent controls

Three reviews (#228, #239, #240) found one class: config an agent controls reaches git that Orchid
runs, or that an agent runs through the check, and then runs a program or rewrites a remote. The
config came from `-c` options, `GIT_*` variables, a git folder the agent made, or a git folder it
pointed one of Orchid's worktrees at.

## Decided

1. **Overrides come last** (#240). Git reads `-c` after `GIT_CONFIG_*`, and the last value wins:
   `git -c core.fsmonitor=x status` ran x although the environment said `false`. Every git Orchid
   starts now gets the overrides as `-c` right before the subcommand (`hardened` in
   src/git/daemon-git.ts), after any other `-c`; the environment keeps them too, for the
   programs git starts. The list (src/git/safe.ts) is every config key that is one value and runs a
   program or turns one on: `core.hooksPath`, `core.fsmonitor`, `protocol.ext.allow`,
   `core.sshCommand`, `core.pager`, `core.editor`, `sequence.editor`, `core.askPass`,
   `core.alternateRefsCommand`, `commit/tag/push.gpgSign`, `log.showSignature`,
   `merge.verifySignatures`, `gpg.program`, `gpg.<format>.program`, `gpg.ssh.defaultKeyCommand`.
   The keys an owner sets for themselves (ssh, signing) keep the owner's global value, read once as
   data; without one, ssh is `GIT_SSH` or `ssh`, and signing is off.
2. **Keys with a name are kept out at their source.** `filter.<driver>.*`, `diff.<driver>.*`,
   `remote.<name>.uploadpack|receivepack`, `url.<base>.insteadOf`, `alias.*`,
   `credential.<url>.helper`, `include.path` and `includeIf.*` cannot be overridden by a value, and
   `diff.external` has no value meaning "none". So:
   - Git Orchid runs to read an agent's command (the landing check) takes only where it works:
     `-C`, `--git-dir`, `--work-tree`, `--bare`, and `GIT_DIR`/`GIT_WORK_TREE` as those options
     (src/git/agent-git.ts). Its `-c` values are read as data for the check, never passed on.
     `--config-env`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_GLOBAL` and the other variables that
     change which config or repository git reads make the probe answer nothing.
   - Diffs, logs, shows and blames run with `--no-ext-diff --no-textconv` (`NO_PROGRAMS`).
   - Git never reads a git folder an agent can write: the mirrors (#184), and now the scratch pins.
3. **Scratch worktrees** (#239). A revert's branch and a release tree were made in the OS temp
   folder, where an agent on native Windows (no sandbox) could find `orchid-revert-*` and point
   `wt/.git` at its own git folder. They are now made in the state folder (`scratch/`, owner-only,
   src/git/scratch.ts), and pinned right after `git worktree add`: the admin folder comes from the
   main repository's records, and every git Orchid runs in the worktree gets `GIT_DIR`,
   `GIT_COMMON_DIR` and `GIT_WORK_TREE` from the pin, whatever the `.git` file says. Git in a scratch
   folder that is not pinned does not run. The pin is what holds on Windows; the folder is defence in
   depth where a sandbox denies the state folder. The ledger copies for `issues sync --dry-run` and
   `measure` moved there too. The graded tree of `measure grade` stays in the temp folder: it runs
   the graded agent's code unsandboxed by design and no Orchid git there.
4. **Agents name no repository that is not a `.git` folder** (#228). This decides what
   [Planted repositories](2026-12-07-planted-repositories.md) left to the sandbox: `git
   --git-dir=<dir>` and `--bare` are refused unless the folder is a `.git` folder or inside one,
   which agents cannot write; `init` and `clone` with `--separate-git-dir` are refused, since they
   make a checkout whose git folder is an ordinary one. With real git, a bare repository's
   `url./.insteadOf=https://x/` sent a push into `.orchid/backup.git`, and its `core.fsmonitor` and
   `remote.o.uploadpack` ran programs. Plain advice: run git in your own checkout, or name its
   `.git` folder. `--work-tree` names no config and stays judged as a write target only.

## Not decided here

A local push into a bare repository an agent made (`git push ./plant`) still runs that
repository's receive hooks, as the agent. That is the agent's own code under its own rights;
on native Windows nothing confines it until #106.

## Cost

An owner whose repository config (not global) turns on commit signing gets unsigned commits from
Orchid's git. An agent cannot run git inside a bare mirror beside the project (`--git-dir` to it is
refused, and git does not discover it); pushing to it and fetching from it still work.
