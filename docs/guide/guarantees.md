---
description: What Orchid guarantees about agents in each operating mode, as testable statements. Covers sandboxed on Linux, WSL2 and macOS, restricted mode (native Windows, or agentSandbox.required false) and the daemon's own trusted operations. Each row gives what enforces it (the kernel sandbox, a hook or permission check, or an owner prompt), its known limits, and what tests it today. Native Windows' weaker rows are explained. The hardening label names a row here.
---
# Guarantees by mode

This page lists what Orchid promises about agents, mode by mode. Each promise is a statement a
test can check. The [decision](../decisions/2026-12-09-os-isolation-is-the-control.md) explains
the approach: the OS sandbox is the control, and Orchid's command checks are a first filter. The
command checks are the boundary only in restricted mode.

v1 needs every row below to hold in every mode it names. An issue may be labelled `hardening`
only with a comment that names the row it doesn't break and why (ROADMAP.md).

## The modes

| Mode | When | What stands between an agent and your files |
| --- | --- | --- |
| **Linux** | Linux with `bwrap` and `socat` | The kernel, through bubblewrap (mount, PID and network namespaces). Orchid's checks run first, as a filter. |
| **WSL2** | Orchid and Claude Code inside WSL2, with the project on WSL's own disk | The same as Linux: Orchid sees `platform` as `linux` and builds the same plan. |
| **macOS** | macOS | The kernel, through Seatbelt profiles. Orchid's checks run first, as a filter. |
| **Restricted** | `agentSandbox.required: false` where the sandbox isn't available: native Windows, or Linux without `bwrap` or `socat` | Only Orchid's checks, and your yes. Nothing at the OS level stops a program once it runs. |
| **Daemon** | Orchid's own process (`orchid supervise`), acting for agents | Orchid's code and its guard tests. The daemon runs as you, without a sandbox, by design. |

"Enforced by" in the rows below takes one of three values:

- **kernel**: the OS sandbox refuses it, whatever the command says;
- **check**: the permission callback (`decidePermission`, src/supervisor/permissions.ts) or the
  PreToolUse hook refuses it before it runs, by reading the tool call or command text;
- **owner**: it runs only after you answer yes to a question.

Every claim here was checked against the code on main on 2026-12-09. A claim that wasn't run on a
real system says so, with "(not verified)".

## C. Credentials can't be read

The credential list is `credentialPaths()` in src/authority/sandbox.ts. It holds your logins (ssh,
gpg, cloud CLIs, gh/glab/tea, git credentials, `.netrc`, `.npmrc`, `.pypirc`, .yarnrc.yml,
cargo, keyrings, `pass`, Claude Code's credentials and `~/.claude.json`). It also holds Orchid's
private folder, the secrets file, Orchid's machine state and the account and job databases. In
sandboxed mode the read-deny list adds `~/.claude`, the daemon's mirrors, `.orchid/staging`, your
other projects' folder and `agentSandbox.extraDenyRead`.

| Mode | Guarantee | Enforced by | Known limits |
| --- | --- | --- | --- |
| Linux | A shell command can't read the content of any path on the read-deny list. A hidden folder appears empty, and a hidden file reads as empty. | kernel (`filesystem.denyRead`) | The list is fixed when the sandbox starts. A denied path that doesn't exist at start and is created later can be read. So can a denied file replaced by a rename ([#328](https://github.com/cascadingdynamo/orchid/issues/328), measured with sandbox-runtime 0.0.83). The single-file entries are exposed this way. A custom `CLAUDE_CONFIG_DIR` isn't hidden ([#298](https://github.com/cascadingdynamo/orchid/issues/298)). A credential stored anywhere else (a token in a project file, another tool's folder) is hidden only if `extraDenyRead` names it. |
| WSL2 | As Linux. | kernel | As Linux. Also, the Windows drives under `/mnt/<drive>` aren't on the list, so Windows-side logins such as `/mnt/c/Users/<you>/.ssh` aren't hidden unless `extraDenyRead` names them (not verified). It also isn't known whether a sandboxed command can start a Windows program through WSL interop, which would run outside bubblewrap (not verified). There's no WSL2 run in CI. |
| macOS | As Linux. | kernel (Seatbelt path rules) | Seatbelt matches the path when a file is opened, so #328's "created later" gap isn't expected here (not verified: no macOS run reads a denied credential path). `CLAUDE_CONFIG_DIR` as on Linux. |
| Restricted | A command that names a credential path, as a word or a redirect target, is refused before it runs. This is the same in every mode. | check (`pathInCommand` with `credentialPath`) | Only names written on the command line are seen. The check can't see a name that a program computes, or reads from a file. On main before #230, `sort`, `wc` and `du --files0-from=<list>` and `grep -R` through a planted link run without asking (the decision was probed on main on 2026-12-09; #230 refuses them). Any command you approve, and any `agentSandbox.restricted.allow` entry, can read whatever your user can ([#365](https://github.com/cascadingdynamo/orchid/issues/365), [#376](https://github.com/cascadingdynamo/orchid/issues/376)). The check reads the disk before the command runs ([#280](https://github.com/cascadingdynamo/orchid/issues/280)). On native Windows, credential files in Windows-only places aren't on the list, such as a tool's login under `%APPDATA%` (gh keeps its own in `%APPDATA%\GitHub CLI`). So `cat` on them would run without asking (not verified on Windows). Windows' Credential Manager is reached only through a program off the short list, so that asks. |
| Daemon | No agent session starts with Orchid's secret variables: the Discord token and webhook, the ntfy URL, the GitHub login variables, and API keys unless `allowApiBilling` is on. | code: one builder, `sessionEnv` (src/supervisor/session-env.ts) | The daemon itself reads the secrets file and your logins, by design. Claude Code reads its own login outside the sandbox. |

Tested today: the plan's lists are unit-tested (test/authority/sandbox-plan.test.ts). No test in
CI reads a denied credential path from inside a real sandbox.
`scripts/sandbox-real-run.ts` does (`ls ~/.ssh`), but it needs a Claude login and isn't run in
CI. The restricted check has unit tests.

## P. Protected files can't be written

The protected files are the list in src/authority/paths.ts: orchid.config.json (your keys),
`.claude/settings*.json` anywhere, the purpose section of ROADMAP.md, `.git`, `~/.gitconfig`, and
the daemon's state under `.orchid/`. Claude Code's session files (`.claude/`, .mcp.json,
`CLAUDE.md`, `CLAUDE.local.md`) are protected where a session reads them.

| Mode | Guarantee | Enforced by | Known limits |
| --- | --- | --- | --- |
| Linux, WSL2, macOS | A shell command can't write any of these: the main checkout (`.git` and `.orchid/` included), other agents' places, the orchestrator's session files, or the two owner files Orchid copies into a worker's place (`.claude/settings.local.json`, `CLAUDE.local.md`). | kernel (`filesystem.denyWrite`, which wins over `allowWrite` and `extraWrite`) | In an agent's **own** place, the project's tracked files (ROADMAP.md, orchid.config.json, `.claude/settings.json`) can be written by the kernel's rules. The guarantee there is the next row. |
| Linux, WSL2, macOS | A change to a protected file on an agent's branch doesn't land on main without your yes. | check, done by the daemon on git trees, not on commands (the landing hold in src/streams/land.ts) | A worker's session reads its own place's `.claude/settings.json`, so a worker can change its own session's settings ([#186](https://github.com/cascadingdynamo/orchid/issues/186)). The configured roadmap path isn't protected unless it is the top-level `ROADMAP.md` ([#343](https://github.com/cascadingdynamo/orchid/issues/343)). .mcp.json, `.claude/agents` and `.claude/commands` aren't on the list ([#327](https://github.com/cascadingdynamo/orchid/issues/327)). A protected path reached through a symlinked ancestor escapes the edit check ([#326](https://github.com/cascadingdynamo/orchid/issues/326); #308 fixed the landing side). |
| All modes (file tools) | A Write, Edit, MultiEdit or NotebookEdit call is refused when its target is a protected file or outside the agent's place. A protected part changed past that check is put back after the edit, with an alert. | check (`editProblem`, `writeDeniedPath`; the PostToolUse check after an edit). Claude Code runs its file tools outside the Bash sandbox, so the kernel doesn't stand behind this line in any mode. | A protected path reached through a symlinked ancestor isn't caught ([#326](https://github.com/cascadingdynamo/orchid/issues/326)). The check after an edit needs Orchid's hooks installed. |
| Restricted | The file-tools line above, and: a shell command never writes outside the agent's place or the temp folder, even after a yes. | check (`restrictedTier`'s "never" tier) | The "never" tier knows only redirects and the programs `cp`, `mv`, `install`, `ln`, `rsync`, `tee`, `touch`, `mkdir`, `dd` and `truncate`. Any other program you approve can write anywhere your user can. Inside the place, a name-building writer such as csplit asks, so you see it ([#342](https://github.com/cascadingdynamo/orchid/issues/342)). |
| Daemon | When you start a write of a protected file, the daemon writes it through one helper that never follows a link. | code ([the decision](../decisions/2026-12-09-the-daemon-never-acts-through-what-agents-control.md)) | None known. |

Tested today: test/supervisor/workers-sandbox.test.ts runs a worker's plan in the real sandbox
(sandbox-runtime, on Linux and macOS CI). It checks that the worker can't write the main
checkout, `.orchid`, the orchestrator's place, another worker's clone or the copied owner files.
The landing hold and the edit checks have unit tests.

## S. Orchid's state can't be written

Orchid's state means: its private folder (`~/.config/orchid`, `$XDG_CONFIG_HOME/orchid`,
`%APPDATA%\orchid`, and the folder the running Orchid recorded), the secrets file, its machine
state (`~/.local/state/orchid` and its kin), the app-menu folder, and the project's `.orchid/`
(the ledger, the lock, `.orchid/backup.git`, the mirrors, `.orchid/run/` and `.orchid/staging/`).

| Mode | Guarantee | Enforced by | Known limits |
| --- | --- | --- | --- |
| Linux, WSL2, macOS | A shell command can't write any of these. `extraWrite` can't open them up. | kernel (`writeDeniedPaths()` and the main checkout on `denyWrite`) | `ORCHID_ACCOUNT_DB` and `ORCHID_JOBS_DB` outside the state folder are denied as files, and SQLite recreates their `-wal` and `-shm` files ([#328](https://github.com/cascadingdynamo/orchid/issues/328)). |
| All modes (file tools) | A Write or Edit call into any of these is refused. | check (`writeDeniedPath`, `editProblem` for `.orchid/`). There is no kernel behind the file tools in any mode. | Judged by name, with links resolved. |
| Restricted | The file-tools line above, and: a command that names one of these paths is refused. A shell write outside the agent's place is refused (as in row P). | check | Any command you approve can write here. On native Windows, Orchid's private files get an ACL for your account alone, which keeps other accounts out but not a program running as you. If the lock or `.orchid/supervisor.json` is changed, Orchid puts it back within seconds and alerts you. That is detection, not prevention. |
| Daemon | Only the daemon writes these. | n/a | n/a |

Tested today: the same real-sandbox test covers `.orchid` for workers. The private and machine
state folders are checked only in the plan's unit tests.

## K. Agents reach only their own daemon socket

| Mode | Guarantee | Enforced by | Known limits |
| --- | --- | --- | --- |
| Linux, WSL2 | Under `orchid supervise`, a worker can connect to its own socket. It can't connect to the shared `agent.sock` or to another worker's socket. Host sockets that reach past the sandbox are hidden: the session and system bus, Docker, containerd, Podman, systemd's private socket, the ssh-agent folder, X11 and `/run/user/<uid>`. | kernel (`.orchid/run` on `denyRead`, with only the session's own socket on `allowRead`; `socketDenies()`) | On Linux the sandbox can't allow one Unix socket by path, so every socket not hidden by a read-deny is reachable. Without `orchid supervise`, workers are subagents in one session and share its socket. |
| macOS | As above. | kernel (Seatbelt; `allowUnixSockets` lists only the session's socket) | Without `orchid supervise`, as above. |
| Restricted | None at the OS level. A worker can call the daemon on the shared socket, which is bound to the orchestrator's session, and so act as the orchestrator. It can also read another session's environment, key included. Native Windows' named pipes aren't a boundary either. | none | This is a known weaker row. Orchid's checks on file tools and commands are all that stand in the way. |
| Daemon | A call acts as the session its socket is bound to, whatever role or agent it names. | code (identity from Orchid's records) | n/a |

Tested today: test/supervisor/workers-sandbox.test.ts, in the real sandbox on Linux and macOS
CI. It checks that a worker reaches its own socket and not another worker's or the shared one.

## N. Network allowlist

| Mode | Guarantee | Enforced by | Known limits |
| --- | --- | --- | --- |
| Linux, WSL2, macOS | A shell command reaches only the hosts in `allowedDomains`. The default is the registries the project's lockfiles name, or none. It can't bind a local port. | kernel (network namespace and Claude Code's sandbox proxy; `strictAllowlist: true`, `allowLocalBinding: false`) | The proxy decides by the host name a program asks for, so domain fronting behind an allowed CDN name gets through. Unix sockets are covered by row K. |
| Restricted | None at the OS level. Commands that reach the network (curl, wget, ssh, git fetch/pull/push/clone, npm view/publish and the like) ask, recommending Deny. | owner | Any program you approve can connect anywhere. No program on the short list (row L) reaches the network by design. |
| Daemon | The daemon talks to the forge and Discord with your login. | n/a | n/a |

Tested today: only `scripts/sandbox-real-run.ts` (`curl example.com` must fail), which isn't run
in CI. The real-sandbox test in CI passes an empty domain list and doesn't probe the network.

## T. Read, Grep and Glob tools

Claude Code runs its file tools in its own process, outside the Bash sandbox, in every mode. So
this row, and the file-tools lines of rows P and S, are enforced by checks in every mode, and those
checks must be exact.

| Mode | Guarantee | Enforced by | Known limits |
| --- | --- | --- | --- |
| All modes | A Read, Grep, Glob, LS or NotebookRead call is refused when the path it names is on the credential list (row C) or under it, with links resolved. The same goes for `/proc` and any process folder in it. | check (`decidePermission` and the PreToolUse hook, from the shared `READ_TOOLS` set) | On main the path named is judged, not what a search walks. A Grep with `path` set to your home folder, and a Glob of `~/.ssh/*` (names only), are allowed (the decision was probed on main on 2026-12-09). #230 judges a search root as `<root>/*` and a glob by its literal folder. It isn't verified whether Claude Code's Grep searches hidden folders such as `~/.ssh` by default. |
| Daemon | n/a | n/a | n/a |

Tested today: unit tests of the decision only. No test runs the real tools.

## A. Writes ask in restricted mode

In sandboxed mode, writes don't ask: the kernel keeps them in the agent's place, its cache, the
temp folder and `extraWrite` (rows P and S). In restricted mode:

| What the agent does | What happens | Enforced by |
| --- | --- | --- |
| Write, Edit, MultiEdit or NotebookEdit inside its own place, not on a protected file | Runs without asking | check |
| A Write that empties a non-empty file | Asks | owner |
| A redirect (`>`, `>>`) into its own place or the temp folder, from a command on the short list (`echo x > notes.txt`) | Runs without asking (probed on main, 2026-12-09) | check |
| Any other program that writes (cp, mv, tee, `sort -o`, ln, touch, mkdir ...), inside its own place | Asks | owner |
| A write outside its own place and the temp folder, by a redirect or one of the programs row P lists | Refused, even with a yes | check |
| Deleting files, throwing away uncommitted work, rewriting history | Asks, in every mode, with an undo point ([the agent sandbox](sandbox.md#destructive-commands)) | owner |

Known limit: writes inside the agent's place, through the edit tools and redirects, don't ask.
The owner decision says "everything else requires authorization". The restricted-mode allowlist
redesign decides whether these stay free. The agent's place is its own work, and both paths
already refuse protected files.

## L. Commands that run without asking in restricted mode

A command runs without asking only when it passes the shell policy (`judgeBash`), the credential
and state checks, and the destructive-command checks, and **every** part of it is one of these
(`restrictedTier`, src/supervisor/restricted.ts):

- a program on the read-only list (src/supervisor/readonly.ts), with arguments its check allows.
  These are cat, head, tail, wc, ls, grep, egrep, fgrep, rg (not `--pre` or `--hostname-bin`),
  diff, cmp, comm, jq, sort (listed options only), uniq (one input), sed (print-only scripts),
  cut, tr, nl, column, stat, du, df, realpath, readlink, basename, dirname, pwd, which, echo,
  printf (not `-v`) and true. find is on the list but always asks in restricted mode, because it
  is counted as a runner;
- `cd`, bash's builtin only;
- git's reading subcommands (status, log, diff, show, rev-parse, ls-files, ls-tree, blame,
  describe, shortlog, cat-file, grep, rev-list, merge-base, for-each-ref, show-ref, name-rev,
  whatchanged), and listing forms of branch, tag, remote, stash, worktree and config. This holds
  only while the agent's repository names no program for git to run (hooks, fsmonitor, filters,
  textconv and the like). Otherwise they ask too;
- `orchid` itself, or your hook command, on a line that sets no variable and doesn't change how
  the shell finds programs;
- a command that matches an `agentSandbox.restricted.allow` entry exactly (spaces aside). An
  entry may not run project code, and for git it may only read.

Everything else asks you, one question per run.

Known limits, on main: the read-only list grants many programs every argument (`anyArgs`). That
includes list-file options (`--files0-from`) and link-following walks (`grep -R`, `du -L`), which
read names Orchid never sees (row C). #230 narrows these by modelling each program's options. The
owner's decision replaces that with a small fixed set of command forms. That is the restricted-mode
allowlist redesign.

## D. The daemon's trusted operations

| Guarantee | Enforced by | Known limits |
| --- | --- | --- |
| Every git the daemon runs goes through one function (src/git/daemon-git.ts). Git aimed at a repository an agent could write uses the hardened entry (`agentRepoGit`). That means no system or global config, no hooks, every program-valued key overridden, no automatic gc or maintenance, and no lazy fetch. | code, plus a guard test that refuses any other way to start git | The other side of a hardened fetch from, or push into, a clone still reads that clone's config. It runs nothing from it ([the agent sandbox](sandbox.md#orchids-own-git-in-agents-clones)). |
| The daemon starts every program by an absolute path from one resolver, and never runs the receive side or hooks of a repository an agent can write. | code ([the decision](../decisions/2026-12-09-the-daemon-never-acts-through-what-agents-control.md)) | None known. |
| A loose object an agent links elsewhere is read with your access when the daemon copies a clone's objects. | not enforced | Under the sandbox, an agent can link only to files it can't read. In restricted mode, it can link to any file. |

Tested today: the normal suite, with no sandbox. These tests stay separate from the restricted
mode tests and from the real-sandbox probes.

## Native Windows: what is weaker, and why

Claude Code has no sandbox on native Windows, so restricted mode is the only way to run agents
there (WSL2 has the full sandbox). Native Windows stays supported, with these differences:

- **Every row's "kernel" cell becomes "check" or "owner".** Orchid reads each tool call and
  command before it runs. Once a program runs, it has all of your user's rights. So rows C, P and
  S hold only for what the checks can see on the command line. Anything you approve can do
  anything you can.
- **No network limit** (row N). An approved program can connect anywhere.
- **Workers aren't kept apart** (row K). A worker can call the daemon as the orchestrator through
  the shared pipe, or read another session's environment.
- **Claude Code's file tools** (Read, Grep, Glob, Write, Edit; rows T, P and S) are the same as
  everywhere: checked by path, since no OS sandbox covers them in any mode.
- **Windows path forms** are judged by name, with the rules in
  [Files no agent edits](authority.md#files-no-agent-edits). UNC paths, alternate data streams,
  drive-relative paths and device names are refused. 8.3 short names (`SETTIN~1.JSO`) aren't
  handled yet ([#327](https://github.com/cascadingdynamo/orchid/issues/327)).
- **The cost.** Tests, builds and package installs ask every time, because each runs code the
  agent can change.

Why this is acceptable: you chose restricted mode in config (`agentSandbox.required: false`).
Orchid shows the "Unsandboxed: restricted" badge for as long as it lasts, and auto-land merges
nothing. The redesign keeps the list of commands that run without asking small enough to check
against every row above.

## How the rows are tested

A guarantee is tested in the mode it is stated for:

- **Kernel rows** are tested by a probe that runs inside the real sandbox: bubblewrap on Linux,
  in CI and on any Linux machine with `bwrap`, and Seatbelt on macOS CI. The probe tries the
  forbidden act and reports per row. A unit test of the plan, or of the command checks, isn't a
  test of a kernel row.
- **Check rows** (restricted mode, and the file tools in every mode) are tested by calling the
  permission decision with the restricted context. Each command form on the short list gets a
  case, and so does each form just outside it.
- **Daemon rows** are tested in the normal suite, apart from both of the above.

WSL2 has no CI runner. Its rows rest on its being Linux to Orchid. The WSL-only questions in row C
stay marked "not verified" until someone runs the probe there.

<!-- orchid:verified 2026-12-09 -->
