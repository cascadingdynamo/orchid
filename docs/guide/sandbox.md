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
and Seatbelt on macOS. Under `orchid supervise`, each worker runs in a session of its own
(`orchid agent start`), with its own sandbox and its own socket to the daemon:

- A worker writes only its own place (its stream's clone, or the checking place Orchid made for
  it) and its own cache folder, which is also its temp folder. Other workers' clones, the
  orchestrator's place, the main checkout and `.orchid` are read-only to it.
- It cannot read other workers' caches and temp folders, or the run folder apart from its own
  socket, so it reaches neither the shared socket nor another worker's.
- Every `orchid` call on its socket acts as that worker, whatever the call says it is.
- The orchestrator starts only Explore and Plan subagents, for reading and planning; a worker's
  session starts none.

Without `orchid supervise`, Orchid's workers are subagents of your session and share its sandbox.

The settings are built in `src/authority/sandbox.ts`:

- **Bash commands always run sandboxed.**
  - A command that fails in the sandbox is never retried outside it.
  - `dangerouslyDisableSandbox` is ignored, and no `excludedCommands` are set.
  - A sandboxed command still goes through Orchid's checks.
  - If the sandbox cannot start, the session does not start.
- **Writes are allowed only in:**
  - each place Orchid made in `<project>-worktrees/` (a stream's own clone, and the orchestrator's
    own place, `.orchestrator`) and in `<project>-checks/` (checking agents' clones). The two
    folders themselves are read-only: only Orchid creates places, so an agent cannot add a folder,
    a link or a `.git` at their top. The list is made again before every command, so a place made
    mid-session is writable from its first command;
  - the temp folder;
  - agents' own package caches (`<project>-worktrees/.agent-cache`, set through
    `npm_config_cache`, `XDG_CACHE_HOME` and similar variables);
  - your `agentSandbox.extraWrite` paths.
- **Writes are refused for:**
  - the whole main checkout, its `.git` and `.orchid/` (the ledger, the lock, `backup.git`)
    included;
  - the Claude Code files of the orchestrator's place (.claude/, .mcp.json, CLAUDE.md,
    CLAUDE.local.md), which its session reads. Orchid creates any that are missing, so none can be
    added either;
  - in a worker's place, the two files Orchid copies there from the main checkout:
    `.claude/settings.local.json` and `CLAUDE.local.md` (#265). Without a file of yours, Orchid
    writes an empty one. The project's tracked Claude Code files are the worker's to change;
  - the app-menu folder (`~/.local/share/applications`, `$XDG_DATA_HOME/applications`), where the
    dashboard's entry lives, even when `agentSandbox.extraWrite` names it;
  - Orchid's own folder (`~/.config/orchid`, `$XDG_CONFIG_HOME/orchid`, `%APPDATA%\orchid`, and
    the folder the running Orchid recorded) and the secrets file, even when
    `agentSandbox.extraWrite` names a folder above them (`~/.config`). An agent that wrote there
    could point your `orchid dashboard` commands at a folder it reads;
  - Orchid's machine state (below). It holds the empty folder git takes hooks from on Windows and
    that Orchid runs its own checks in (doctor, the release-tag lookup), so nothing an agent
    leaves there runs as you. Orchid checks that folder before each use and empties it if needed.
- **Reads are refused for:**
  - your logins: ssh, gpg, cloud CLIs, gh/glab/tea, git credentials, `.netrc`, `.npmrc`, `.pypirc`,
    keyrings, `pass`, Claude Code's credentials and Orchid's own folder with its secrets and the
    dashboard's link file (`~/.config/orchid`, and `$XDG_CONFIG_HOME/orchid` or
    `%APPDATA%\orchid` when set to an absolute path). Where `ORCHID_ENV_FILE` puts the secrets
    file elsewhere, its folder is refused when the folder is the file's own; in a folder it shares
    (your home, `/etc`, a folder holding the project or the temp folder) only the file is refused,
    so the rest stays readable, and
    `orchid doctor` warns you to give the file a folder of its own (a folder holding anything else, a
    populated `~/.config` too, is shared). It also warns when the file is inside the worktrees, the
    temp folder or an `extraWrite` entry, where an agent could rename a folder above it.
    On Linux a single file is hidden by mounting an empty file over it when the sandbox starts.
    For a denied path that is not there then, nothing is mounted, so a file made there later is
    readable in that sandbox (the runtime makes a stand-in only for a missing write-denied path
    inside a write area). So `orchid supervise` makes the secrets file, empty and private, before
    every session and command when it is not there yet, and Orchid always saves it in place, so a
    running sandbox keeps it hidden. Never delete the secrets file while Orchid runs: the next one
    is a new file, which sandboxes already running can read. To remove a value, run
    `orchid setup --clear <name>` (such as `ORCHID_GITHUB_TOKEN`), which rewrites it in place. Edit
    it by hand only with Orchid stopped: many editors save by writing a new file and renaming it
    over the old one, which the running sandboxes don't mask either. The same limits apply to
    other denied files and folders made or replaced while a sandbox runs
    ([#328](https://github.com/cascadingdynamo/orchid/issues/328));
  - `~/.claude` (every session's transcripts and your settings), apart from the shell snapshots
    Claude Code itself needs, and, read-only, `~/.claude/skills` and the folders of the plugins the
    session loads (only inside `plugins/cache`, `plugins/marketplaces` or `plugins/synced`), so
    skills' bundled scripts run. Plugin data, the plugin lists and every other part stay hidden;
  - Orchid's machine state (`~/.local/state/orchid`, and `$XDG_STATE_HOME/orchid` or
    `%LOCALAPPDATA%\orchid` when set: the job queue, the account database with every project's
    usage and spend, update requests). When `ORCHID_ACCOUNT_DB` or `ORCHID_JOBS_DB` puts a database
    elsewhere, that file and its SQLite `-wal`, `-shm` and `-journal` files are refused too, and
    so are `update.json`, `daemon.json` and `update-check.json` in the job queue's folder;
  - the daemon's mirrors of agents' clones, and `.orchid/staging`, where Orchid builds new places;
  - the folder your other projects sit in (when it is under your home folder);
  - your `agentSandbox.extraDenyRead` paths.

  Inside the sandbox, a folder whose reads are refused is replaced by an empty throwaway one, so a
  write there seems to work but never reaches the real folder. When one of these paths is a
  symlink, or sits under one (`~/.config/gh` linked into a dotfiles checkout), the folder it leads
  to is refused as well. When a command fails with "No such
  file" on a hidden path, the ledger records it (`sandbox.hidden_read`). The path is taken from the
  error line itself when it names one, so a failure elsewhere is not blamed on a hidden path the
  command only wrote to. The record says whether the hit is confirmed: the command itself names
  the path (or a folder above it inside the hidden one), the command failed, and its error line
  names that path. A path that only appears in what a command printed (a file it showed, a web
  page, a log) is text the agent does not control, so it is recorded and nothing more. A path in
  `~/.claude` that the command names gets the agent a note that the file may exist, so a skill's
  hidden script does not read as "not installed". A confirmed hit in a credential folder is posted
  to #alerts once per folder, remembered in the ledger across restarts, and says whether the
  command tried to read or to write there (a redirect or `tee` target is a write). Other hidden
  paths are only recorded.
- **Network:**
  - Only the project's package registry is reachable. It is found from the lockfile, for example
    `registry.npmjs.org` for package-lock.json. A package.json with no lockfile gets npm's; a
    project with neither gets no host at all, and `orchid doctor` says so where the sandbox runs.
  - Set allowedDomains under `agentSandbox` to change the list.
  - Forge hosts (GitHub, GitLab) are never on it by default. Pushes and PRs go through the daemon,
    which holds your login ([Agents act through the daemon](authority.md#agents-act-through-the-daemon)).
- **The daemon socket** (`.orchid/run/agent.sock`) is reachable, so `orchid` commands work.
  - On Linux, Claude Code cannot allow one Unix socket by path, so all Unix sockets are open.
  - The dangerous ones are hidden by read denies: the session bus, the Docker and Podman sockets,
    systemd, ssh-agent and X11.

### Git under the sandbox

Agents never write the main repository. Each stream, each checking agent and the orchestrator works
in **its own clone**:

- Stream clones are in `<project>-worktrees/<name>`, and checking agents' clones in
  `<project>-checks/<name>`.
- The orchestrator's clone, `<project>-worktrees/.orchestrator`, is its session's working folder.
  Claude Code keeps a session's working folder writable, so it must not be the main checkout.
  With a forge, it starts from main's head as last verified with the forge
  ([Where main really is](authority.md#where-main-really-is)).

Orchid makes every clone:

- It builds each one in `.orchid/staging`, where agents cannot write, and moves it into place.
- `orchid stream open <name> --branch <b> --worktree <name>` makes a stream's clone at
  `<project>-worktrees/<name>`. Agents give only the name; the full path is accepted too.
  A name may not start with `-`. `stream open` and `stream update --worktree` refuse a worktree
  that is, or lies inside, the main checkout, the orchestrator's place or another live stream's
  place, naming whose it is. A merged or dropped stream's place can be used again.
- Before Orchid makes a place again (a check's clone, the orchestrator's place each session), it
  snapshots the old one. If the snapshot fails, the old place stays as it is.
- A check's clone is made afresh each time.

Agents commit in their clone. They can fetch from the main repository, which they can read.

**Orchid's own git never reads a clone's git folder.** An agent can write that folder: its config can
name a filter, a textconv or an fsmonitor program, and its `.git` can point anywhere. So:

- Every git Orchid runs goes through one function (`src/git/daemon-git.ts`; a test refuses any other
  way to start git). It runs with replace refs and grafts off (`GIT_NO_REPLACE_OBJECTS=1`,
  `GIT_GRAFT_FILE=/dev/null`), so a `git replace --graft` or `.git/info/grafts` cannot make other
  commits look like main's history.
- Git aimed at an agent's place runs with `GIT_DIR` pinned to a mirror only the daemon writes
  (`.orchid/mirrors/<place>.git`).
- The mirror is refreshed from the clone by a local fetch. The other side runs with no hooks, no
  fsmonitor and no alternate-refs command, and every object is checked.
- A clone whose `.git` is a link, or that borrows objects from elsewhere, is refused.
- The base branch and the remote refs in a mirror come from the main repository, never from the
  clone, and Orchid names the base in full everywhere (`refs/remotes/<remote>/<base>`). An agent's
  tag `main` or branch `origin/main` cannot stand in for it.
- Work comes back by the daemon fetching each open stream's branch from its mirror into the main
  repository: only the branch the ledger gives that stream, from that stream's place, and never
  the base. This happens before every `orchid` command an agent runs and before each landing pass.
- Older linked worktrees are read through the admin folder the main repository records. Under the
  sandbox agents cannot commit in them; make streams with `orchid stream open`.

### Platforms

| Platform | What happens |
| --- | --- |
| Linux with `bwrap` and `socat` | Sandboxed. |
| Linux without them | Agents do not start. Orchid sends one alert and `orchid doctor` fails with the fix: `sudo pacman -S bubblewrap socat` (Arch-based), `sudo apt install bubblewrap socat` (Ubuntu-based). On Ubuntu 24.04 and later, AppArmor may also block bubblewrap; doctor prints the fix. |
| macOS | Sandboxed (Seatbelt). |
| Windows | No sandbox (Claude Code sandboxes only under WSL2). Agents do not start unless you set `agentSandbox.required` to `false`; then they run in restricted mode. |
| WSL2 | Sandboxed, as Linux. `wsl -l -v` must show VERSION 2. Keep the project on WSL's own disk (not under /mnt/<drive>, e.g. /mnt/c or /mnt/d) and install Claude Code inside WSL. |

A refused start prints its reason and both ways forward in the terminal on every `orchid supervise`
(#alerts gets it once per reason), and the last line says nothing runs until you fix it and
restart (with Discord: `/orchid resume`, which answers with the reason again while the cause still
holds).

### Restricted mode (no operating system sandbox)

With `"agentSandbox": { "required": false }` on a machine without a sandbox, Orchid's checks are all
there is. So more of it needs you:

- **Runs without asking:**
  - commands whose every part only reads (the read-only list), git's reading subcommands, and
    `orchid` itself: the bare name `orchid`, or a path that really leads to Orchid's install. Any
    other program named orchid (`./tools/orchid`, `C:\x\orchid.cmd`) is asked like project code,
    and so is `orchid` on a line that sets any variable (`PATH=./tools; orchid ...`,
    `NODE_OPTIONS=... orchid`) or changes how the shell finds it (`alias`, `hash`, `source`, a function).
    Git's own options are read as git reads them, so in
    `git --attr-source log -c core.fsmonitor=x status` the subcommand is status, and that is asked;
  - the exact commands you list in `agentSandbox.restricted.allow`. The text must match exactly,
    apart from spaces. There are no patterns.
  - The list may not name a command that runs project code: package scripts and runners
    (`npm test`, `make`, `pytest`, `cargo`, `vitest`, `eslint`...), interpreters (`node`, `python`,
    `bash`...), find with a primary that runs a program (`-exec`, `-ok` ...; a find that only
    lists is read-only and runs without asking), or any program given by a path (./build.sh, node_modules/.bin/..., `sub\cat.exe`, `C:\Git\cmd\git.exe`). Orchid
    refuses such an entry when it loads the config. An agent can change the code those commands run
    (a test file, a script, `node_modules`) just before each run, so without the sandbox each run
    is asked. This is the cost of restricted mode: tests and builds need your yes every time.
  - Git's reading subcommands ask too when the agent's repository names programs for git to run:
    hooks (`core.hooksPath`, as husky sets, or files in `.git/hooks`), fsmonitor, filters, textconv
    and the like.
- **Never runs, even if you allow it:**
  - writing outside the agent's own worktree (or the temp folder);
  - reading your logins;
  - everything [Who may do what](authority.md) refuses.
- **Everything else is one question to you.** The question shows:
  - the exact command, the folder it runs in, and the agent and stream;
  - what the command does and why it is risky;
  - Allow or Deny, with a recommendation and why. The recommendation is Deny for the network,
    package installs, inline code, project code (allow it only if you wrote or have read that code
    as it is now) and anything Orchid cannot read. It is Allow only for everyday git steps in a
    repository with no hooks or programs configured.

  Allow covers that one run of that exact command, in that folder, by that agent. The next run asks
  again. While you decide, only that command waits: the agent sees "Waiting for the owner to approve:
  <command>" and gets on with other work. Deny returns a refusal the agent sees.
- **Auto-land merges nothing.** It opens PRs as usual; each one merges when you run
  `orchid stream merge`.
- **The badge.** "Unsandboxed: restricted" stays in the Discord status, in `orchid status` and in
  `orchid doctor` for as long as this lasts.
- **Workers are not kept apart.** Each worker still gets a session and a socket of its own, but
  nothing at the operating system level stops one from writing another's clone, reading its temp
  folder, or calling the daemon on the shared socket while claiming to be the orchestrator. Only
  Orchid's checks on file tools and commands stand in the way. On native Windows the per-worker
  named pipes are not a security boundary either.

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

Before every agent tool call that can change files (Bash, Write, Edit, MultiEdit, NotebookEdit),
**every** agent place is snapshotted, not only the caller's. Unchanged places store nothing. Agents
share one sandbox, so one agent can delete another's place; that place's files from a moment
before are kept.

A snapshot includes uncommitted and untracked files that are not ignored. It also records every
branch and tag tip, of the main repository and of each clone (read through its mirror).

They are kept in `<project>/.orchid/backup.git`:

- refs `refs/snapshots/<worktree>/<time>` and `refs/tips/<time>/...`;
- objects copied in, not borrowed, so a gc in the project cannot remove them;
- unchanged snapshots are skipped;
- files over `backups.maxFileMb` (20) are skipped and noted;
- kept `backups.retentionDays` (14) days.

Agents cannot write there: the OS sandbox keeps their shell out of it, and the Edit tools refuse it
(it is the daemon's state under `.orchid/`; see [authority.md](authority.md#files-no-agent-edits)).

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
  - Orchid's permission checks refuse Read, Glob and Grep on your logins. A Grep or Glob is also
    refused when one of those paths lies under the folder it searches (`~`, `~/.local/state`),
    and a Glob pattern is judged by its part before the first wildcard (`/**` reaches all of them).
  - They refuse writes outside the agent's place and to protected files
    ([Who may do what](authority.md)).
  - A Write that empties a non-empty file asks you.
- **Hooks and MCP servers.** Claude Code runs them outside the sandbox.
- **Subagents without `orchid supervise`.** Workers started as subagents share your session's
  sandbox, so one can write another stream's clone. Orchid's checks refuse that by path, but the
  operating system does not; the snapshots before each tool call keep what was there.
- **What the daemon copies.** The daemon reads a clone's objects to bring work back. Orchid refuses
  borrowed objects and linked packs, but a loose object file an agent links to elsewhere would be
  read with your access. Under the sandbox, an agent can only link to files it cannot read.
- **The same user.** The sandbox limits what agents' commands can touch. They still run as your
  user.
- **The orchestrator's own folder.** The orchestrator works in its own clone, so the main checkout
  gets no write allowance at all. If a new entry ever does appear at the top of the main checkout,
  Orchid sends one alert.
- **Domain fronting.** The network filter decides by the host name a program asks for. It does not
  look inside TLS. A program could ask for an allowed name and reach another site behind the same
  CDN. Keep `allowedDomains` short.
- **Docker and ssh stream sandboxes** (`sandbox`, `sandboxes` in the config;
  [operations](operations.md)). A stream that runs in Docker reaches the Docker socket, and the
  Docker socket is host access. An ssh stream holds a login. Both step outside this sandbox. Use
  them only for projects you trust, and turn them on yourself.
