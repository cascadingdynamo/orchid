---
description: What agents' shell commands can write, read and reach under the OS sandbox; restricted mode without one; destructive commands asked one by one with orchid undo; snapshots and orchid restore; and what none of it covers.
---
# The agent sandbox, destructive commands and snapshots

Agents run as your Unix user. Three layers keep them from doing damage with that:

1. **The operating system sandbox.** It decides what every agent shell command can write, read
   and reach.
2. **Orchid's own checks.** They read each command before it runs. A command that deletes or
   rewrites work becomes one question to you.
3. **Snapshots.** They let you undo what got past both.

This page says what each layer covers and what none of them cover.

## The operating system sandbox

Orchid starts every session with Claude Code's sandbox switched on. It uses bubblewrap on Linux
and Seatbelt on macOS. Subagents run in the same session, so the orchestrator and every worker
share it.

The settings are built in `src/authority/sandbox.ts`:

- **Bash commands always run sandboxed.**
  - A command that fails in the sandbox is never retried outside it.
  - `dangerouslyDisableSandbox` is ignored, and no `excludedCommands` are set.
  - A sandboxed command still goes through Orchid's checks.
  - If the sandbox cannot start, the session does not start.
- **Writes are allowed only in:**
  - `<project>-worktrees/`, where stream worktrees live;
  - `<project>-checks/`;
  - the temp folder;
  - agents' own package caches (`<project>-worktrees/.agent-cache`, set through
    `npm_config_cache`, `XDG_CACHE_HOME` and similar variables);
  - Orchid's state folder;
  - your `agentSandbox.extraWrite` paths.
- **Writes are refused for:**
  - every existing file and folder of the main checkout;
  - `.orchid/`, which holds the ledger, the lock and `backup.git`;
  - git's `config`, `hooks`, `info`, `HEAD`, `index` and `packed-refs`;
  - the base branch and its remote-tracking ref;
  - Orchid's own refs;
  - each stream worktree's pointer files (its `.git` file, and the `commondir`, `gitdir` and
    `config.worktree` of its admin folder).

  Commits, objects and new branches still work.
- **Reads are refused for:**
  - your logins: ssh, gpg, cloud CLIs, gh/glab/tea, git credentials, `.netrc`, `.npmrc`, `.pypirc`,
    keyrings, `pass`, Claude Code's credentials and Orchid's own secrets;
  - the folder your other projects sit in (when it is under your home folder);
  - your `agentSandbox.extraDenyRead` paths.
- **Network:**
  - Only the project's package registry is reachable. It is found from the lockfile, for example
    `registry.npmjs.org` for package-lock.json.
  - Set allowedDomains under `agentSandbox` to change the list.
  - Forge hosts (GitHub, GitLab) are never on it by default. Pushes and PRs go through the daemon,
    which holds your login ([Agents act through the daemon](authority.md#agents-act-through-the-daemon)).
- **The daemon socket** (`.orchid/run/agent.sock`) is reachable, so `orchid` commands work.
  - On Linux, Claude Code cannot allow one Unix socket by path, so all Unix sockets are open.
  - The dangerous ones are hidden by read denies: the session bus, the Docker and Podman sockets,
    systemd, ssh-agent and X11.

### Git under the sandbox

Inside its sandbox, Claude Code keeps git's worktrees folder (.git/worktrees) read-only, except for worktrees the session
made itself. That would stop workers committing in stream worktrees Orchid made.

So Orchid moves each stream worktree's git admin folder to `<project>-worktrees/.git-admin/<name>`
and leaves a link at the old place. `git worktree list` and `prune` still work from the main checkout.

`orchid stream open <name> --branch <b> --worktree <project>-worktrees/<name>` makes the worktree
this way. Older worktrees are moved when a session starts.

Git that Orchid itself runs in a worktree runs with hooks and fsmonitor off (`src/git/safe.ts`).
Where it needs the worktree's admin folder, it pins `GIT_DIR` and `GIT_COMMON_DIR` to the folders
it made (`worktreeGitEnv`), so a pointer an agent rewrote cannot lead it to a config the agent wrote.

### Platforms

| Platform | What happens |
| --- | --- |
| Linux with `bwrap` and `socat` | Sandboxed. |
| Linux without them | Agents do not start. Orchid sends one alert and `orchid doctor` fails with the fix: `sudo pacman -S bubblewrap socat` (Arch-based), `sudo apt install bubblewrap socat` (Ubuntu-based). On Ubuntu 24.04 and later, AppArmor may also block bubblewrap; doctor prints the fix. |
| macOS | Sandboxed (Seatbelt). |
| Windows | No sandbox (Claude Code sandboxes only under WSL2). Agents do not start unless you set `agentSandbox.required` to `false`; then they run in restricted mode. |

### Restricted mode (no operating system sandbox)

With `"agentSandbox": { "required": false }` on a machine without a sandbox, Orchid's checks are all
there is. So more of it needs you:

- **Runs without asking:**
  - commands whose every part only reads (the read-only list), git's reading subcommands, and
    `orchid` itself;
  - the exact commands you list in `agentSandbox.restricted.allow`. The text must match exactly,
    apart from spaces. There are no patterns.
- **Never runs, even if you allow it:**
  - writing outside the agent's own worktree (or the temp folder);
  - reading your logins;
  - everything [Who may do what](authority.md) refuses.
- **Everything else is one question to you.** The question shows:
  - the exact command, the folder it runs in, and the agent and stream;
  - what the command does and why it is risky;
  - Allow or Deny, with a recommendation and why.

  Allow covers that one run of that exact command, in that folder, by that agent. The next run asks
  again. While you decide, only that command waits: the agent sees "Waiting for the owner to approve:
  <command>" and gets on with other work. Deny returns a refusal the agent sees.
- **Auto-land merges nothing.** It opens PRs as usual; each one merges when you run
  `orchid stream merge`.
- **The badge.** "Unsandboxed: restricted" stays in the Discord status, in `orchid status` and in
  `orchid doctor` for as long as this lasts.

## Destructive commands

In every mode, Orchid reads each agent command for three kinds of loss before it runs
(`src/authority/destructive.ts`, used by the supervisor and the PreToolUse hook).

**Deleting files.** This covers:

- rm, rmdir, unlink, shred and truncate;
- `find -delete` and `find -exec rm`;
- `git rm` and `git clean`;
- `rsync --delete`;
- mv and cp over an existing file;
- `>` over a file.

What happens depends on the files:

| Files | What happens |
| --- | --- |
| Ignored files, and the temp folder | Free |
| Tracked files in the main checkout | The archive flow, as before |
| Uncommitted or untracked files (anything a snapshot shows changed) | Asks you |
| Anything outside the agent's worktree, the worktree itself, the project, or `.git` | Never |

**Throwing away uncommitted work.** This covers:

- `git reset --hard`, `--merge` and `--keep`;
- `git checkout -- <path>` and `git restore`;
- `git switch -f`;
- `git stash drop` and `git stash clear`;
- `git worktree remove --force`.

These are free when nothing would be lost, and ask otherwise.

**Rewriting history.** This covers:

- `commit --amend` and rebase;
- a reset that moves the branch back;
- filter-branch and filter-repo;
- `branch -D`, `branch -f` and `branch -m`;
- `tag -d` and `tag -f`;
- reflog expire and delete;
- `gc --prune` and prune;
- update-ref, replace and `notes remove`;
- force and delete pushes.

These ask you. `rebase --abort` and `cherry-pick --abort` are free.

Each question shows the exact command, the folder, the agent and stream, what would be lost
(files, commits) and the latest snapshot. The recommendation is Deny, unless the loss is only the
agent's own unpushed work.

Before an approved command runs, Orchid saves an undo point: a fresh snapshot plus every branch and
tag tip. `orchid undo <question number>` puts the files and the moved refs back. Only you can run it.

The daemon never force-pushes, apart from tidying branches that already landed.

## Snapshots

The guarantee layer is snapshots (`src/backup/`). Orchid snapshots an agent's worktree:

- before every agent command;
- every `backups.intervalMinutes` (5) for each active worktree.

A snapshot includes uncommitted and untracked files that are not ignored. It also records every
branch and tag tip.

They are kept in `<project>/.orchid/backup.git`:

- refs `refs/snapshots/<worktree>/<time>` and `refs/tips/<time>/...`;
- objects copied in, not borrowed, so a gc in the project cannot remove them;
- unchanged snapshots are skipped;
- files over `backups.maxFileMb` (20) are skipped and noted;
- kept `backups.retentionDays` (14) days.

Agents cannot write there: it is inside `.orchid/`.

`orchid restore --worktree <name> --at <time> [--ref <branch>]` puts a worktree's files back as
they were at a time. `<time>` is an ISO time or an age such as `30m`. With `--ref`, it also moves a
branch back to a saved tip.

Snapshots are what save you from a command Orchid did not see as destructive. For example,
`node -e` deleting a file asks no question, but the file is in the snapshot taken just before.

**What can come back:**

- files that were not ignored at the last snapshot before the loss;
- commits that were a branch or tag tip when tips were last saved, even after
  `reflog expire` and `gc`.

**What cannot come back:**

- changes made between the snapshot before a command and the damage that same command does, by a
  command that also writes the work first. One command both writing and destroying new work is
  inside the window.
- ignored files and files over the size limit;
- anything older than the retention;
- anything outside the project's worktrees.

## What none of this covers

- **File tools.** Claude Code's Read, Write and Edit tools do not go through the bash sandbox.
  - Orchid's permission checks refuse Read, Glob and Grep on your logins.
  - They refuse writes outside the agent's place and to protected files
    ([Who may do what](authority.md)).
  - A Write that empties a non-empty file asks you.
- **Hooks and MCP servers.** Claude Code runs them outside the sandbox.
- **One sandbox for all.** The orchestrator and every worker share one session, so they share one
  sandbox. A worker can write another stream's worktree. Orchid's checks refuse that by path, but
  the operating system does not.
- **The same user.** The sandbox limits what agents' commands can touch. They still run as your
  user.
- **The orchestrator's own folder.** Claude Code keeps a session's working folder writable. So the
  orchestrator does not work in the main checkout. It works in `<project>-worktrees/.orchestrator`,
  a detached worktree of the base branch that Orchid brings up to date after each landing. The
  main checkout gets no write allowance at all, apart from git's object and ref store under
  `.git`. If a new entry ever does appear at the top of the main checkout, Orchid denies it from
  the next command on and sends one alert.
- **Domain fronting.** The network filter decides by the host name a program asks for. It does not
  look inside TLS. A program could ask for an allowed name and reach another site behind the same
  CDN. Keep `allowedDomains` short.
- **Docker and ssh stream sandboxes** (`sandbox`, `sandboxes` in the config;
  [operations](operations.md)). A stream that runs in Docker reaches the Docker socket, and the
  Docker socket is host access. An ssh stream holds a login. Both step outside this sandbox. Use
  them only for projects you trust, and turn them on yourself.
