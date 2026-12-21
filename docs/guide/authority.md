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
confirm it, so the command refuses and prints what works: stop Orchid (Ctrl-C in its window; its
agents stop with it), run the command again, then start Orchid again with
`orchid supervise --no-discord` ([In the terminal](questions.md#in-the-terminal)).
With no supervisor running there are no agents, and your terminal acts as before.
`orchid plan brief <file>` is interactive and only works in your own terminal with Orchid
stopped. It records the answers you select through the same owner check as
`orchid question answer`. A file or piped input alone cannot answer the questions.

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

To sign in to the dashboard yourself, run `orchid dashboard --open` on this computer.
It can ask the running page for a private link when needed. Explicitly replacing an
unused link with `orchid dashboard --link` is an owner action recorded in the project.
While agents run here, that replacement needs confirmation in Discord. Neither command
prints the link ([Opening the dashboard](dashboard.md#opening-it)).

## Work an agent may start without you

Work an agent files goes to the inbox, and you promote it. Finishing work is the one exception
(#428), and it never extends the scope you approved. When one of Orchid's own PRs is stuck, the
stream's approved work lets `orchid next` add one fix task to that stream. The task covers only
that PR's open findings: changes requested by a reviewer with write access, or Orchid's own open
review warnings. Orchid sets everything the task says (its id, title, stream, branch, PR and the
approved task it completes), and nothing an agent passes in changes it. It can't name new work,
open a stream or branch, or change a plan. Each one is logged as `stream.finish_admitted` with the
stream and task that authorise it and who asked.

You decide the rest:
- change requests from anyone without write access;
- open review threads;
- your own no to a merge or to protected files;
- conflicts;
- a PR still stuck after 3 finish rounds (Orchid tells you once, at the last round).

Ids of the forms Orchid makes itself (`-finish-`, `-sync-`, `PRE-`, `REV-`) can't be filed or
proposed by anyone. An agent can change such a task's status but not what it says.

## Questions

An issue edit or comment can change what needs checking. Orchid tells the orchestrator to
read the issue and update the brief as needed. That notice, the issue text and the outcomes
in a worker's plan grant no permission to act on your behalf.

Only your answers count. An agent's `orchid question answer` is refused, the ledger records who
answered each question, and every gate reads only answers recorded as yours (answers from before
this was recorded count as none, and their gates ask again). An agent's question carries its own
name: `--agent` with one of Orchid's tags (`selfcheck:`, `closecheck:`, `plan:`, `landing:`,
`spec:`, `regression:`, `finding-test:`, `maintenance-poll:` and any other tag with a `:`) is refused. An agent's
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
`.orchid/run/`, `.orchid/staging/`, the mirrors, STATE.md), and the roadmap's purpose and
[release commitments](releases.md#release-commitments). The roadmap
is wherever the config's `roadmap` key puts it (docs/ROADMAP.md, say), and ROADMAP.md at the
top is protected too: the files Orchid reads as your direction and the files it protects come from
one list (`src/authority/owner-files.ts`, #343), so they can't name two different files. An
agent can't change the `roadmap` key. A roadmap you put outside the project is not on that list.
A folder the roadmap is in (docs for docs/ROADMAP.md) can't be moved, deleted or replaced by a
link or another folder from an agent's shell; change the files in it one by one.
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
release.remote/branch, what Orchid may spend (maxStreams, lanes, usage, allowApiBilling and
apiBudget), the models sessions run on (model and models), the generated paths a merge
rebuilds (generated), the roadmap path (roadmap) and the orchestrator's role note (roleNote), which are yours. The shell cannot show Orchid what a write leaves behind, so through the shell those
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
- Reading your logins and Orchid's own folder (the secrets file, shared preferences, the dashboard's link and
  running record, and its setting with the access key's hash):
  a Read, Glob or Grep call, or a Bash command that names such a path, in every mode. Orchid's
  folder counts wherever it is: `~/.config/orchid`, `$XDG_CONFIG_HOME/orchid` and
  `%APPDATA%\orchid`, and so does the secrets file where `ORCHID_ENV_FILE` puts it: with its
  folder when that is the file's own, else alone. The sandbox
  denies the same list ([The agent sandbox](sandbox.md)). A
  sandboxed command that fails on one of these paths is recorded in the ledger and posted to
  #alerts once per folder, across restarts; a skill's own scripts in `~/.claude` stay readable.
  How the list is matched is below ([How a command's paths are judged](#how-a-commands-paths-are-judged)).
- Secrets in an agent's command line are kept out of what you see and what the ledger stores: an
  alert (Discord, the terminal, `supervise.log`), a question that quotes the command (Discord, the
  dashboard, `orchid status`) and every ledger event with a command in it show `[redacted]` for an
  `Authorization`/`Bearer`/`Basic` value, a `token=`, `password=`, `secret=` or `api_key=` value (in
  a query string, a flag or a `VAR=` assignment), a URL's password (`user:pass@`) and a known key
  (`ghp_`, `github_pat_`, `sk-`, `xoxb-`, `AKIA`...). A variable's name (`$TOKEN`) and a flag such as
  `--token-file` stay as written. What is refused, and what the agent is told, does not change.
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

### How a command's paths are judged

How the list of your logins and Orchid's folder is matched against what an agent names (#226).

#### How paths are matched

- Each path is matched both as listed and where it really leads, so a protected folder that
  is a symlink hides the folder it leads to. Letter case doesn't count on Windows and macOS.
- A Grep or Glob whose search folder holds a protected path (`~`, `~/.local/state`) is refused.
  So is a Glob pattern that may reach one, judged by its part before the first wildcard (`/**`
  reaches all of them) and by what it matches on disk, as for a command below. Glob lists
  names and follows no link, so its `**` is judged by the part before it only. Searches inside
  the worktree are not affected.

#### Wildcards, quotes and braces

- A wildcard word in a command is judged two ways. By what comes before the first wildcard:
  `cat ~/.ssh/id_*`, `cat ~/.git-credential?` and `cat ~/.*` are refused, while `ls ~/notes*`
  is not, since no protected name starts with `notes`. And, when bash expands it (it is not
  quoted), by every path it matches on disk, each judged where it really leads: in a worktree
  with a link `in/netrclink` to `~/.netrc`, `cat in/*`, `cat i?/netrclink` and `grep x in/*`
  are refused, and `cat *.md` is not. A match that is a folder is judged by everything under it
  for a program that prints contents (`grep x in/*` when that folder holds a link to `~/.ssh`).
  The word as written is judged too, since bash keeps a word that matches nothing. A word
  that matches more than 512 paths, needs more than 256 folders read, or meets a folder Orchid
  cannot read is refused with its own reason ("name the folder or use the Grep/Glob tool"),
  not as a credential, unless its part before the first wildcard already reaches one.
- Matching is wider than bash's, never narrower: `*` also matches names starting with a dot;
  `**` matches any depth of real folders as well as one name; letters match in either case on
  every OS, as with nocaseglob (`cat in/NETRCLIN?`); a component that starts with a dot also
  matches `.` and `..` (as bash 5.1 and earlier, or with globskipdots off, read
  `src/.?/.?/.netrc`; a leading bracket never matches them in bash); and any bracket (`[[:alpha:]]`, `[[=n=]]`, `[z-a]`, `[]n]`)
  matches any text up to the last `]` of its name, so no reading of a bracket is narrower and
  none can make the check fail. Any unquoted `[` with a `]` after it makes a word a wildcard,
  whatever lies between (`in/['n ']etrclink`).
- What a word quotes or escapes is literal: `cat 'e/[n]etrc'`, `cat e/\*star` and `cat
  "e/{x}"` name those files, each judged where it really leads, and in `e/'[n]'*` only the `*`
  is a wildcard. A path the Read, Grep or Glob tool is given is literal the same way, and so is
  the folder a command runs in: a worktree named `w[1]` is that folder. A quoted leading `~`
  is judged both as a folder named `~` and as your home folder, since some programs expand it
  themselves.
- Braces are expanded as bash does, before `~`, and each alternative is judged:
  `cat {,~/.ssh/}id_rsa` is refused. So is a word with more than 64 alternatives, and a Glob
  pattern is judged the same way. `~name` is that user's home folder; when Orchid cannot look
  it up, the word is refused.

#### Where a command runs

- Every word of a command is a path from the folder it runs in, `cd` followed: `cd ~ && cat
  .netrc` and `cd ~/.docker && jq . config.json` are refused like `cat ~/.netrc`. So is an
  option's value, after `=` or attached (`grep -f../../.netrc`). Not grep's or rg's pattern:
  their first operand, unless a pattern came with `-e` or the patterns with `-f`, and every `-e`
  value (`grep -rn '~/' src` runs). When grep or rg is given an option Orchid does not list,
  every word counts as a path. After a `cd` Orchid cannot follow (in a `case` arm, to a
  wildcard), a relative path may be anywhere, and is refused. `cd` is read as bash's default
  `cd -L`, where `..` drops the name before it as text: `cd in/sshlink/..` is `in`, wherever
  the link `in/sshlink` leads. Where that and the folder the links lead to differ, the folder
  counts as one Orchid cannot follow (`cd in/sshlink/.. && cat netrclink` is refused), since a
  shell with `set -P` reads it the other way.
- The folder a command runs in is known only when every way of reaching it ran the same `cd`s. A
  `cd` that fails leaves the shell where it was, and only what is joined to it by `&&` is
  skipped. So after a `;`, `||` or line break that follows a `cd`, the folder counts as one Orchid
  cannot follow: `cd nonexist; cat ../../.netrc` and `cd src; cat x` are refused, `cd src && cat
  x` runs. So does a `cd` that may not run at all: after `||` (`true || cd src && cat x` skips the
  cd), negated by `!`, in an `if`, `while` or `until` condition or body, in a loop (which may run
  it again from where it left off), after `eval` or `source`, and after a function definition,
  `trap`, `alias` or `enable`, which change what a later command does. The refusal says Orchid cannot
  tell which folder the command runs in, and suggests joining the cd with `&&`. `cd`'s options are
  read up to `--`; `cd` with no folder, or only `--`, is your home folder (`cd --; cat .netrc` is refused).
- CDPATH sends a bare folder name (`cd src`, not `./src`, `../src` or `/x`) to any folder it lists.
  Orchid starts every session with CDPATH removed, restricted ones too (a test checks every place
  that starts one), and Claude Code's shell snapshot does not export it, so `cd src` is the folder
  `src` in every mode. In a command that names CDPATH, a bare name counts as a folder Orchid
  cannot follow ([Configured readers refuse irregular forms](../decisions/2026-12-08-configured-readers-refuse-irregular-forms.md)).
  POSIXLY_CORRECT is removed the same way: it makes GNU grep read `grep foo a.md -e ~/.netrc`'s
  ~/.netrc as a file. `orchid doctor` warns when your shell makes `cd` a function or an alias (zoxide, rvm).
- A word is judged by what bash may make of it (src/shell/glob.ts `mayStartWith`): `*`, `?x`,
  `[@]x` and `{@x,y}` may all become `@x`, which bsdtar reads as an archive, so in a tar command
  they are refused with the advice to write `./*` instead of `*`. A word that may become an option
  (`*` with a file named `-R` there) is refused for every program whose options Orchid reads (tar,
  cp, rsync, grep, find, sort, git ...), with the same advice; `cat *.md` still runs.
- A word bash may rewrite may stand only where a file name does (round 12). Where a read-only
  program reads an option's value, its script or program (sed, jq) or a pattern (grep, rg), a glob
  is refused: in a folder holding `1` and `1eid`, `sed -l 1* p ./a.md` would run `1eid` as its
  script. Write values and scripts out in quotes, and file names last, after `--`, as `./*`:
  `jq . -- ./*.json` and `sed -n 1p ./*.md` run. A written word is judged as every protected file
  it may name, so `cp a.ts R*` is refused as `cp a.ts ROADMAP.md` is, and `rm ./*.ts` runs.
- The PreToolUse hook and the permission callback judge writes with the same function (round 13),
  since the hook is the only check when a settings rule allows a command. A copy, move or link into
  a folder is judged as the file that lands there (`cp settings.json .claude/` is
  `.claude/settings.json`; `cp -T` writes the target itself), with `-t.claude`, `--target=` and
  `--target-dir=` read as getopt reads them. A folder's contents copied into one that holds
  protected files (`cp -r src/. ./`) are refused. dd's operands may not hold a glob or braces, and
  sed's `w`, `W` and `s///w` files are judged; `sed -f` is refused. A write from a folder Orchid
  can't place (`cd .c* && echo x > settings.json`) is refused, as is a line Orchid can't read
  (`echo x > @(R)OADMAP.md`); extglobs count as globs. After a literal `--` no word is an option.
- One table (src/authority/writes.ts, round 14) says which words each program writes, for the hook
  and the permission callback both: the copiers, dd, sed, tee, sort -o, uniq's output, find's
  -fprint and -exec command, tree -o, tar and bsdtar -f when they create, zip's archive, xxd and
  patch. A copy to a name that is no folder writes that name alone, so `cp ROADMAP.md
  ROADMAP.md.bak` runs; into a folder it writes `<folder>/<name>` for each source. rsync -R and
  --files-from land each source's path after its last `/./` under the target, and rsync's long
  options may be abbreviated. The roadmap and orchid.config.json are protected only where the
  config puts them in the checkout or a place (round 16, #343): another ROADMAP.md in a subfolder
  is the project's own file.
- The disk is read only where no other command on the same line may change it first (round 15,
  src/authority/line-disk.ts). Where one may, a glob is judged by its pattern, a target both as
  its name and as a folder, a path as written as well as where its links lead, and a write
  through a link the line itself makes (`ln -s .claude y && cp settings.json y`) is refused. A
  read through one is judged where it leads when ln's target is written out (`ln -s dist d && ls
  d`). mkdir and touch only make names, and a move or copy of plain files makes no link, so
  `mkdir -p x && mv a.md x/` and `mv a.md b.md && cp b.md c.md` run. A refusal that holds only
  because of another command says so first and names it: run the command on a line of its own.
- A write to any path under /proc, /dev/fd (but /dev/fd/1 and 2) or /dev/stdin is refused
  outright (round 16): /proc/self/cwd and its kin lead to wherever the process that opens them
  is, so Orchid never judges what follows them. A read through one of those links is refused
  with that reason.
- An unquoted `$"..."` (a translated string) and a `$` before a line break are expansions,
  refused like `$HOME`: bash fills in their text when it runs.
- An option that moves a program to another folder moves its relative words too: git's `-C`
  (each from the last), `--work-tree` and `--git-dir`, make's and tar's `-C`/`--directory`
  (and bsdtar's `--cd`),
  npm's `--prefix`/`-C`, pnpm's `-C`/`--dir`, yarn's `--cwd` and go's `-C`. Each relative word
  is judged from where the command runs and from each such folder, so `git -C src diff
  ../../../.netrc /dev/null` is refused. Each program's options are read by one reader with its
  own table of the options that take a value (src/shell/options.ts): `tar -xCf d` moves tar to
  `f`, tar's old style (`tar cfC o.tar d`) is read, and so is `make -kC d`. When the folder is a
  variable or wildcard, or the reader is not sure of the option or its value (a letter the table
  does not list before it, an abbreviation of more than one option), every relative word is refused.

#### Programs that read whole folders

- A program that reads whole folders (grep, rg, find, diff -r, du, ls -R, and for a
  configured list tar, tree, cp -r, rsync -r, zip -r; git with `--no-index`, `--untracked` or
  `--no-exclude-standard`, git grep, diff and blame, and any git command with `--work-tree`,
  which reads the files of that folder that carry the names its repository tracks) has each folder it is
  given, and the folder it runs in (git's `-C` and `--work-tree` folders too), judged like a Grep
  search folder: `grep token ~`, `diff -r ~/.config x`, `rg token ~/.config` and `git
  --work-tree=../.. grep --untracked -h . -- :/` are refused, `grep -rn foo src` is not. grep
  always counts: in Claude Code's Bash tool it is ugrep, which reads a folder it is given
  without `-r` and recurses on `-NUM` and with no file. A folder given to a program that prints
  the files in it (grep, diff, cat ...) is judged the same way, recursive or not: `diff ~ x`.
  Every read-only program declares whether it recurses and what it reads of a folder
  (src/supervisor/readonly.ts). Options are matched as GNU reads them, abbreviations included.
- No reader follows a link out of the folder it was given. The options that follow every link
  (`grep -R`/`-S`, `rg -L`, `find -L`/`-follow`, `ls -L`, `du -L`) are refused, and when a
  configured list runs one with them, its folders count as reaching anywhere. ugrep, bfs, rg,
  GNU grep -r, find, du and ls follow no link they find by default (Orchid's tests run Claude
  Code's own ugrep and bfs to check); a link named in the command is judged where it leads.
  GNU diff follows the links in a folder it compares unless `--no-dereference`, so a folder
  given to diff without it is refused, and the refusal says to add `--no-dereference`. The
  programs a configured list may run say the same, each checked by running it, their options
  read by the shared reader: zip follows links unless `-y` is surely given and `-k`/`--DOS-names`
  is not (`zip -r -n -y` gives `-y` to `-n`, and nothing after a `-i`/`-x` list is sure); tar
  with `-h`/`--dereference` (bsdtar `-L`, `-h` or `-W dereference`), old style included (`tar
  chf`, `bsdtar cLf`); cp with `-L`/`--dereference`, or `-r`, which macOS and FreeBSD cp read as
  `-RL` (the refusal says to use `cp -R` or `-a`, which copy a link as a link everywhere); rsync with `-L`, `-k`, `-K` or
  `--copy-*links`; tree with `-l`. One that reads the names of what it reads from a list (zip
  `-@`, tar `-T`/`--files-from`, rsync `--files-from`, tree `--fromfile`/`--fromtabfile`) is
  refused, since Orchid does not see the list. bsdtar reads a word that starts with `@` as an
  archive, and an archive may be an mtree spec whose entries name files to read, so any such word
  in a tar or bsdtar command is refused, wherever it stands. The refusal says such a command may
  reach anything, including your logins, not that it found one. Extracting, listing or adding to
  an archive with `tar` or `bsdtar` (its x, t, r and u modes: `tar -xzf a.tgz`, `tar -tvf a.tgz`)
  asks you first: on macOS and Windows, tar can treat a crafted archive as a list of files to copy,
  from anywhere on your computer. git diff shows a link as the path it holds. The
  Grep tool runs rg with `--no-follow`.
- `tar` is GNU tar on most Linux systems and bsdtar on macOS and Windows, and Orchid cannot see
  which runs. So `tar` is read both ways: an option passes only when both allow it, and a
  link-follow or a list of names counts when either finds one (`tar -cLf` follows links as
  bsdtar). `gtar` is read as GNU tar and `bsdtar` as bsdtar, so where GNU tar is installed as
  `gtar`, `gtar -xzf a.tgz` runs without asking.
- Where a program may stop reading options at the first operand, every later word is read both as
  an option and as an operand: bsdtar always stops there (`bsdtar -cf o.tar src -X @a.md` reads
  the archive `@a.md`), BSD cp and macOS's rsync do, and GNU cp and rsync do when POSIXLY_CORRECT
  is set. GNU tar, zip and tree read an option wherever it stands. tar's first word without a dash
  must be letters only (`tar czfh:o.tgz` is refused).
- zip, tar, gtar, bsdtar, cp, rsync and tree are read by an allowlist of their options
  (src/shell/options.ts): the ones Orchid understands and has judged, or knows how to judge (the
  link-following ones above; a value that names a file, such as `tar -X` or `rsync
  --exclude-from`, judged as that file; bsdtar's `-W name=value` as `--name=value`). Any other
  option, or one the reader cannot place, is not auto-allowed: refused, and asked about in
  restricted mode with Deny recommended. No option that makes the program start another program
  named by its arguments, a file, a variable or a shell is ever on a list: `rsync
  -e`/`--rsync-path`, `tar -I`/`--to-command`/`--checkpoint-action`, `zip -T`/`--test` (it runs
  unzip through the shell with the archive's name in it) and `-TT`, and a remote archive or copy
  (`tar -f host:x`, which starts rsh; `rsync host:x`, which starts ssh). The compressor tar starts
  for `-z`, `-j`, `-J` and the like is the one exception: its name and arguments are tar's own,
  found on the agent's PATH. `orchid doctor` warns when that PATH has a relative entry such as `.`. Refused too
  are the options that read a
  named file in every folder (`rsync -F`/`--cvs-exclude`, `tree --info`/`--gitignore`, tar's
  `--exclude-vcs-ignores`), that re-read the files an archive names (zip `-f`, `-u`, `-FS`),
  and that delete (`zip -m`, `tar --remove-files`, `--remove-source-files`). An rsync filter rule (`-f`, `--filter`) passes only as an exclude,
  include, hide, show, protect, risk or clear rule: a merge rule (`merge FILE`, `. FILE`) may
  merge files Orchid does not see, and a dir-merge rule (`: NAME`) reads a file in every folder.
  rsync's `-f=rule` is judged both as `=rule` and as `rule`, since rsync drops the `=`. A tree
  bundle with letters after a letter that takes a value (`tree -Il x`, which tree reads as `-I x
  -l`) is refused, except `-L2`. git is read by its own rules (below).
- A long or device path in a command (`\\?\C:\Users\me\.ssh\id_rsa`) is judged as its drive path;
  its `?` is not a wildcard.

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
  `<base>` is the resolved base branch, kept in `.orchid/base-branch.json` once found, so an
  `origin/HEAD` an agent points elsewhere later does not change which branch this allows.
- In the main checkout, changing what `git pull` follows there: `git branch -u`,
  `--set-upstream-to` or `--unset-upstream`, and `git config` writes to `branch.*.merge`,
  `branch.*.remote`, `remote.*.url`, `remote.*.fetch` and `url.*.insteadOf` (#89). This is a small
  early refusal, not the guarantee: [Where main really is](#where-main-really-is).
- A PR that changes a protected file landing without you: auto-land, `orchid stream merge` and
  `orchid stream pr` look at the branch's diff, and a change to `.claude/settings*.json`, the owner
  keys of orchid.config.json, the roadmap's purpose or release commitments, git's config,
  the ledger or any file under `.orchid/`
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
Every few seconds it compares your answers, Idle, the pause, spending freely, the hosts agents may reach, the purpose, the goals,
your applied answers about the intent (the purpose, the next release, what is out of scope),
your [standing project preferences](direction.md#standing-preferences), events labelled as your
Discord decisions, and the owner keys of orchid.config.json with what it last saw. A change it did
not make is put back, logged as `authority.forgery_detected`, reported once in #alerts (in the
terminal without Discord) with what changed and when, and Idle goes on so no new work starts. A
put-back purpose or out-of-scope answer takes its section of ROADMAP.md back with it, so the file
and the ledger agree. A put-back answer about the intent is not lost: Orchid's own pass applies
your real answer to that question within a minute. The same holds for the first plan: a goal or task
marked accepted or dropped that Orchid did not settle itself goes back to waiting on you, and your
real answer applies once; a task you accept while its goal still waits on you waits with it
instead of being dropped. A goal you dropped with `orchid goal drop` may be proposed again;
that new proposal is not taken for forged. The alert ends with what to do if it was you: from Discord with
Discord, otherwise stop Orchid, do it again in your terminal, run `orchid idle off` and start Orchid
again. A gate that read a forged answer in the seconds before it was put back may already have
moved; the alert names it so you can look.

Your decisions about the purpose, the goals and the first plan become owner decisions only in
Orchid's own approvals pass (every minute, in the daemon's process) or in your own terminal with
Orchid stopped. `orchid plan apply` from an agent, or from a terminal while Orchid runs agents,
applies nothing and says Orchid will apply your answers on its next pass. Answers you give with Orchid
stopped are part of what Orchid starts from, never taken for forged; an answer Orchid stopped
part-way through applying is applied once on its next start.

It watches actions as well as state, so changing a decision, acting on it and changing it back
between two checks is still seen:

- Every owner-only command the CLI lets through is recorded as an `owner.action` event before it
  acts. One the daemon did not run itself (from Discord) is forged: the tasks and streams it names
  go back to their status, a task it created out of the inbox goes back to the inbox, and what
  cannot be put back (a release, archived files, applied adoption drafts) is named in the alert
  with how to undo it. A merged or dropped stream is put back unless another live stream (or a
  `stream open` still making its place) now has its branch or its place (the same folder, one its place
  lies inside, or one that holds its place). Then that stream keeps them, this one stays merged or dropped, and the same alert says so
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
purpose or release commitments, the owner's config keys, or a wholly protected file), the file goes back to the text kept
before the edit, the agent's version is saved under `.orchid/restored/`, the agent is told, and you
get an alert. With nothing kept (the hook before did not run), the reference is the file at the
checkout's HEAD, and for ROADMAP.md in the main checkout also the purpose you set. A wholly protected
file with no commit to go back to is reported, not put back (src/authority/after-edit.ts). An edit
of a protected file too big to keep a copy of (over 4 MB) is refused before it runs.

The check needs the post-tool-use hook for the edit tools. A project set up with an older Orchid may
lack it in `.claude/settings.json`: `orchid doctor` fails and names the missing hook, `orchid update`
says so (except in Orchid's own install), and `orchid init` adds it (keeping your own hooks). Orchid's plugin runs its copy of a hook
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
logins, or reach sites past the project's package registry and the hosts you allowed
([network](sandbox.md#the-operating-system-sandbox)).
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
