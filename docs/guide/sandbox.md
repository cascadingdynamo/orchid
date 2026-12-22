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

In sandboxed mode, Orchid's command checks are a first filter. They refuse early, with a clear
reason, and may refuse more than the sandbox would. The sandbox is what stops a command from
reading your logins or writing outside its place. Only in restricted mode, where there is no
sandbox, are the checks the boundary. [Guarantees by mode](guarantees.md) lists each promise in
each mode, what enforces it and its known limits.
([The decision](../decisions/2026-12-09-os-isolation-is-the-control.md).)

## The operating system sandbox

Orchid starts every session with Claude Code's sandbox switched on. It uses bubblewrap on Linux
and Seatbelt on macOS. Under `orchid supervise`, each worker runs in a session of its own
(`orchid agent start`), with its own sandbox and its own socket to the daemon:

- A worker writes only its own place (its stream's clone, or the checking place Orchid made for
  it), its own cache folder and its own temp folder (its TMPDIR). Other workers' clones, the
  orchestrator's place, the main checkout and `.orchid` are read-only to it.
- Its temp folder is in its cache folder while Claude Code's sandbox sockets fit there (a Unix
  socket's path holds 107 bytes on Linux, 103 on macOS). In a deeper project it goes in
  `orchid-tmp-<uid>/<project hash>/<agent>` in the daemon's temp folder (or in /tmp): a 0700
  folder Orchid makes and checks, empty at each start and removed when the session ends. No
  project has to move for its workers to run commands
  ([#498](https://github.com/cascadingdynamo/orchid/issues/498)).
- It cannot read other workers' caches and temp folders, or the run folder apart from its own
  socket, so it reaches neither the shared socket nor another worker's. The orchestrator writes
  no worker's temp folder in `orchid-tmp-<uid>` and reads none.
- Its file tools (Write, Edit) may write its own temp folder too, links followed, so a scratch
  file can be written the same way in the shell and with a tool. Another worker's temp folder stays
  refused ([#617](https://github.com/cascadingdynamo/orchid/issues/617)).
- If Claude Code's sandbox can't start for a session, its first command says so. Orchid then
  records it once, ends a worker as failed with the cause and what to do, and tells you when it
  is the orchestrator's. That end doesn't count against the task's retries, no fresh agent is
  started into the same failure, and the task waits paused. While it waits, its status says why
  ("waiting: worker sandbox can't start (since 07:40) — …") in its thread, on the board and in
  `orchid status`, every worker start is refused with that cause, and you get one question for it,
  however many tasks it holds. Answer "Fixed, check again" once it is fixed: Orchid lets one
  worker start to check, and when its first command runs the held tasks come back first, in the
  same worktree, with nothing counted against their retries. Orchid also checks again each time
  it starts ([#500](https://github.com/cascadingdynamo/orchid/issues/500)).
- Every `orchid` call on its socket acts as that worker, whatever the call says it is.
- The orchestrator starts only Explore and Plan subagents, for reading and planning; a worker's
  session starts none.
- No session lists or messages your other Claude Code sessions: the tools for it (`ListAgents`,
  `SendMessage` and `SendToProject`) are off, as are those for your cloud routines and claude.ai
  Projects (`RemoteTrigger`, `Projects`), and their sockets are hidden from shell commands.
  The orchestrator reaches a worker through its brief and the stream's notes, which Orchid keeps,
  and a worker reaches the orchestrator with its last message (#602).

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
  - the folder your other projects sit in, when it is inside your home folder (not home itself),
    for the orchestrator and every worker alike. It is judged as written and where links lead: a
    folder of projects reached through a link is judged where it leads, so one that leads out of
    your home folder isn't hidden. The project, its worktrees and checks areas, and what the
    session writes (its place, cache and temp folder, your `extraWrite`) stay reachable. This deny
    is skipped only when something the session writes is that very folder (an `extraWrite` of the
    folder, or a temp folder that is the folder itself);
  - your `agentSandbox.extraDenyRead` paths. Don't also list one of them in `extraWrite`: the two
    conflict. On Linux the write wins and the folder stays readable; on macOS it is written but not
    read back (not verified on macOS).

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
  - Only the project's package registry is reachable. Orchid picks it from a fixed list by the
    lockfiles and manifests at the top of the main checkout and of the worker's own worktree:
    npm's for package.json or a JavaScript lockfile, PyPI for pyproject.toml or requirements.txt,
    crates.io for Cargo.toml, Go's for go.mod. Only the file's name counts, so nothing written in
    it names another host. A worker in a new, empty project writes the file, then installs.
  - Anything else is refused, and the agent is told to ask you. The question's button says
    "Let agents reach <host>". Press it and that one host opens for this project's agents, the
    running ones too, with no restart. An agent's plain yes/no question that names a
    host for its own use is refused when it is asked, since your yes would change nothing; a less
    clear one is asked, and the agent is told about the button. A host you take back is closed before
    an agent's next command; if that fails,
    or Orchid can't work out the sandbox, the command is refused until it works. An approval you
    already gave it stays good. `orchid network` lists the hosts you allowed;
    `orchid network remove <host>` takes one back.
  - Set `allowedDomains` under `agentSandbox` to choose the registries yourself (an empty list:
    none). Hosts you allow one by one are added to it.
  - Forge hosts (GitHub, GitLab) are never on it by default. Pushes and PRs go through the daemon,
    which holds your login ([Agents act through the daemon](authority.md#agents-act-through-the-daemon)).
- **The daemon socket** (`.orchid/run/agent.sock`) is reachable, so `orchid` commands work.
  - When the project's path is too long for a socket there (about 80 bytes on macOS, 84 on
    Linux), the socket goes in `orchid-<uid>/<project hash>/` in the daemon's temp folder (or in
    /tmp), a 0700 folder Orchid makes and checks before each start.
  - No agent can write those folders or `.orchid/run`, and every session, the orchestrator's
    included, can read only its own socket in them.
  - On Linux, Claude Code cannot allow one Unix socket by path, so all Unix sockets are open.
  - The dangerous ones are hidden by read denies: the session bus, the Docker and Podman sockets,
    systemd, ssh-agent and X11. They stay hidden when the temp folder or an `extraWrite` holds
    them (`/tmp/.X11-unix`, the ssh-agent's `/tmp/ssh-XXXX`). When the folder can't be hidden
    because it is the temp folder or an `extraWrite` (`SSH_AUTH_SOCK=/tmp/agent.N`), the ssh-agent's
    socket and the session bus are hidden as files instead. Other sockets in such a folder (in
    `/run/user/<uid>` as an `extraWrite`) are reachable.
  - Every other socket of yours in the shared temp and runtime folders (the temp folder, /tmp,
    /var/tmp, /dev/shm, /run) is hidden too, with any folder that holds one: a tmux, GNU screen or
    zellij server, kitty's or wezterm's remote control (#536). So is a socket your environment names
    (`TMUX`, `KITTY_LISTEN_ON`) and what `TMUX_TMPDIR`, `SCREENDIR` or `ZELLIJ_SOCKET_DIR` point at.
    The orchestrator's sandbox is checked again before each of its commands; a worker's when it
    starts. tmux's, screen's, zellij's and Claude Code's own folders are hidden always, there or not yet, so their
    servers started later are hidden too; another program's socket in a new folder made after a
    worker started is reachable to it until its next start (#545).
    A hidden socket or folder can go away before a command starts (another Claude Code session
    ending takes its sockets in /tmp with it). bubblewrap then could not start the command at all, so
    on Linux each session runs Orchid's `bwrap` first (`.orchid/bin/bwrap`): it drops only a mask
    over a path that is gone, in a place the sandbox cannot write, and passes every other mount on as
    the sandbox built it (#629).
    A socket elsewhere in your home folder is not looked for: keep control sockets in those folders,
    or add their folder to `extraDenyRead`.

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
  that is, lies inside, or holds the main checkout, the orchestrator's place or another live
  stream's place, naming whose it is. A merged or dropped stream's place can be used again, and
  bringing that stream back is refused while another live stream's place is, lies inside or holds it. Both, and
  any other write of a stream's branch or place, also refuse a place that has another branch
  checked out than the stream records, or one whose branch git can't read; one rule in
  `src/ledger/stream-place.ts` judges them all. Git is asked before the ledger's write lock is
  taken, never under it, so a place that hangs git holds up only the command that asked.
  While `stream open` makes a place, it holds the place and branch, so a second open of the same
  place is refused and never removes the first one's clone.
- Before Orchid makes a place again (a check's clone, the orchestrator's place each session), it
  snapshots the old one. If the snapshot fails, the old place stays as it is.
- A check's clone is made afresh each time.

Agents commit in their clone. They can fetch from the main repository, which they can read.

Claude Code's sandbox keeps shell commands from making some files in a session's folder
(shell startup files, `.gitmodules`, editor settings and some Claude Code files) by putting a placeholder at each one that
isn't there. Orchid tells git in the clone to ignore exactly those, so `git status` lists only the
agent's own changes. One the agent really makes, with the Write tool, is listed and committed as usual (an
empty file isn't: it looks the same as a placeholder).

#### Orchid's own git in agents' clones

**Orchid's own git never reads a clone's git folder.** An agent can write that folder: its config can
name a filter, a textconv or an fsmonitor program, and its `.git` can point anywhere. So:

- Every git Orchid runs goes through one function (`src/git/daemon-git.ts`; a test refuses any other
  way to start git), and every git process starts in one place (`src/git/process.ts`) with a time
  budget and SIGKILL at its end. A FIFO an agent puts where git expects HEAD or a config file makes
  that git fail as timed out, never hang Orchid
  ([why](../decisions/2026-12-09-every-git-process-is-timed-and-checked.md)). It runs with replace refs and grafts off (`GIT_NO_REPLACE_OBJECTS=1`,
  `GIT_GRAFT_FILE=/dev/null`), so a `git replace --graft` or `.git/info/grafts` cannot make other
  commits look like main's history.
- Git aimed at an agent's place runs with `GIT_DIR` pinned to a mirror only the daemon writes
  (`.orchid/mirrors/<place>.git`).
- The mirror is refreshed from the clone by a local fetch. The other side runs with no hooks, no
  fsmonitor and no alternate-refs command, and every object is checked.
- A clone whose `.git` is a link, or that borrows objects from elsewhere, is refused.
- The agent owns its clone's git folder, so it can add a `commondir`, an alternates file or a link
  after that check and before git reads. So the check is not the boundary. Where there is an OS
  sandbox (bubblewrap on Linux, Seatbelt on macOS), every read of the clone's git folder runs
  confined to that place and the system's folders, with no network: the other side of each fetch
  from it, and the reads of its HEAD and index. Anything the agent plants can lead only to what is
  already in its own place. Without one (native Windows, Linux without bubblewrap), git never reads
  the clone's folder. Orchid copies the plain files it needs (HEAD, refs, objects, never
  `objects/info`), opening each without following a link, checks the copy and fetches from that.
  In that case the agent runs unsandboxed anyway, as you, and can read your files itself.
- The same holds for a place's files. Every git Orchid runs with an agent's place as its work tree
  (a snapshot's `git add -A`, a status, a diff, the check for nested repositories), or from inside
  a place, runs in that jail with a short list of environment variables. The jail binds the place
  read-only, the project's `.git`, the place's own mirror and your global git config (all of which
  the agent reads anyway), and a scratch folder made for that one git. It never binds backup.git
  or anything else Orchid keeps: a link the agent swaps in leads only to what is bound. A snapshot
  hashes the place's files into its scratch folder, and Orchid moves the objects into backup.git
  outside the jail. A restore checks the snapshot out into Orchid's own folder, then writes it
  into the place: on Linux one name at a time from each folder opened without following a link;
  on macOS by a copy in the jail, with the place the only folder it can write; on native Windows
  through the same no-follow writer as Orchid's other writes into a place (one narrow window, at
  the final rename). A restore never writes through a link out of the place. Without a jail, a
  snapshot reads only what the agent could read itself, since it runs as you. Each jailed git
  costs about 15 ms to start on Linux: an unchanged place's snapshot is one, a changed one about
  three.
- The base branch and the remote refs in a mirror come from the main repository, never from the
  clone, and Orchid names the base in full everywhere (`refs/remotes/<remote>/<base>`). An agent's
  tag `main` or branch `origin/main` cannot stand in for it.
- Work comes back by the daemon fetching each open stream's branch from its mirror into the main
  repository: only the branch the ledger gives that stream, from that stream's place, and never
  the base. This happens before every `orchid` command an agent runs and before each landing pass.
- Older linked worktrees are read through the admin folder the main repository records. Under the
  sandbox agents cannot commit in them; make streams with `orchid stream open`.
- Orchid's own scratch worktrees (a revert's branch, a release tree) and scratch copies are made in
  its state folder (a `scratch` folder there, owner-only), not the temp folder, and git there is pinned the same
  way: to the admin folder the main repository records, whatever the worktree's `.git` file says by
  then. Git in a scratch folder Orchid did not pin runs not at all (#239). This holds on native
  Windows, where nothing keeps an agent out of those folders.
#### Config an agent could write

- Every git Orchid runs carries overrides for each config key that is one value and runs a program,
  as `-c` right before the subcommand, where they beat any other `-c` and `GIT_CONFIG_*` entry:
  hooks, fsmonitor, `ext::`, the pager, editors, askpass, the alternate-refs command, and signing
  and its programs (kept as the owner's global config sets them, as is `core.sshCommand`). Its
  diffs, logs, shows and blames run with `--no-ext-diff --no-textconv`. Keys that take a name (filters,
  diff drivers, `remote.<n>.uploadpack`, `url.<base>.insteadOf`, aliases, credential helpers,
  includes) cannot be overridden, so they are kept away from every place where they would run
  (src/git/safe.ts):
  - git aimed at an agent's place reads Orchid's mirror of it, never the clone's git folder;
  - with a place as its work tree it runs only subcommands checked to start no git in a nested
    repository or submodule, whose git folder an agent can write. `--ignore-submodules=all`,
    `diff.ignoreSubmodules=all` and `submodule.recurse=false` keep most out, but `git add`,
    `stash` and `describe --dirty` read none of them and start `git status` in every nested
    repository the index records. So `add` leaves out every such path, and anything not on the
    checked list (`IN_PLACE` in src/git/safe.ts) is refused there;
  - a fetch, pull or push whose remote, however it is named (a path, a remote's name, `-c
    remote.<n>.url`, insteadOf, the remote git picks when none is named), leads into an agents'
    area is refused unless it goes through the hardened entry below, and every transport to a
    repository on this machine runs its other side hardened. A push with any `pushInsteadOf`
    that leads to this machine is refused: git applies it where Orchid cannot ask git for the URL.
    One judge reads every remote URL (src/git/remote-url.ts): a URL with a control character
    (CR, LF, tab, NUL, DEL) is refused, since git prints a rewritten URL raw and an LF would split
    it into two harmless-looking lines; only an ssh, https, http, git or ftp URL counts as another
    machine, and anything else is treated as this machine and hardened. A transport whose URLs lead
    both to this machine and to another is refused, as no one invocation can harden both;
  - git uses only the https, http, ssh, git and file transports (`protocol.allow=never`); a remote
    helper for another scheme is a program. Allow one you use with `protocol.<scheme>.allow=always`
    in your global config.
  Known limit: this is narrower than "Orchid's git never reads config an agent wrote". The other
  side of a hardened fetch from or push into a clone still reads that clone's config; it runs
  nothing from it, because no filter, diff driver, alias or URL rewrite is used there and gc, hooks
  and lazy fetch are off.
#### Merges Orchid makes to find conflicts

The land pass merges pairs of Orchid's own open PRs in memory (`git merge-tree --write-tree`, in
your main repository, through the checked reader src/git/gate-read.ts and its timeout, #429) to tell a real conflict from two PRs that only touch the same file. It
writes the merged objects, never a ref, the index or your checkout. A merge runs the merge driver
an attribute picks (`merge.<driver>.driver`, a named key no override can reach), so:

- A pair is not merged while a merge driver would run (#473): an attribute picks a driver your
  config defines (any config git reads there, your global one too) for a file the merge could
  merge, or `merge.default` names one for a file with no `merge` attribute. Those are the files
  either PR changes since the merge base, under every name merge-ort may merge them as: both
  names of a rename (a rename on both sides merges under the base's name), and each moved into a
  folder the other PR renamed. git's own `check-attr` reads the attributes, with the same
  `--attr-source` as the merge. That
  pair is judged by the files it shares, and the event log says so once
  (`stream.conflicts_unchecked`). The same holds when git can't list the drivers or read the
  attributes, and for two heads with more than one merge base (git would merge the bases too, on
  other files). A driver no attribute picks for the pair's files stops nothing.
- Whatever that check misses (renames are found as `git diff -M` finds them, and merge-ort may
  pair them differently), no driver runs: every merge Orchid makes passes `-c
  merge.<name>.driver=exit 1` for each driver your config defines (src/git/gate-read.ts,
  `mergeConflicts`, the one place Orchid runs `merge-tree`). A configured driver's paths always
  read as conflicts there; the driver itself never runs in Orchid.
- The empty tree's attributes leave out the PRs' own `.gitattributes`, which a real merge reads.
  So each file both PRs change is also read with each head's attributes (`check-attr --source`),
  and one they keep from a text merge (`binary`, `-merge`, a driver) counts as a conflict, never
  clean. Nothing runs a driver to find out.
- Attributes come from the empty tree (`--attr-source`, the SHA-1 or SHA-256 one as the
  repository names its objects), so a `.gitattributes` in your checkout
  can't change a merge's answer. `$GIT_DIR/info/attributes` and `core.attributesFile`, which only
  you write, still apply. `--attr-source` needs git 2.40; an older git refuses it, and every pair
  is then judged by its shared files.

#### Your global config, and agents' commands

- The owner's global config is read as data with every file it includes, `includeIf` too, as git
  would read it where the command works: the landing check sees an owner alias or `push.default`
  kept in an included file, and the overrides keep the owner's `core.sshCommand` and signing from one.
- Git Orchid runs to read an agent's command (the landing check) takes only where that command
  works (`-C`, `--git-dir`, `--work-tree`, `GIT_DIR`, `GIT_WORK_TREE`). Its `-c` settings are read
  as data, never passed to git, and its other options and variables are dropped (#240,
  src/git/agent-git.ts).
- The shell check refuses git that would open a repository an agent made (a `.git` file or link
  leading elsewhere, `--git-dir` naming a folder that is not a `.git` folder), finding it as git
  does (docs/guide/authority.md). Known limit: any program the check doesn't read (python, node,
  tar, unzip...), at any time, can plant a repository; the OS sandbox is what confines the agent's
  own git.
#### Repositories an agent could have written

- Git Orchid aims at a repository an agent could have written never fetches a missing object
  "lazily" (`GIT_NO_LAZY_FETCH=1`): a promisor remote in its config would run its `uploadpack`. That
  covers the mirrors, the other side of every fetch from or push into a clone, the probes of
  agents' commands, and all git with a place as its work tree, the snapshots' included. Your main repository is left out, since it may really be a partial clone.
  Git honours this from 2.45.1; `orchid doctor` warns on an older git.
- All of that git goes through one hardened entry point (`agentRepoGit`, #317): no system or
  global config, no hooks, every program-valued key overridden, and no automatic gc or maintenance,
  which would run the repository's `gc.recentObjectsHook`. A push into a clone (putting a saved
  branch back) and a fetch from one run the other side the same way. Git that would reach an
  agent's repository any other way is refused.
- Collecting a measured run (scripts/measure.ts collect) reads the arm's history (its rework) from a copy Orchid makes in its
  scratch folder by the same hardened fetch, never from the arm's own git folder.

#### What this changes for you

In git Orchid runs:

- Signing that only a repository's own config turns on (`commit.gpgSign`, `tag.gpgSign`) is not
  used: Orchid's commits and tags there are unsigned. Signing set in your global config is kept.
- Textconv and external diff programs are off in Orchid's diffs, logs, shows and blames, so a diff
  Orchid shows or reads is git's plain one.
- Your global `core.askPass` is not used. `GIT_ASKPASS` in Orchid's environment still is.
- Orchid reads your global ssh and signing settings again whenever your global config, or a file
  it includes, changes. One read serves every repository Orchid works in, unless your global config
  has an `includeIf`. In that case Orchid reads it once for each place, because the answer can
  differ by place.

### Platforms

| Platform | What happens |
| --- | --- |
| Linux with `bwrap` and `socat` | Sandboxed. |
| Linux without them | Agents do not start. Orchid sends one alert and `orchid doctor` fails with the fix: `sudo pacman -S bubblewrap socat` (Arch-based), `sudo apt install bubblewrap socat` (Ubuntu-based). On Ubuntu 24.04 and later, AppArmor may also block bubblewrap; doctor prints the fix. |
| macOS | Sandboxed (Seatbelt). |
| Windows | No sandbox (Claude Code sandboxes only under WSL2). Agents do not start unless you set `agentSandbox.required` to `false`; then they run in restricted mode. |
| WSL2 | Sandboxed, as Linux. `wsl -l -v` must show VERSION 2. [Install Node.js, npm, Claude Code and Orchid inside WSL](../../README.md#windows-with-wsl2). Keep the project on WSL’s own disk. |

A refused start prints its reason and both ways forward in the terminal on every `orchid supervise`
(#alerts gets it once per reason), and the last line says nothing runs until you fix it and
restart (with Discord: `/orchid resume`, which answers with the reason again while the cause still
holds).

### Restricted mode (no operating system sandbox)

With `"agentSandbox": { "required": false }` on a machine without a sandbox, Orchid's checks are all
there is: here they are the boundary, not a first filter. The rows marked Restricted in
[Guarantees by mode](guarantees.md) say what still holds, and what is weaker on native Windows. So
more of it needs you:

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

  Allow covers that one run of that exact command, in that folder, by that agent or the one that takes
  over its work ([Command approvals](questions.md)). The next run asks again. While you decide, only that command waits: the agent sees "Waiting for the owner to approve:
  <command>" and gets on with other work. Deny returns a refusal the agent sees.
- **Auto-land merges nothing.** It opens PRs as usual; each one merges when you run
  `orchid stream merge`.
- **The badge.** "Unsandboxed: restricted" stays in the Discord status, in `orchid status` and in
  `orchid doctor` for as long as this lasts.
- **Workers are not kept apart.** Each worker still gets a session and a socket of its own, but
  nothing at the operating system level stops one from writing another's clone, reading its temp
  folder, or calling the daemon on the shared socket, which is bound to the orchestrator's session,
  and so acting as the orchestrator. It can also read another session's environment, key
  included. Only Orchid's checks on file tools and commands stand in the way. On native Windows the per-worker
  named pipes are not a security boundary either.

## Destructive commands

In every mode, Orchid reads each agent command for three kinds of loss before it runs
(`src/authority/destructive.ts`, used by the supervisor and the PreToolUse hook).

**Deleting files.** This covers:

- rm, rmdir, unlink, shred and truncate;
- `find -delete` and `find -exec rm`;
- `git rm` and `git clean`;
- `rsync --delete`;
- mv and cp over an existing file. GNU's `-t <folder>` is refused where a file or folder it names has something to lose, and always for a sandboxed worker: write the folder last;
- `>` over a file.

What happens depends on the files:

| Files | What happens |
| --- | --- |
| Ignored files and the temp folder | Free, apart from `.env` files and git repositories outside the temp folder. A sandboxed worker can write under `"$TMPDIR/..."` or after `cd "$TMPDIR" &&`. Copying a backup from there over a file with uncommitted work asks you first |
| Tracked files in the main checkout | The archive flow, as before |
| Uncommitted or untracked files (anything a snapshot shows changed) | Asks you |
| A folder that is, or holds, a git repository of its own (a `.git` folder), ignored or not | Asks you, and says that no snapshot keeps it. A linked worktree or a submodule (a `.git` file) isn't looked for |
| A sandboxed worker's command whose loss Orchid can't see: files named only when the line runs (`rm "$f"`, `rm *.log`, `> "$f"`), a delete after an `mv`, or a program like `dd`, `patch` or `unzip` | Refused, with what to do instead. A program you listed in `workerBash` asks as before |
| Anything outside the agent's worktree, the worktree itself, the project, or `.git` | Never |

Orchid works out only plain paths for `git clean`, `git checkout` and `git restore`. A pattern (`'*.ts'`,
`':!docs'`) counts as every file, so the question may name files that would stay. A `git clean` after a
command that may change what git ignores or tracks (`git checkout old && git clean -fd`) is refused if
that could cost more files; the agent is told to run it as its own command.

For redirects, deletes and plain copies, a sandboxed worker can name the folder with a variable
set once earlier on the line to `$TMPDIR/...` or `$(mktemp -d)`. For example, `d=$(mktemp -d) && cp README.md "$d/"`
copies the file into a fresh folder. The path must stay known. Orchid checks for changes to
`TMPDIR` or `PATH`, a different definition of `mktemp`, links the line may make or move, and
another assignment to the variable, including through arithmetic. If the line continues after
a failed `cd`, Orchid checks where the write could land, including the starting worktree.

Every check reads a word holding a variable, where a write lands, through one reader
(`src/shell/write-target.ts`), with quotes mixed as bash mixes them; a literal name the hook and the
line's disk view still read with every name a glob may match. A refusal names what in the target is
unknown (a variable, `..`, a link out of the temp folder, a `cd` that may fail), and every command on
the line that stops Orchid trusting `$TMPDIR` (`export PATH=...`, a move that may put a link there, an
in-place edit's backup of a link). Each cause comes with a short fixed instruction that fits it (write the
name out; join the cd to the write with `&&` where the cd leads into the worktree; drop the redirect or
give a full path after `source`, or run an rm, cp or mv as its own command; copy then delete rather
than move out of the temp folder). A refusal names the causes of the write it refuses (the first on the
line); restricted mode is never pointed at `"$TMPDIR/…"`, never a
rewritten command
(`src/shell/advice.ts`, `test/authority/refusal-advice.test.ts`).

A `.env` or a git repository under `node_modules` or `.git` isn't looked for. Orchid can't see what a script or an
interpreter (`node`, `python`) deletes or writes; snapshots are what covers that.

**Throwing away uncommitted work.** This covers:

- `git reset --hard`, `--merge` and `--keep`;
- `git checkout -- <path>` and `git restore`;
- `git switch -f`;
- `git stash drop` and `git stash clear`, also of a stash made earlier on the same line;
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

A snapshot includes uncommitted and untracked files, but none that `.gitignore` names, not even a
committed one, so changes to such a file can't be put back. It never includes
`.orchid/`, even when the project's `.gitignore` doesn't list it: that folder holds backup.git and
the ledger, not your work (#457). It also records every
branch and tag tip, of the main repository and of each clone (read through its mirror).

They are kept in `<project>/.orchid/backup.git`:

- refs `refs/snapshots/<worktree>/<time>` and `refs/tips/<time>/...`;
- objects copied in, not borrowed, so a gc in the project cannot remove them;
- unchanged snapshots are skipped;
- files over `backups.maxFileMb` (20) are skipped and noted. One that differs from the last commit, or
  was never committed, is uncommitted work like any other, and a question about deleting it says it is
  too large for the undo point;
- a repository nested in the worktree (a submodule too) is skipped: its files are its own
  repository's, and git in it would read config an agent wrote;
- kept `backups.retentionDays` (14) days.

Every write to backup.git runs whole under one lease in the project's ledger: a snapshot pass, a
tip save (the daemon, each hook, `orchid undo`), a restore, and the daily prune with its gc. So a
prune never deletes the objects of a snapshot or save still in progress, nor a snapshot index in
use, nor loses a tip save's record (#324, #369, #368). A snapshot that waits more than 30 s for it
fails like any failed snapshot, and the alert says another Orchid process was saving or pruning
backups. A lease is taken over only when its process is provably gone, never from a live one.

Agents cannot write there: the OS sandbox keeps their shell out of it, and the Edit tools refuse it
(it is the daemon's state under `.orchid/`; see [authority.md](authority.md#files-no-agent-edits)).

If a snapshot fails, you get one alert in #alerts (or the terminal) for that place and cause, with
git's own first error. Until a snapshot works again, every delete an agent makes there, and any other command
that could lose work, is refused, since it could not be undone. You are not asked. The agent is told
the same error, and an Allow you already gave stays unused. Orchid tries again before each command; a later, different failure is told again. The same
failure in the same place is told at most once an hour, even if snapshots work in between.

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
- files under `.orchid/` (plans, stream notes): snapshots leave them out, and a restore never
  writes them, even from a snapshot an older Orchid stored with them in it (#457);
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
