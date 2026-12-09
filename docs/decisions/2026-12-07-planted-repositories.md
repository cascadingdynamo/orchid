---
description: Agents' git runs with safe.bareRepository=explicit and may not change safe.*, so a folder of plain files an agent wrote is not opened as a repository whose config runs programs; a bare repository named explicitly (--git-dir, a local push target) is left to the sandbox (#164).
topic: planted repository bare safe.bareRepository agent git config
status: active
areas: src/git, src/authority, src/supervisor
---
# 2026-12-07: Planted repositories

The adversarial review of #131 found that an agent can write a repository as plain files (`HEAD`,
`config`, `objects/`) under a new folder and then run git in it; that config can name a program
git runs (`core.fsmonitor` with `core.worktree` set, hooks on a push into it). Where there is no
OS sandbox (native Windows until #106) that program runs outside every list Orchid judges (#164).

A non-bare planted repository needs a `.git` folder, which no agent may write (the protected
paths, case-folded on macOS and Windows since #164). So the hole is a bare one, found by git's
discovery when it runs inside the folder (`git -C plant ...`, `cd plant && git ...`).

## Decided

- Every agent session's git runs with `safe.bareRepository=explicit` (`agentGitEnv` in
  src/git/safe.ts, set by the supervisor through `GIT_CONFIG_COUNT`, which counts as git's
  command line and beats every config file). Git then does not discover a bare repository; it
  opens one only when named.
- The shell check refuses `-c safe.*`, `git config safe.*` and `clone -c safe.*`, so an agent
  cannot turn it back on. `GIT_*` variables were already refused.
- The daemon's own git is unchanged: it opens its bare repositories (`.orchid/backup.git`, the
  mirrors) and agents cannot reach them through the check.

Cost: a project's tests that run git inside a bare repository by its folder (`cwd` or `-C` a
bare remote, as Orchid's own fixtures do) fail when an agent runs them, with git's "cannot use
bare repository" message. Orchid's test setup takes the setting off for its own suite
(`withoutAgentGitEnv`); another project fixes its fixtures by naming the repository (`--git-dir`,
`GIT_DIR`). Pushing to and cloning from a local bare remote still work.

## Not decided here

Update 2026-12-08: decided in [Git config an agent controls](2026-12-08-git-config-agents-control.md)
(#228): agents may not name a repository that is not a `.git` folder, by `--git-dir` or `--bare`,
nor make one with `--separate-git-dir`. A local push into a planted repository is still left to the
sandbox.

A bare repository named explicitly still opens: `git --git-dir=plant ...`, and a local push or
fetch into `plant` (git runs receive-pack there, with its hooks). Refusing those would mean
refusing `--git-dir` and local remotes for any folder that is not a `.git`, which also blocks an
owner's bare mirror next to the project. Recognising "a folder an agent created" would need a
record of what agents made, which Orchid does not keep. Both are left to the sandbox (#80, #106
for native Windows), which confines what such a program can touch; revisit if #106 slips or a
reproduction shows a cost.

Checked: git 2.55 documents `safe.bareRepository` (values `all`, `explicit`) as read only from
protected configuration (system, global, command line), so a planted repository's own config
cannot turn it back on.
