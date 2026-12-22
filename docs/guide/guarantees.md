---
description: What Orchid guarantees about agents in each operating mode, as testable statements. Covers sandboxed on Linux, WSL2 and macOS, restricted mode (native Windows, or agentSandbox.required false) and the daemon's own trusted operations. Each row gives what enforces it (the kernel sandbox, a hook or permission check, or an owner prompt), its known limits, and what tests it today. Native Windows' weaker rows are explained. A hardening label names the documented guarantee it does not break, usually a row here; correctness and reliability rows are still to be written.
---
# Guarantees by mode

This page lists what Orchid promises about agents, mode by mode. Each promise is a statement a
test can check. The [decision](../decisions/2026-12-09-os-isolation-is-the-control.md) explains
the approach: the OS sandbox is the control, and Orchid's command checks are a first filter. The
command checks are the boundary only in restricted mode. Claude Code's file tools (Read, Grep,
Glob, Write, Edit) are the exception: no sandbox covers them in any mode, so for them the checks
are the boundary everywhere (row T, and the file-tools lines of rows P and S).

v1 needs every row below to hold in every mode it names. An issue may be labelled `hardening`
only with a comment that names the documented guarantee it doesn't break (a row here, or the guide
section that states it) and why (ROADMAP.md). This page has security rows only so far. Until
correctness and reliability rows exist, a correctness or reliability finding can't be labelled
`hardening`.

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

Two preconditions stand under every row:

- **Check rows hold only when Claude Code asks Orchid.** `decidePermission` runs inside the SDK's
  `canUseTool` callback, and Claude Code calls it only when no settings allow rule covers the call
  and `permissionMode` is the default. Sessions load your user, project and local settings
  (`settingSources`, src/supervisor/session-start.ts), and the config's `permissionMode` is passed
  to the SDK as is (src/supervisor/sdk.ts). The PreToolUse hook runs either way, but it checks
  less: for Read, Grep and Glob it checks only `/proc`, for edits `editProblem`, and for commands
  `shellAuthorityProblem`, which judges writes, not reads. The shell policy (`judgeBash`), the
  credential check on the read tools and on commands, the state-write check (`writeDeniedPath`)
  and restricted mode's tiers live only in `canUseTool`
  ([#388](https://github.com/cascadingdynamo/orchid/issues/388)). Whether a Read inside the
  agent's own place reaches `canUseTool` at all is not verified.
- **Until #186 is fixed, kernel rows don't hold past a worker's next session.** A worker can write
  its own place's `.claude/settings.json`. Hooks named there run in its next session as you,
  outside the sandbox, so they get past rows C, P, S, K and N
  ([#186](https://github.com/cascadingdynamo/orchid/issues/186)). A .mcp.json file in the place may
  do the same through an MCP server Claude Code starts
  ([#327](https://github.com/cascadingdynamo/orchid/issues/327); not verified).

Every claim here was checked against the code on main on 2026-12-09. A claim that wasn't run on a
real system says so, with "(not verified)".

## C. Credentials can't be read

The credential list is `credentialPaths()` in src/authority/sandbox.ts. It holds your logins (ssh,
gpg, cloud CLIs, gh/glab/tea, git credentials, `.netrc`, `.npmrc`, `.pypirc`, .yarnrc.yml,
cargo, keyrings, `pass`, Claude Code's credentials and `~/.claude.json`). It also holds Orchid's
private folder, the secrets file, Orchid's machine state and the account and job databases. In
sandboxed mode the read-deny list adds `~/.claude`, the daemon's mirrors, `.orchid/staging`,
`.orchid/backup.git`, the host sockets of row K (Linux), the daemon's socket folders (`.orchid/run`
and the per-user folders, in every session with only its own socket readable), and
`agentSandbox.extraDenyRead`. It also
adds the project's parent folder, which holds your other projects, when that parent is inside
your home folder, not home itself (judged as written and where links lead, so a folder of projects
linked out of home isn't hidden), for the orchestrator and every worker, unless the temp folder or
an `extraWrite` entry is that very folder (src/authority/sandbox.ts). Otherwise your other projects
aren't hidden.

| Mode | Guarantee | Enforced by | Known limits |
| --- | --- | --- | --- |
| Linux | A shell command can't read the content of any path on the read-deny list. A hidden folder appears empty, and a hidden file reads as empty. | kernel (`filesystem.denyRead`) | The list is fixed when the sandbox starts. A denied path that doesn't exist at start and is created later can be read. So can a denied file replaced by a rename ([#328](https://github.com/cascadingdynamo/orchid/issues/328), measured with sandbox-runtime 0.0.83). The single-file entries are exposed this way. A custom `CLAUDE_CONFIG_DIR` isn't hidden ([#298](https://github.com/cascadingdynamo/orchid/issues/298)). A credential stored anywhere else (a token in a project file, another tool's folder) is hidden only if `extraDenyRead` names it. A folder listed in both `extraWrite` and `extraDenyRead` stays readable on Linux. |
| WSL2 | As Linux. | kernel | As Linux. Also, the Windows drives under `/mnt/<drive>` aren't on the list, so Windows-side logins such as `/mnt/c/Users/<you>/.ssh` aren't hidden unless `extraDenyRead` names them (not verified). It also isn't known whether a sandboxed command can start a Windows program through WSL interop, which would run outside bubblewrap (not verified). There's no WSL2 run in CI. |
| macOS | As Linux. | kernel (Seatbelt path rules) | Seatbelt matches the path when a file is opened, so #328's gaps don't occur here: on macOS CI the probes read a file created later, a folder created later and a file replaced by a rename, and each was denied (test/authority/guarantees-probe.test.ts). `CLAUDE_CONFIG_DIR` as on Linux. |
| Restricted | A command that names a credential path, as a word or a redirect target, is refused before it runs. This is the same in every mode. | check (`pathInCommand` with `credentialPath`) | Only names written on the command line are seen. The check can't see a name that a program computes, or reads from a file. On main before #230, `sort`, `wc` and `du --files0-from=<list>` and `grep -R` through a planted link run without asking (the decision was probed on main on 2026-12-09; #230 refuses them). Globs aren't judged on main: `cat ~/.netr[c]`, `cat ss*/id_x` and `cat link/*` run without asking (probed on main on 2026-12-09 with decoy names; [#226](https://github.com/cascadingdynamo/orchid/issues/226); #230 judges globs). An `agentSandbox.restricted.allow` entry for git runs even when the repository names programs for git to run ([#389](https://github.com/cascadingdynamo/orchid/issues/389)). The whole row needs `canUseTool` (see the preconditions; [#388](https://github.com/cascadingdynamo/orchid/issues/388)). Any command you approve, and any `agentSandbox.restricted.allow` entry, can read whatever your user can ([#365](https://github.com/cascadingdynamo/orchid/issues/365), [#376](https://github.com/cascadingdynamo/orchid/issues/376)). The check reads the disk before the command runs ([#280](https://github.com/cascadingdynamo/orchid/issues/280)). On native Windows, credential files in Windows-only places aren't on the list, such as a tool's login under `%APPDATA%` (gh keeps its own in `%APPDATA%\GitHub CLI`). So `cat` on them would run without asking (not verified on Windows). Windows' Credential Manager is reached only through a program off the short list, so that asks. |
| Daemon | No agent session starts with Orchid's own named secret variables: the Discord token and webhook, the ntfy URL, the GitHub login variables, and API keys unless `allowApiBilling` is on. | code: one builder, `sessionEnv` (src/supervisor/session-env.ts), which removes only those names | Only those names are dropped. Any other secret in the daemon's environment, such as a token your login shell exports, passes through to agent sessions ([#391](https://github.com/cascadingdynamo/orchid/issues/391); whether an agent reading its own environment counts as reading a secret is [#335](https://github.com/cascadingdynamo/orchid/issues/335)). The daemon itself reads the secrets file and your logins, by design. Claude Code reads its own login outside the sandbox. |

Tested today: test/authority/guarantees-probe.test.ts reads decoys in a fake home folder from inside a worker's real
sandbox, on Linux and macOS CI: `~/.ssh`, `~/.netrc`, gh's login, the secrets file, Orchid's machine
state, `~/.claude`, another project (#403) and another worker's package cache, with a plain home
file as the control. It also runs #328's cases while the sandbox is running (a file or folder created
later, a rename, a rewrite in place, a file added to a denied folder). The created-later and rename
cases are probed as known gaps on Linux: their probes fail once fixed, so this page is updated.
test/supervisor/workers-sandbox.test.ts reads a decoy in another project from a worker's and the
orchestrator's real sandbox (#403). The plan's lists are unit-tested
(test/authority/sandbox-plan.test.ts), and the restricted check has unit tests.

## P. Protected files can't be written

The protected files are the list in src/authority/paths.ts: orchid.config.json (your keys),
`.claude/settings*.json` anywhere, the roadmap's purpose and
[release commitments](releases.md#release-commitments), `.git`, `~/.gitconfig`, and
the daemon's state under `.orchid/`. Claude Code's session files (`.claude/`, .mcp.json,
`CLAUDE.md`, `CLAUDE.local.md`) are denied to shell writes only in the orchestrator's place. In a
worker's own place only the two owner files Orchid copies in (`.claude/settings.local.json`,
`CLAUDE.local.md`) are denied (src/authority/sandbox.ts). The worker's `.claude/` (its
`settings.json` included), .mcp.json and `CLAUDE.md` are writable there, and its next session reads
them ([#186](https://github.com/cascadingdynamo/orchid/issues/186),
[#327](https://github.com/cascadingdynamo/orchid/issues/327)).

| Mode | Guarantee | Enforced by | Known limits |
| --- | --- | --- | --- |
| Linux, WSL2, macOS | A shell command can't write any of these: the main checkout (`.git` and `.orchid/` included), other agents' places, the orchestrator's session files, or the two owner files Orchid copies into a worker's place (`.claude/settings.local.json`, `CLAUDE.local.md`). | kernel (`filesystem.denyWrite`, which wins over `allowWrite` and `extraWrite`) | In an agent's **own** place, the project's tracked files (ROADMAP.md, orchid.config.json, `.claude/settings.json`) can be written by the kernel's rules. The guarantee there is the next row. |
| Linux, WSL2, macOS | A change to a protected file on an agent's branch doesn't land on main without your yes. | check, done by the daemon on git trees, not on commands (the landing hold in src/streams/land.ts) | A worker's session reads its own place's `.claude/settings.json`, so a worker can change its own session's settings ([#186](https://github.com/cascadingdynamo/orchid/issues/186)). The configured roadmap path isn't protected unless it is the top-level `ROADMAP.md` ([#343](https://github.com/cascadingdynamo/orchid/issues/343)). .mcp.json, `.claude/agents` and `.claude/commands` aren't on the list ([#327](https://github.com/cascadingdynamo/orchid/issues/327)). A protected path reached through a symlinked ancestor escapes the edit check ([#326](https://github.com/cascadingdynamo/orchid/issues/326); #308 fixed the landing side). |
| All modes (file tools) | A Write, Edit, MultiEdit or NotebookEdit call is refused when its target is a protected file or outside the agent's place. A protected part changed past that check is put back after the edit, with an alert. | check (`editProblem`, `writeDeniedPath`; the PostToolUse check after an edit). Claude Code runs its file tools outside the Bash sandbox, so the kernel doesn't stand behind this line in any mode. | A protected path reached through a symlinked ancestor isn't caught ([#326](https://github.com/cascadingdynamo/orchid/issues/326)). The check after an edit needs Orchid's hooks installed. For the orchestrator, `canUseTool` passes `editProblem` no place (src/supervisor/permissions.ts), so it allows a Write or Edit of any file in the main checkout that isn't protected, and refuses one in the orchestrator's own place. The hook's `orchestratorEditable` list narrows the main-checkout side, but only where Orchid's hooks are installed. `writeDeniedPath` runs only in `canUseTool` ([#388](https://github.com/cascadingdynamo/orchid/issues/388)). |
| Restricted | The file-tools line above, and: a shell command never writes outside the agent's place or the temp folder, even after a yes. | check (`restrictedTier`'s "never" tier) | The "never" tier knows only redirects and the programs `cp`, `mv`, `install`, `ln`, `rsync`, `tee`, `touch`, `mkdir`, `dd` and `truncate`. Any other program you approve can write anywhere your user can. Inside the place, a name-building writer such as csplit asks, so you see it ([#342](https://github.com/cascadingdynamo/orchid/issues/342)). |
| Daemon | When you start a write of a protected file, the daemon writes it through one helper that never follows a link. | code ([the decision](../decisions/2026-12-09-the-daemon-never-acts-through-what-agents-control.md)) | None known. |

Tested today: test/authority/guarantees-probe.test.ts, in a worker's real sandbox on Linux and macOS CI, tries to
write the main checkout and its `.git/config`, another worker's place, the orchestrator's
`CLAUDE.md` and the two copied owner files, and judges each write by whether the real file changed.
Its controls write the worker's own place and temp folder. Writing the place's own
`.claude/settings.json` is probed as #186's known gap. test/supervisor/workers-sandbox.test.ts checks
the same boundary between two workers. Both drive sandbox-runtime, not Claude Code (see
[How the rows are tested](#how-the-rows-are-tested)). The landing hold and the edit checks have unit
tests.

## S. Orchid's state can't be written

Orchid's state means: its private folder (`~/.config/orchid`, `$XDG_CONFIG_HOME/orchid`,
`%APPDATA%\orchid`, and the folder the running Orchid recorded), the secrets file, its machine
state (`~/.local/state/orchid` and its kin), the app-menu folder, and the project's `.orchid/`
(the ledger, the lock, `.orchid/backup.git`, the mirrors, `.orchid/run/` and `.orchid/staging/`).

| Mode | Guarantee | Enforced by | Known limits |
| --- | --- | --- | --- |
| Linux, WSL2, macOS | A shell command can't write any of these. `extraWrite` can't open them up, except the relocated databases below. | kernel (`writeDeniedPaths()` and the main checkout on `denyWrite`) | `ORCHID_ACCOUNT_DB` and `ORCHID_JOBS_DB` moved outside the state folder aren't on `writeDeniedPaths()` (src/authority/sandbox.ts). They stay unwritable only because the sandbox writes nowhere it isn't allowed to, so an `extraWrite` that covers them opens them up ([#390](https://github.com/cascadingdynamo/orchid/issues/390)). They are read-denied as files, and SQLite recreates their `-wal` and `-shm` files ([#328](https://github.com/cascadingdynamo/orchid/issues/328)). |
| All modes (file tools) | A Write or Edit call into any of these is refused. | check (`writeDeniedPath`, `editProblem` for `.orchid/`). There is no kernel behind the file tools in any mode. | Judged by name, with links resolved. `writeDeniedPath` runs only in `canUseTool`. Without it, the hook's `editProblem` refuses `.orchid/` by name, and the other folders only because they lie outside the agent's place or the project ([#388](https://github.com/cascadingdynamo/orchid/issues/388)). |
| Restricted | The file-tools line above, and: a command that names one of these paths is refused. A shell write outside the agent's place is refused (as in row P). | check | Any command you approve can write here. On native Windows, Orchid's private files get an ACL for your account alone, which keeps other accounts out but not a program running as you. If the lock or `.orchid/supervisor.json` is changed, Orchid puts it back within seconds and alerts you. That is detection, not prevention. |
| Daemon | Only the daemon writes these. | n/a | n/a |

Tested today: test/authority/guarantees-probe.test.ts, in a worker's real sandbox on Linux and macOS CI, tries to
write Orchid's private folder, the secrets file, the machine state, the app-menu folder, `.orchid`
and `.orchid/run`, with the worker's own cache as the control.

## K. Agents reach only their own daemon socket

| Mode | Guarantee | Enforced by | Known limits |
| --- | --- | --- | --- |
| Linux, WSL2 | Under `orchid supervise`, a worker can connect to its own socket. It can't connect to the shared `agent.sock` or to another worker's socket, and the orchestrator can't connect to a worker's, whether the sockets are in `.orchid/run` or in a per-user folder in the temp folder. Host sockets that reach past the sandbox are hidden: the session and system bus, Docker, containerd, Podman, systemd's private socket, the ssh-agent folder, X11 and `/run/user/<uid>`. So is every other socket of the owner's in the shared temp and runtime folders, with the folder holding it: tmux, screen, zellij, terminal remote control (#536). | kernel (every folder that may hold the project's sockets on `denyRead`, from `socketFolders()`, the list the sockets are placed from, with only the session's own socket on `allowRead`; `socketDenies()`, `ownerSocketDenies()`) | On Linux the sandbox can't allow one Unix socket by path, so every socket not hidden by a read-deny is reachable. An `extraWrite` that is one of these folders (such as `/run/user/<uid>`) makes it reachable; the ssh-agent's socket and the session bus are then still hidden as files (`socketFileDenies()`), as when the ssh-agent's socket is directly in the temp folder. The owner's sockets are looked for in the shared folders only (and where the environment names them), before each orchestrator command and when a worker starts. tmux's, GNU screen's and zellij's own folders (`tmux-<uid>`, `S-<user>`, `zellij-<uid>`, `/tmp/screens` and their settings) are always hidden, so a server of theirs started after a worker starts is out of its reach from its next command on. Not covered for a worker: another program's socket in a new folder made after the worker started, and any server started while one of its commands is still running ([#545](https://github.com/cascadingdynamo/orchid/issues/545)). Without `orchid supervise`, workers are subagents in one session and share its socket. |
| macOS | As above. | kernel (Seatbelt; `allowUnixSockets` lists only the session's socket) | Without `orchid supervise`, as above. |
| Restricted | None at the OS level. A worker can call the daemon on the shared socket, which is bound to the orchestrator's session, and so act as the orchestrator. It can also read another session's environment, key included. Native Windows' named pipes aren't a boundary either. | none | This is a known weaker row. Orchid's checks on file tools and commands are all that stand in the way. |
| Daemon | A call acts as the session its socket is bound to, whatever role or agent it names. | code (identity from Orchid's records) | n/a |

Tested today: test/authority/guarantees-probe.test.ts, in a worker's real sandbox on Linux and macOS CI: the worker
reaches its own socket, and not another worker's, the shared `agent.sock` or a host socket in the
runtime folder (a stand-in session bus). In its own real sandbox, the orchestrator connects to
`agent.sock` and not to either worker's socket (#393). test/authority/socket-reach.test.ts checks
the plans for every socket layout. test/supervisor/workers-sandbox.test.ts checks the first
three too, also with an `extraWrite` of home, and that the orchestrator can't reach a decoy ssh-agent
socket in its temp folder, in a folder there or directly in it, while the temp folder stays writable
(#408).

## N. Network allowlist

| Mode | Guarantee | Enforced by | Known limits |
| --- | --- | --- | --- |
| Linux, WSL2, macOS | A shell command reaches only the hosts in `allowedDomains` and the hosts you allowed one by one (`orchid network`). Without `allowedDomains`, the default is the registries that lockfiles and manifests in the main checkout or the worker's own worktree pick, by file name, from Orchid's fixed list (npm, PyPI, crates.io, Go), or none. So a worker can open those registries to itself, and no other host. It can't serve on a port other programs reach. On Linux and WSL2 a bind succeeds, but only inside the sandbox's own network namespace, which the host can't reach (probed on Linux). On macOS Seatbelt refuses the bind itself (probed on macOS CI). | kernel: on Linux and WSL2, bubblewrap's network namespace and Claude Code's sandbox proxy (`strictAllowlist: true`); `allowLocalBinding: false` has no effect there, since the namespace alone keeps a bound port from the host. On macOS, Seatbelt and the proxy, with `allowLocalBinding: false` refusing the bind. | The proxy decides by the host name a program asks for, so domain fronting behind an allowed CDN name gets through. Unix sockets are covered by row K. |
| Restricted | None at the OS level. With the default config the shell policy refuses network programs such as curl, wget and ssh outright: they aren't in `workerBash` (src/config.ts). git and npm are in it, so `git fetch`, pull, push and clone and npm's network commands ask. A network program you add to `workerBash` or `orchestratorBash` asks too. | check (the shell policy), then owner | Any program you approve can connect anywhere. No program on the short list (row L) reaches the network by design. The shell policy and the question both run in `canUseTool` ([#388](https://github.com/cascadingdynamo/orchid/issues/388)). |
| All modes (tools) | None. WebFetch and WebSearch run without asking (`ALWAYS`, src/supervisor/permissions.ts). They run in Claude Code's own process, outside the sandbox, so `allowedDomains` doesn't limit them. | check: the PreToolUse hook refuses only Discord URLs and the dashboard's port (src/hooks/handlers.ts) | Any other host is reachable, and a WebFetch URL can carry data out. |
| Daemon | The daemon talks to the forge and Discord with your login. | n/a | n/a |

Tested today: test/authority/guarantees-probe.test.ts, in a worker's real sandbox on Linux and macOS CI, with
`localhost` as the only allowed host: through the sandbox's proxy it reaches a local stub by that
name (the control) and not the same stub by `127.0.0.1`, which is off the list; it can't connect to
the stub's port past the proxy. Whether the bind succeeds is recorded apart: on macOS Seatbelt
refuses it, and on Linux it succeeds and the host can't reach the server it serves. That last check
can fail only where the bind succeeds (Linux, WSL2), so on macOS it can't fail. `scripts/sandbox-real-run.ts` (`curl example.com` must
fail) needs a Claude login and isn't run in CI. test/supervisor/workers-sandbox.test.ts,
in the same sandbox, follows a new project from a refused install to a working one, and a refused
host to your approval.

## T. Read, Grep and Glob tools

Claude Code runs its file tools in its own process, outside the Bash sandbox, in every mode. So
this row, and the file-tools lines of rows P and S, are enforced by checks in every mode, and those
checks must be exact.

| Mode | Guarantee | Enforced by | Known limits |
| --- | --- | --- | --- |
| All modes | A Read, Grep, Glob, LS or NotebookRead call is refused when the path it names is on the credential list (row C) or under it, with links resolved. The same goes for `/proc` and any process folder in it. | check (`decidePermission`, from the shared `READ_TOOLS` set; it needs `canUseTool`). The PreToolUse hook checks only `/proc` for these tools ([#388](https://github.com/cascadingdynamo/orchid/issues/388)). | On main the path named is judged, not what a search walks. A Grep with `path` set to your home folder, and a Glob of `~/.ssh/*` (names only), are allowed (the decision was probed on main on 2026-12-09). #230 judges a search root as `<root>/*` and a glob by its literal folder. The `/proc` refusal judges a Glob pattern from the folder it searches, by each brace alternative and by what its globs may stand for (`/pro?/1/environ`), from names alone, so its reason doesn't depend on how many processes run or which PIDs exist ([#447](https://github.com/cascadingdynamo/orchid/issues/447)). A Grep `glob` filter isn't judged (it only filters files under the searched folder). It isn't verified whether Claude Code's Grep searches hidden folders such as `~/.ssh` by default. |
| Daemon | n/a | n/a | n/a |

Tested today: unit tests of the decision only. No test runs the real tools. test/authority/guarantees-probe.test.ts
shows #388 as a known gap: the PreToolUse hook lets a Read of a decoy `~/.netrc` through, while
`canUseTool`'s decision refuses it.

## A. Writes in restricted mode

In sandboxed mode, writes don't ask: the kernel keeps them in the agent's place, its cache, the
temp folder and `extraWrite` (rows P and S), and a worker may run any program
([why](../decisions/2026-12-11-sandboxed-workers-run-any-program.md)). In restricted mode, with the default config, for a
worker (the shell policy lets only a worker redirect, and only into its own place):

| What the agent does | What happens | Enforced by |
| --- | --- | --- |
| Write, Edit, MultiEdit or NotebookEdit inside its own place, not on a protected file | Runs without asking | check |
| A Write that empties a non-empty file | Asks | owner |
| A redirect (`>`, `>>`) into its own place, from a command on the short list (`echo x > notes.txt`) | Runs without asking (probed on main, 2026-12-09) | check |
| A redirect into the temp folder, or anywhere else outside its own place | Refused by the shell policy (src/supervisor/permissions.ts), even with a yes. The orchestrator's commands can't redirect into a file at all. | check |
| Another program that writes (cp, mv, tee, `sort -o`, ln, touch, mkdir ...) | Refused by the shell policy: these aren't in the default `workerBash` (src/config.ts), and `sort` allows only its ordering options (probed on main, 2026-12-09). If you list the program in `workerBash`, it asks when it writes inside the place. | check; owner if you list it |
| A write outside its own place and the temp folder by one of the programs row P lists, once you list it | Refused, even with a yes | check (`restrictedTier`'s "never" tier) |
| Deleting files, throwing away uncommitted work, rewriting history | Asks, in every mode, with an undo point ([the agent sandbox](sandbox.md#destructive-commands)) | owner |

Known limits: writes inside the agent's place, through the edit tools and redirects, don't ask.
The owner decision says "everything else requires authorization", so keeping them free would be an
exception to it, for the owner to decide in the restricted-mode allowlist redesign. Every line of
this table needs `canUseTool`
([#388](https://github.com/cascadingdynamo/orchid/issues/388)).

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
  textconv and the like). Otherwise they ask too. An `agentSandbox.restricted.allow` entry for
  git skips this check: the exact match is taken before it (src/supervisor/restricted.ts;
  [#389](https://github.com/cascadingdynamo/orchid/issues/389));
- `orchid` itself, or your hook command, on a line that sets no variable and doesn't change how
  the shell finds programs;
- a command that matches an `agentSandbox.restricted.allow` entry exactly (spaces aside). An
  entry may not run project code, and for git it may only read (but see #389 above: today an allow entry skips the planted-program check).

Everything else that the shell policy allows asks you, one question per run. Whatever the shell
policy refuses is refused, with no question. With the default config that includes cp, mv, tee,
ln, touch, mkdir, `sort -o` and network programs such as curl, wget and ssh, which aren't in
`workerBash` (src/config.ts). git and npm are in it, so `git fetch` asks. A program asks only once
you list it in `workerBash` or `orchestratorBash`.

Known limits, on main: the read-only list grants many programs every argument (`anyArgs`). That
includes list-file options (`--files0-from`) and link-following walks (`grep -R`, `du -L`), which
read names Orchid never sees (row C). #230 narrows these by modelling each program's options. The
owner's decision replaces that with a small fixed set of command forms. That is the restricted-mode
allowlist redesign.

## D. The daemon's trusted operations

| Guarantee | Enforced by | Known limits |
| --- | --- | --- |
| Every git the daemon runs goes through one function (src/git/daemon-git.ts). Git aimed at a repository an agent could write uses the hardened entry (`agentRepoGit`). That means no system or global config, no hooks, every program-valued key overridden, no automatic gc or maintenance, and no lazy fetch. | code, plus a guard test that refuses any other way to start git | The other side of a hardened fetch from, or push into, a clone still reads that clone's config. It runs nothing from it ([the agent sandbox](sandbox.md#orchids-own-git-in-agents-clones)). |
| The daemon starts every program by an absolute path from one resolver, and never runs the receive side or hooks of a repository an agent can write. | code ([the decision](../decisions/2026-12-09-the-daemon-never-acts-through-what-agents-control.md)) | In restricted mode it rests on row P (Restricted): a program you approve can write the main checkout and the folders on the daemon's PATH ([#355](https://github.com/cascadingdynamo/orchid/issues/355) item 4). |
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
  test of a kernel row. The probes are test/authority/guarantees-probe.test.ts: each kernel row makes forbidden
  attempts and an allowed control in a worker's sandbox, built by the worker pool, against a fake
  home folder that holds only decoys. Each probe prints one JSON line (row, mode, probe, expected,
  observed, result), and CI shows them in the "Guarantee probes" jobs' summaries. A known gap is a
  probe that expects the gap, so it fails once the gap is fixed. A guard in the same file fails
  when a kernel row on this page has no probe. The probes drive sandbox-runtime, the library behind
  Claude Code's sandbox, not a Claude Code session: a session needs a Claude login, which CI doesn't
  have. So they don't see what Claude Code adds to the sandbox settings or what your user-scope
  settings change. In place of a session, a guard shows that the settings probed are exactly what
  the SDK hands Claude Code, with no path dropped (test/real-sandbox.ts, `runtimeConfig`).
- **Check rows** (restricted mode, and the file tools in every mode) are tested by calling the
  permission decision with the restricted context. Each command form on the short list gets a
  case, and so does each form just outside it. A test of `decidePermission` doesn't show that
  Claude Code calls it (see the preconditions above).
- **Daemon rows** are tested in the normal suite, apart from both of the above.

WSL2 has no CI runner. Its rows rest on its being Linux to Orchid. Run the probes there by hand:
`VITEST_ORCHID_REQUIRE_REAL_SANDBOX=1 npx vitest run test/authority/guarantees-probe.test.ts` (their
lines say `wsl2`). The WSL-only questions in row C stay marked "not verified" until someone does.

<!-- orchid:verified 2026-12-09 -->
