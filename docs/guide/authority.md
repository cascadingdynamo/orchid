# Who may do what

<!-- orchid:description Who is calling (you, the orchestrator or a worker), owner authority through Discord while agents run, what only you may do, the files no agent edits, what is enforced, where main really is (the forge, checked before Orchid uses main), what is detected and put back, and the same-user limit (#80). -->

An independent review found that an agent could approve its own work: a worker asked a question
under one of Orchid's tags and answered it itself. Since then one module, `src/authority`, decides
who is calling and what only you may do, and every command, Discord control, hook and ledger
write asks it ([the decision](../decisions/2026-12-05-one-authority-check.md)).

## Who is calling

You, when the shell has none of the variables Orchid gives its agents (ORCHID_ROLE,
ORCHID_SESSION_ID, ORCHID_SUPERVISED) and Orchid is not running agents for the project. While the
daemon supervises the project (it keeps `.orchid/supervisor.json` with its process id and a copy
in the ledger, and puts either back within seconds if it is deleted or changed, with an alert; a
copy that cannot be read, because the ledger stayed busy or is from a newer Orchid, counts as a
running daemon), a shell without those variables could be an agent that dropped them, so Orchid does not take it for
you: see [While Orchid runs agents](#while-orchid-runs-agents). In Discord only `DISCORD_OWNER_ID`
is you.

On Linux Orchid also asks the operating system. A process is an agent, whatever its variables
say, when the daemon is one of its ancestors, when an ancestor was started with an agent's
variables (a process's starting environment cannot be changed from outside it), or when it runs
inside the daemon's systemd service (the daemon records its cgroup at start). If Orchid cannot
read the process's cgroup while agents run, it counts it as an agent. Your terminal is outside all
of these. On Windows, macOS or without /proc, the variables and the lock decide.

Otherwise it is an agent, and which agent comes from Orchid's own records, never from what the
agent says ([the decision](../decisions/2026-12-09-identity-from-orchids-records.md)):

- **Through the daemon**, a call is the session its socket belongs to. Each worker's socket is
  bound to that worker, and the shared `agent.sock` to the orchestrator session the supervisor
  runs now. A call that names another role, session or agent still acts as the socket's session.
  With no orchestrator session running, a call on `agent.sock` is a worker with no name.
- **In a session's own process** (its hooks), the caller is the session the supervisor recorded
  when it started it. The process proves it with a key that only that session's environment holds.
  The ledger keeps only the key's hash. A session id alone, made up or read from the ledger, names
  no one while a supervisor runs.
- **With no supervisor at all** (a plain Claude Code session), workers are subagents in your
  session. Orchid puts `ORCHID_ROLE=worker`, the worker's session and its ledger agent id in front
  of every command a worker runs (the PreToolUse hook does it, and the supervisor's permission
  callback when the hook is not installed). The ledger names the worker by that session.

`ORCHID_ACTOR` in an agent's environment is ignored. It labels only your own commands, such as
`owner (Discord)` for a Discord Run. An agent's id is its ledger row's id, or plain
`orchestrator` or `worker`. An agent row whose id is reserved or isn't a plain name
(`[A-Za-z0-9._-]`, at most 64 characters) still names a worker. That worker runs as `worker`, and
the command prints a note and logs `authority.reserved_id_declined`. The hook also holds an Agent
spawn while Orchid is idle; in Maintenance (the roadmap-done Idle) it lets one through when the worker its
`[orchid:<id>]` tag names has a reproduced bug or security task ([Maintenance](actors.md#maintenance-when-the-roadmap-is-done)). Only an agent whose
`ORCHID_ROLE` is exactly `orchestrator` is the orchestrator, and only from the main checkout or the
orchestrator's own place; an agent with no role, any other role, or anywhere else is a worker,
never more. Independence checks (a verifier
never verified its own work) use that agent, never the folder it runs in alone, and refuse a
worker the ledger cannot name.

## While Orchid runs agents

Your decisions come from Discord. An owner-only command typed in a terminal does not act: it posts
"You ran `<command>` in a terminal. Apply it?" in #inbox and prints "Confirm in Discord". Run
there applies it, in the daemon's own process. The recommendation is Run only when the operating
system places the shell outside Orchid's agents (above), and only if you typed it in the last two
minutes; otherwise Decline. A terminal is no sign: an agent can open one. A shell the OS places
inside an agent is refused outright. Without Discord nobody can
confirm it, so the command refuses: stop Orchid and run it again, or fix Discord and run it again.
With no supervisor running there are no agents, and your terminal acts as before.

## Agents act through the daemon

Agents' `orchid` commands do not run in their own shell. The daemon listens on a socket at
`<project>/.orchid/run/agent.sock` (a folder only your user can open; for a project whose path is
too long for a socket there, a private folder of yours in the temp folder) and gives each session its
path in `ORCHID_DAEMON_SOCKET`; with it set, `orchid` sends the command there and the daemon
carries it out as that agent, in its own process, with the ledger and your forge login that the
agent's sandbox keeps out of its reach. Over the socket a command is always an agent's. Which
agent depends on the socket, never on what the call claims ([Who is calling](#who-is-calling)): a
worker's own socket is that worker's, and `agent.sock` is the orchestrator session the supervisor
runs. So everything below that only you do is refused outright, and `supervise`, `update`, `init`, `setup`, `adopt` and `discord` are
refused by name. It acts only from inside the project or one of its worktrees, and reads or
writes only files there that an agent names, as an option, an argument or a path in
orchid.config.json (links followed), so it never reads past the sandbox for an agent. The
project's worktrees come from `git worktree list`, kept in memory only while git's worktree
records (each gitdir file, the worktrees folder, the repository's config) are unchanged, so a
worktree removed or a record rewritten counts at the next call (#324). The
daemon's own git runs no hooks or file monitors, whatever a worktree's config says, and never
reads Git's system config, which a per-user Git install keeps where agents can write; on Windows
it takes only the line-ending, long-path, TLS and credential-helper settings from it, as data
(#180).

Project code never runs in the daemon: for `orchid run`, worktree setup and the health check's
commands the daemon sends the command back to the agent's shell, which runs it inside its
sandbox and streams the output back, while the daemon keeps the queue slot, the record and the
log. Pushing a stream's branch and opening or merging its PR happen in the daemon; workers'
commits stay in their worktree. The narrow GitHub token ([A narrow GitHub token](github.md#a-narrow-github-token))
is in the environment of each gh or git the daemon starts while it runs; on Linux the sandbox
starts agents' commands in their own process namespace (bubblewrap's `--unshare-pid`, with a
fresh /proc), so they cannot see those processes or read their environment, but on native Windows
(restricted mode) nothing hides it from a program running as you. If the daemon is not running,
agents get "Orchid's daemon is not running; agents can't act." Your terminal, without the variable, works as before
([the decision](../decisions/2026-12-05-agents-act-through-the-daemon.md)).

## What only you do

Answer questions; `--force` past a gate or the stream cap; promote inbox work; record a stream as
merged by hand; Not now; Idle on or off; pause or resume Orchid; cut a release; apply adoption drafts; close a bug as
won't fix; archive now; choose a sandbox; turn skills on or off; get a one-time dashboard link
(`orchid dashboard --link`, or `--open`, which no agent may run); and change the owner keys of orchid.config.json. An agent asks for these with an action question, whose button runs the
command as you.

## Questions

Only your answers count. An agent's `orchid question answer` is refused, the ledger records who
answered each question, and every gate reads only answers recorded as yours (answers from before
this was recorded count as none, and their gates ask again). An agent's question carries its own
name: `--agent` with one of Orchid's tags (`selfcheck:`, `closecheck:`, `plan:`, `landing:`,
`spec:`, `regression:`, `maintenance-poll:` and any other tag with a `:`) is refused. An agent's
own name is never such a tag or a reserved name (`supervisor`, `owner`, `orchid`, `hook`,
`github`, `daemon`, or any name that starts with `owner`, such as `owner2` or `Owner (Discord)`).
Orchid compares names the way you read them. It folds fullwidth letters and colons (`heal：T7` is
`heal:T7`) and drops zero-width characters before comparing. `orchid agent register --id` refuses
a reserved name, and also `orchestrator` and `worker`, the names Orchid gives an agent with no id
of its own. A checkpoint carries its questions over under the caller's own name, so a worker's
checkpoint never asks as the orchestrator. Orchid's tags come only from Orchid itself. An agent's question never
rewrites one of Orchid's by restating it or sharing its subject.

## Files no agent edits

One list in `src/authority/paths.ts`, for the Edit tools and the shell alike: the main checkout's
orchid.config.json, `.claude/settings*.json` anywhere, `.git`, git's own config (`~/.gitconfig`),
Orchid's ledger and lock, the rest of the daemon's state under `.orchid/` (`.orchid/backup.git`,
`.orchid/run/`, `.orchid/staging/`, the mirrors, STATE.md), and the purpose section of ROADMAP.md.
Under `.orchid/` the orchestrator edits only plans, stream notes and drafts (`.orchid/plans/`,
`.orchid/streams/`, `.orchid/skills/drafts/`, `.orchid/decisions/drafts/`; `AGENT_STATE` in the
same file, also the default `orchestratorEditable`). Paths are judged where they really lead,
walked as the OS walks them (every symlink followed, a dangling one too, before a `..` after it);
a symlink loop is refused. Each part that exists is judged in the letter case it has on disk, so on
macOS and Windows `.ORCHID/backup.git` is `.orchid/backup.git` (#131). On Windows every spelling of
a path is judged as its plain form: a long or device path (`\\?\C:\...`, `\\.\C:\...`) is the
plain path, and one that names no drive (a volume GUID, a device) is refused. Every UNC path
(`\\server\share\...`, `\\?\UNC\...`) is refused too, since this machine answers to more names
than Orchid can list (`\\127.1\C$`, its full name or LAN address, a share of the project folder),
and so is a file name with a `:` (an alternate data stream, such as `.orchid::$INDEX_ALLOCATION`)
(#180). A file not made yet is judged in any case on macOS and Windows (`.claude\SETTINGS.LOCAL.JSON`
is the settings file, `.GIT` is `.git`, and on Windows so is `.git::$INDEX_ALLOCATION`; #164), and on Windows one whose name ends in a dot or space (`settings.json.`) is
refused, since Windows drops those or keeps them depending on the program writing it. A subst
drive is judged as the folder it maps to, and a drive that does not exist is refused, since a
command can map it first. A device name (`NUL`, `CON`, `COM1`, `aux.txt`) is never a write target;
write to `/dev/null` instead. A command's write to a drive-relative path (`C:x`, which Windows
resolves from drive C's own current folder) is refused on every OS. Git Bash reads an unquoted
`\` as an escape, so an unquoted `C:\Users\x` reaches the program as `C:Usersx`: quote a
backslash path, or write it with forward slashes. A `file://` URL git pushes to or fetches from
is read as Git for Windows reads it, decoded whole: a host that starts with a drive is part of the
path (`file://C:x` is C:x), and any other host, `localhost` too, is a network path and refused;
write a local repository as `file:///C:/...`. No agent sets `url.<base>.insteadOf` or
`pushInsteadOf`, wherever config is set (`-c`, `git config`, `clone --config`), since they turn a
URL into a local path; the `fd::` transport is refused like `ext::`. The file tools (Read, Write,
Edit, Glob, Grep, NotebookEdit) refuse a drive-relative path too. So a project on a network share is not supported for agents: opened by its UNC path, or
on a mapped drive the OS reports as one, every edit, write and delete there is refused or asked. A worker also edits only inside
its own worktree and never under `.orchid/`. In a worktree's orchid.config.json it may change any
key but gates, enforcement, actors, attribution, questions, idle, discord, the permission lists,
the agent sandbox, backups, github, forge, merge.base, merge.requirePr, merge.requiredChecks,
release.remote/branch, and what Orchid may spend (maxStreams, lanes, usage, allowApiBilling and
apiBudget), which are yours. The shell cannot show Orchid what a write leaves behind, so through the shell those
files are refused whole: use the Edit tool for the rest of a config or roadmap.

## What is enforced

These are refused before they run, for the orchestrator and workers alike. A command is known by
the program the OS would find, on every OS: `rm.exe`, `RM` and `/usr/bin/rm` are rm, `git.exe` is
git and `orchid.cmd` is Orchid, here and in the destructive-command guard. Only bash's own `cd`
(also through `command` or `builtin`) moves where later commands are judged; `/usr/bin/cd`, `CD`
and `env cd` are programs that move nothing (#180).

### Owner actions, the dashboard and secrets

- Answering, forcing, promoting and every other owner-only action, from any agent.
- A Bash command or WebFetch that names a loopback address and the dashboard's port (the default
  7420, or the port a running dashboard recorded) as a word: `127.x`, `localhost` (and
  `localhost.`, `*.localhost`), `0.0.0.0`, `0:<port>`, `[::1]`, `[::]`, mapped IPv6, and the
  decimal, hex and octal forms. This is defence in depth only: an interpreter (node, python) can
  build the address at run time and still connect. The real barrier is the dashboard itself: the
  page carries no secret, and its state button acts only for a browser holding the cookie from a
  one-time link kept in a file only you can read ([the dashboard](dashboard.md#opening-it)).
- Reading your logins and Orchid's own folder (the secrets file, the dashboard's link file and its setting with the access key's hash):
  a Read, Glob or Grep call, or a Bash command that names such a path, in every mode. Orchid's
  folder counts wherever it is: `~/.config/orchid`, `$XDG_CONFIG_HOME/orchid` and
  `%APPDATA%\orchid`, and so does the secrets file where `ORCHID_ENV_FILE` puts it: with its
  folder when that is the file's own, else alone. The sandbox
  denies the same list ([The agent sandbox](sandbox.md)). A
  sandboxed command that fails on one of these paths is recorded in the ledger and posted to
  #alerts once per folder, across restarts; a skill's own scripts in `~/.claude` stay readable.
- Writing Orchid's own folder (wherever it is, and the one the running Orchid recorded) or the
  secrets file, through Write, Edit or a Bash command that names it, whatever
  `agentSandbox.extraWrite` says.
- Writing the app-menu folder (`~/.local/share/applications`, `$XDG_DATA_HOME/applications`),
  where the dashboard's entry lives, through Write, Edit or a Bash command that names it: an
  entry's command runs as you when you click it.
- Registering a blind reviewer (`orchid agent register --review`), from a worker: only you or the
  orchestrator do, and only for a fresh agent ([Review before merge](honesty.md#review-before-merge-for-critical-areas)). Recording that review
  counts only from the reviewer's own worktree under its own session.
- Dropping the variables that say who is calling: `env -u`, `env -i`, `unset`, `export -n`,
  `declare +x`, `VAR=value`.

### A line that runs git

A command line that runs git, or may (a command whose name ends in a variable, glob or braces, git
given to a program that may run it, or shell Orchid cannot read that holds git or any `$`, glob or
`~`), takes only literal words: no `$`, `$(...)`, backticks, arithmetic, globs, braces or `~`
(quoted text and a `<<'EOF'` heredoc are fine), no variables set, and beside git only plain
commands such as `cd`, `ls`, `grep`, `echo`, `test`, `[[` (numbers only for `-eq` and the like),
`set -e`, `command -v`, `npm`, `gh` and `make`, joined by `if`, `while`, `&&`, `||`, `;` and `|`. Refusing bash's tricks one by one never ended, so
this is a short list of what is allowed; the OS sandbox stays the boundary (#106). Run git with its
arguments written out (`git add a.ts b.ts`, `git add '*.ts'`, `git commit -F - <<'EOF'`), and set
variables or loop in a separate command.

- Commands that make git run a program: `git -c` or `git config` with `alias.*`, `core.pager`,
  `core.sshCommand`, `core.hooksPath`, `core.fsmonitor`, `core.editor`, `diff.external`,
  `*.textconv`, `filter.*`, `credential.helper`, `sequence.editor`, `gpg.program`,
  `init.templateDir`, `submodule.<name>.update` (a `!command` value), `lfs.customtransfer.*`,
  `lfs.extension.*`, `help.browser`, `imap.tunnel` (a shell command `git imap-send` runs),
  `http.cookieFile` and `trace2.eventTarget`/`normalTarget`/`perfTarget` (files git writes) and
  similar keys (also through `clone -c`), and `GIT_*` variables exported anywhere (`export`,
  `declare -x`, `typeset -x`, `local -x`). `set -a` is refused: it exports every variable set after
  it. `git credential-store --file` is judged as a file git writes.

### Protected files

- Writing a protected file through `>`, `>>`, tee, cp, mv, ln, install, rsync, dd, truncate,
  rm, `sed -i`, `perl -i`, or `git checkout|restore <rev> -- <file>` (or `.`), in the main
  checkout or a worktree. `git checkout-index --all` and `--stdin` count as `.`.
- `git apply` and `git am` that would apply a patch (#164): a patch can name any file, in spellings
  Orchid cannot read the way git does (quoted names, encoded mail, a file swapped after a check).
  Agents apply a change with the edit tools instead. They may report on a patch (`git apply` with
  `--check`, `--stat`, `--numstat` or `--summary`, and without `--apply`, `--index`, `--cached`,
  `--3way` or `--reject`), and step an am session git already holds (`git am --continue`,
  `--skip`, `--abort`, `--quit`, `--show-current-patch`): the session lives under `.git`, which no
  agent writes, so it applies only what git put there. Merge, reset, stash pop,
  cherry-pick, rebase and pull write what commits hold, so they are not judged here: a protected
  change on a branch waits for you before it lands, the main checkout's protected files are watched
  (below), and the OS sandbox keeps an agent's writes in its worktree. Native Windows has no
  sandbox; there restricted mode asks you before each of these commands runs.
- Making a link under `.orchid/` with ln (a link there could point a later write anywhere).
- A hard link (`ln` without `-s`, `cp -l` or `cp --link`) of a protected file, anything under
  `.orchid/`, or a folder holding them (`cp -al .`, `cp -rl .claude`): it would be the same file
  under a name no path check knows.

### Where git works and writes

- A worker leaving its worktree with cd, pushd, `git -C`, `--git-dir`, `--work-tree` or `env -C`.
- Git pointed into a protected place through its working directory (`git -C .orchid/backup.git ...`
  or `cd .orchid/backup.git && git ...`), `--git-dir` or `--work-tree`, which is a write there (the
  same for the rest of the daemon's state and `.git`). A checkout's own `.git` as `--git-dir` is
  fine. The sandbox would refuse these too; native Windows has none yet, so they are refused before
  they run (#131). `-c core.worktree=<dir>` and `git config core.worktree <dir>` count as
  `--work-tree` (given as an absolute path; a relative one is refused).
- Git writing a path a command names (#164): `--output` (log, diff, archive ...), `archive -o`,
  `format-patch -o` / `--output-directory`, `bundle create <file>`, `--export-marks`,
  `--separate-git-dir`, `--object-dir`, `--config-file`, `checkout-index --prefix`, `merge-file`,
  `index-pack`, `pack-objects`, `mailinfo`, `mailsplit -o`, `bugreport -o`, `diagnose -o`, and the
  folder of `init`, `clone`, `worktree add|move` and `submodule add`. Each is a write to that path.
- A local repository as a remote (#164): `git push|fetch|pull <path or file://...>` (a `file://`
  URL read as git reads it: any host, percent-decoded), `push --repo`,
  `remote add|set-url`, and `remote.<n>.url` or `url.<base>.insteadOf` through `-c` or `git config`.
  Git works inside that repository, so it is judged like `-C` into it. Remote names and network
  URLs pass.
- Turning off which repositories git trusts: `-c safe.*` or `git config safe.*`. Agents' git runs
  with `safe.bareRepository=explicit`, so a folder of plain files an agent wrote is not opened as a
  repository (#164).
- Naming a repository that is not a `.git` folder (#228): `--git-dir=<dir>` or `--bare`, unless the
  folder is a `.git` folder or inside one, and `init` or `clone` with `--separate-git-dir`. An agent
  can make a bare repository anywhere and write its config; `url.<base>.insteadOf` there would send
  a push where the check never looked, and `core.fsmonitor`, `remote.<n>.uploadpack` or a hook would
  run a program. Run git in your own checkout (`git -C <dir>`), or name its `.git` folder.
  The same holds where git finds its repository itself: a `.git` file (`gitdir: ../fake`) or link
  that leads to a folder that is not a `.git` folder is refused, wherever git would find it from
  the folder it runs in (`git -C gf push`, `cd gf && git status`), and so is `--git-dir` naming
  one. A linked worktree's `.git` file may lead only to the record the main repository keeps for
  that worktree (src/authority/git-repo.ts). A `.git` file or link may lead only into the agent's
  own checkout or its own git folder: one naming the main repository's `.git`, or another place's,
  would let `git -C <dir> remote set-url` write config that is not the agent's. The walk looks only
  for `.git` at each folder, so it relies on `safe.bareRepository=explicit` (above): without it git
  would open a planted bare repository on the way up. The check finds the repository as git does: a `.git`
  folder git would not open (an empty `mkdir .git`) is passed by, a `commondir` is followed, and a
  `.git` file is read with git's exact rules (`gitdir: ../.git ` names `.git `, with the space).
  `mkdir` of a `.git` folder, and writes to `.git ` or `.git.`, are writes into `.git`. Known limit:
  any program the check doesn't read (python, node, tar, unzip...), at any time, can plant a
  repository; the OS sandbox is what confines the agent's own git.

### Git's programs and arguments

- Git options and subcommands that run a program: any option whose name has exec, pager, cmd,
  command, program, tool, editor, filter, template, upload-pack or receive-pack in it
  (`--open-files-in-pager`, `rebase --exec`, `--upload-pack`, `difftool --extcmd` ...), `rebase -x`,
  `grep -O`, `clone -u`, `ext::` remotes, `bisect run`, `submodule foreach`, `filter-branch`,
  `difftool`, `mergetool`, `daemon`, `instaweb`, `remote-ext`. `--no-pager`, `--filter` and
  `--diff-filter` are fine.
- A word after `git` that is not a git command (`git co ...`): an alias or a `git-<name>` program
  on PATH runs what Orchid cannot see. Run the git command it stands for.
- `git lfs`, except a narrow set. Its reads run (`env`, `ls-files`, `status`, `logs`, `version`,
  `pointer`, `track` with no pattern, `lock`, `locks`, `unlock`). `pull`, `fetch`, `checkout`,
  `track <pattern>` and `untrack` write the working tree or `.gitattributes`, so they are judged like
  `git checkout`: the paths `checkout` names, a local repository `pull` or `fetch` names, and
  `checkout --to <file>`; the orchestrator runs none of them in the main checkout. The rest
  (`install`, `uninstall`, `update`, `migrate`, `ext`, the hooks and filters git-lfs installs, and
  any subcommand Orchid does not know) is refused: they rewrite hooks, config or history.
- Git's arguments are read the way git reads them (one reader, src/authority/git-args.ts): a long
  option's unique prefix (`init --sepa=<dir>`, `clone --upload-p=...`), bundled short flags
  (`format-patch -qo <dir>`), attached values (`clone -ccore.fsmonitor=...`), `--x=v` and `--x v`,
  `--` and `--end-of-options`, and which options take a value in which subcommand (`--track` takes
  one in `remote add`, none in `worktree add`). A prefix that could be a watched option is read as
  it, and an option the reader does not know takes no value, so the next word is still judged.
  Git's own options (before the subcommand) are read by exact name, as git reads them:
  `--attr-source <tree>` takes a value, and an option git does not know is refused, since Orchid
  could no longer tell where the subcommand starts. Git applies every `-C` first and reads a
  relative `--git-dir` or `--work-tree` from the last one, and `--bare` makes the directory of that
  moment the repository; the check resolves them the same way.

### The main checkout and landing

- The orchestrator's git writing the main checkout's files at all: checkout, switch, restore,
  reset, merge, rebase, cherry-pick, revert, read-tree, stash, am, apply, pull, clean, rm, mv,
  update-index, checkout-index and `lfs pull|fetch|checkout|track|untrack` (their read-only forms, like `stash list` and `apply --check`,
  are fine). Its work lands through PRs, from a stream's worktree. The one exception brings the
  checkout up to date with landed work: `git merge --ff-only origin/<base>` and
  `git pull --ff-only origin <base>`, the base named (a bare pull follows main's upstream config).
- In the main checkout, changing what `git pull` follows there: `git branch -u`,
  `--set-upstream-to` or `--unset-upstream`, and `git config` writes to `branch.*.merge`,
  `branch.*.remote`, `remote.*.url`, `remote.*.fetch` and `url.*.insteadOf` (#89). This is a small
  early refusal, not the guarantee: [Where main really is](#where-main-really-is).
- A PR that changes a protected file landing without you: auto-land, `orchid stream merge` and
  `orchid stream pr` look at the branch's diff, and a change to `.claude/settings*.json`, the owner
  keys of orchid.config.json, the purpose, git's config, the ledger or any file under `.orchid/`
  outside `.orchid/plans/`, `.orchid/streams/`, `.orchid/skills/drafts/` and
  `.orchid/decisions/drafts/` asks you once per PR (again only if those changes differ), with the
  diff summary and Reject recommended. It lands only on your yes. Landing reads the diff against
  the forge's head of the base, not the local refs an agent can move. When Orchid can't tell what
  the branch changes (no base, no branch point, or git fails to list the files), the PR waits and
  says why, with no question. A branch's file names are judged as Windows and macOS would read
  them, whatever OS Orchid runs on, since you may check it out on either: a lower-case roadmap.md,
  .Claude/Settings.json and a settings.json with a trailing dot count as the protected files. A symlink or
  submodule link the branch puts at a folder a protected file could be in (`.claude`, `.orchid`,
  `.config/git`) waits for you too, since the file behind it is out of Orchid's sight.

## Where main really is

Agents can move the main repository's main, or its tracking ref `origin/main`, onto work that
never landed, and every git-side source of truth (main's upstream, the remote's URL, ls-remote,
refs/remotes) is something they can change ([#89](https://github.com/cascadingdynamo/orchid/issues/89)).
So Orchid asks the forge. It reads main's head from the forge's API, for the repository
orchid.config.json names. Off GitHub, the config must name the forge (`forge.kind`, `forge.host`);
one chosen by the remote URL is refused.

Before each of its own uses of main, Orchid checks that main and `origin/main` in the main
repository are each that head or behind it. Its uses of main are: starting a stream's place,
merging a stream's PR, bringing the main checkout up to date after a merge, cutting and tagging a
release. If the forge's commit is missing here it is fetched without writing any ref.
A commit Orchid can't get is reported as unknown, never guessed. When either ref holds commits the
forge's main doesn't:

- Orchid refuses that step and names the ref and the commits ahead.
- It won't land, merge, sync, release or start streams until the ref is reset to the forge's main,
  by you or by the orchestrator for its own state.
- It never moves local main or your work back, and it changes no files or config. Your own local
  commit on main blocks landing the same way and is never touched. (Its ordinary fetches of the
  base can put a poisoned `origin/main` back to the remote's, which loses nothing.)
- The daemon's land pass checks once and says it once, not once per waiting stream or release.

Every git Orchid runs ignores replace refs and grafts (`git replace --graft`, `.git/info/grafts`),
which could otherwise make unmerged work look like main's history. Syncing refuses a symbolic main
or `origin/main`. `github`, `forge`, `merge.base`, `merge.requirePr`, `merge.requiredChecks`, `release.remote` and
`release.branch` are owner keys of orchid.config.json, so a stream PR that changes them waits for
you. If the config names a
forge Orchid can't set up, new streams are refused rather than started from refs here.

The steps that pass use only the forge's commit: a new stream's place starts from it, the main
checkout fast-forwards to it, and a release is tagged only on a commit on it. The orchestrator's
own place starts from the head last verified, which the daemon checks before starting it.

Nothing checks main after each agent command: the check before each step is the boundary. With `merge.requirePr` off and a forge named, streams land on local main, so after a landing main
here is ahead of the forge's. Orchid then refuses new streams, syncing and releases until you push
main to the forge (`git push origin main`); the refusal says so and never suggests resetting main,
which would throw the landed work away. Without a forge there is nothing to ask, and a
stream starts from main here as before
([the decision](../decisions/2026-12-07-what-main-fast-forwards-from-stays-put.md)).

## What is detected and put back

Agents run as your Unix user, and a worker may run node, npm and python, which can do anything
your user can: write the ledger file, or edit the config, past every check above. Orchid cannot
stop that; it notices. The daemon applies your decisions itself and keeps a note of each one in
its own memory, with a ledger event (`authority.owner_applied`) naming the Discord interaction.
Every few seconds it compares your answers, Idle, the pause, spending freely, the purpose, the goals, events labelled as your
Discord decisions, and the owner keys of orchid.config.json with what it last saw. A change it did
not make is put back, logged as `authority.forgery_detected`, reported once in #alerts with what
changed and when, and Idle goes on so no new work starts. A gate that read a forged answer in the
seconds before it was put back may already have moved; the alert names it so you can look.

It watches actions as well as state, so changing a decision, acting on it and changing it back
between two checks is still seen:

- Every owner-only command the CLI lets through is recorded as an `owner.action` event before it
  acts. One the daemon did not run itself (from Discord) is forged: the tasks and streams it names
  go back to their status, a task it created out of the inbox goes back to the inbox, and what
  cannot be put back (a release, archived files, applied adoption drafts) is named in the alert
  with how to undo it. A merged or dropped stream is put back unless another live stream (or a
  `stream open` still making its place) now has its branch or its place (the same folder, or one its
  place lies inside). Then that stream keeps them, this one stays merged or dropped, and the same alert says so
  once, naming both streams and the branch or place: for example "x stays dropped because y now
  works on branch orchid/w. To bring x back, finish or drop y, then run `orchid stream update x
  --status open`." Nothing else stops a put-back: which branch the stream's own place has checked
  out (another, none while a rebase runs, or one git cannot read) does not, so a forged drop cannot
  be made to stick by changing that place.
- Every gate that first acts on one of your answers records `owner.answer_used`. An answer the
  daemon did not apply from Discord (and that was not there when it started) is forged, even if it
  was put back before the watch looked; the alert says what the question unblocked.
- Deleted ledger events (a gap in their ids), and `.claude/settings*.json` in the main checkout,
  which are put back whole.

Orchid's own writes to these files are not forgeries. Every writer of `.claude/settings*.json`
and orchid.config.json in Orchid (a skill turned off or on, a plugin disabled after an approved
retire, attribution, init, adopt) goes through one function, `writeProtected`
(src/authority/protected-write.ts), which notes the exact text in the daemon's memory; the watch
accepts that text and records `authority.protected_written`. When the main checkout's HEAD moves
to a commit on origin/<base> (landed work, whose protected changes waited for your yes), that
commit's protected files become the baseline, so fast-forwarding main is not a forgery and what is
put back afterwards is that tree's text.

This also catches you: if you edit the owner keys of orchid.config.json or Claude Code's settings
by hand while Orchid runs, they are put back. Stop Orchid first, or ask for the change in Discord.

## The check after an edit

The check before an edit predicts what Claude Code's Edit will do to a protected file, and a
prediction can be wrong (Edit with an empty `new_string` also removes the line break after the
match, which once let two allowed edits join a forged purpose marker). So the prediction is a first
filter, and the control is the file on disk (#317). Before an edit the hook lets through to a
protected file, Orchid keeps the file's text in the ledger; after the edit (the PostToolUse hook, for
Edit, Write, MultiEdit and NotebookEdit) it reads the file again. When the protected part changed (the
purpose, the owner's config keys, or a wholly protected file), the file goes back to the text kept
before the edit, the agent's version is saved under `.orchid/restored/`, the agent is told, and you
get an alert. With nothing kept (the hook before did not run), the reference is the file at the
checkout's HEAD, and for ROADMAP.md in the main checkout also the purpose you set. A wholly protected
file with no commit to go back to is reported, not put back (src/authority/after-edit.ts). An edit
of a protected file too big to keep a copy of (over 4 MB) is refused before it runs.

The check needs the post-tool-use hook for the edit tools. A project set up with an older Orchid may
lack it in `.claude/settings.json`: `orchid doctor` fails and names the missing hook, `orchid update`
says so, and `orchid init` adds it (keeping your own hooks). Orchid's plugin runs its copy of a hook
whenever the settings lack that group (src/hooks/hook-set.ts).

## At a glance

| What | Enforced (refused before it runs) | Detected and put back | The limit |
| --- | --- | --- | --- |
| Owner-only commands from an agent | Yes, by variables, and on Linux by process tree and service | `owner.action` events the daemon did not run | An agent that leaves the tree and the service (`systemd-run --user`, a double fork) and forges the lock is only detected |
| Your answers | Only you answer; gates read only your answers | Changed answers, and answers acted on that you never gave | A gate may act in the seconds before the check |
| Idle, purpose, goals, config owner keys, Claude Code settings | Agents' edits and shell writes | Any change the daemon did not make | Same window |
| A protected file an Edit changed past the check before it | The check before the edit | Read after every edit and put back, with an alert | Needs Orchid's hooks installed |
| Git running programs, or writing the main checkout | Options, subcommands and config keys above | | A program an agent may run (node, python) can run git itself |
| Protected files on a branch | Held for your yes before landing | | |
| The lock | | Put back within seconds, with an alert | |

## The limit, and the sandbox

The shell check is a first layer. It reads the command line an agent sends, and nothing that line
runs: a script it calls (`source ./env.sh`, `bash run.sh`, `npm test`) can set any variable or run
any git, and the check does not open it. Keeping what those scripts do in bounds is the OS
sandbox's job.

In sandboxed mode the command checks are a first filter. They may refuse more than the sandbox
would, never less, and a form whose grammar is irregular is refused whole rather than modelled.
Only in restricted mode are they the boundary. Claude Code's file tools (Read, Grep, Glob, Write, Edit)
are the exception: no OS sandbox covers them in any mode, so their path checks are the boundary
everywhere.
[Guarantees by mode](guarantees.md) lists what holds in each mode and what enforces it
([the decision](../decisions/2026-12-09-os-isolation-is-the-control.md)).

None of the checks above hold against an agent that sets out to get around them: it runs as you,
and the process checks rest on /proc and cgroups, which it can step out of. The operating system
sandbox ([issue #80](https://github.com/cascadingdynamo/orchid/issues/80)) closes most of that
gap: agents' shell commands cannot write the ledger, the lock or the main checkout, read your
logins, or reach sites past the project's package registry (none when Orchid finds no registry
for the project; `orchid doctor` then says how to set `allowedDomains` under `agentSandbox`).
Acting through the daemon (above) keeps every `orchid` command working inside it. In every mode,
deleting work and rewriting history ask you first, with an undo point. Where there is no sandbox (native Windows; WSL2 has one), Orchid starts
no agents unless you choose restricted mode, and says so on every start.
[The agent sandbox](sandbox.md) has what it covers and what it does not.

### On native Windows

Native Windows has no agent sandbox, so agents run in restricted mode: Orchid refuses tool calls
before they run, but nothing at the operating system level stops a program. The refusals above
still apply to agents' own tool calls, the reads of your logins and Orchid's folder included.
Orchid's private files (the secrets file, the dashboard's link file and setting) get an ACL for your account
alone, which keeps other accounts out. Agents run as you, so it does not stop them, nor any other
program running as you: such a program can read the link file. Native Windows is not the
recommended setup; run Orchid under WSL2, which has the sandbox. What is weaker there, row by row,
is in [Guarantees by mode](guarantees.md#native-windows-what-is-weaker-and-why).
