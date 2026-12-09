---
description: Agents' orchid commands go over a Unix socket (<project>/.orchid/run/agent.sock) to the daemon, which runs them in-process as that agent, never as the owner; project code (orchid run, worktree setup, health commands) still runs in the agent's own sandboxed shell, so the OS sandbox can keep agents away from the ledger and the owner's logins.
topic: agents act through the daemon socket rpc sandbox
status: active
areas: src/daemon, src/cli, src/jobs, src/maintenance, src/authority, src/supervisor
---
# 2026-12-05: Agents act through the daemon

Agents run as the owner's Unix user, so everything in [Who may do what](../guide/authority.md)
was enforced against easy paths and detected otherwise (#80). An operating system sandbox around
agents' Bash (bubblewrap, through Claude Code's sandbox settings) closes that gap: agents' shells
cannot write `.orchid/` (the ledger and the lock) or read the owner's credentials (gh, ssh,
git credentials, Orchid's secrets), and reach the network only through an allowlist. But every
`orchid` command an agent runs writes the ledger, and some need the owner's forge login (a PR,
a push). Those had to move out of the agent's shell, into the one process that holds both.

## Decision

- **One socket per supervised project**, at `<project>/.orchid/run/agent.sock` (folder 0700,
  socket 0600; a named pipe on Windows), opened by the daemon before the orchestrator starts.
  The session's environment carries `ORCHID_DAEMON_SOCKET` with its path; `orchidSocketPath`
  in `src/daemon/socket-path.ts` is the one place that names it. Since #304, a project whose
  socket path would pass the host's limit (sun_path: 104 bytes on macOS, 108 on Linux) gets it in
  a checked 0700 per-user folder in the temp folder, named by a hash of the project's real path.
- **The CLI forwards.** With `ORCHID_DAEMON_SOCKET` set, `orchid` sends `{argv, cwd, identity}`
  (role, session, agent, task, whether it already holds a queue slot) and prints what comes back.
  It opens no ledger and calls no forge. Hooks are the exception: Claude Code runs them in its own
  process, outside the Bash sandbox, so `orchid hook` stays local. Without the variable (the
  owner's terminal, tests) nothing changes.
- **The daemon runs the command in-process** through the same `runCli`, with an environment that
  always carries an agent's markers (`ORCHID_SUPERVISED=daemon`, role worker or orchestrator,
  never anything else), `ORCHID_ROOT` fixed to the socket's project, and none of the caller's
  `ORCHID_ACTOR`. So `actor()` can never answer "owner" for it and every owner-only action is
  refused outright, whatever the call claims; it is never an "unconfirmed" Discord confirm either.
  Commands that start or change Orchid itself (`supervise`, `update`, `init`, `setup`, `adopt`,
  `discord`) are refused over the socket.
- **Project code never runs in the daemon.** Tests, builds, worktree setup and health metric
  commands all go through one switch, `projectExec()` (`src/jobs/exec.ts`). For a call over the
  socket it sends the command back to the client, which runs it in the agent's own sandboxed
  shell with the agent's environment and streams the output back; the daemon keeps the queue
  slot, the run record and the log. A local run while serving an agent throws, so a path that
  forgot this fails closed. `measure` is synchronous, so for an agent the health commands run
  first (`healthRuns`) and `measure` reads their output. An agent that hangs up mid-run is
  recorded as exit 129 and its slot freed.
- **Credentials stay in the daemon.** `orchid stream pr` already pushed the stream branch from
  the main checkout before opening or updating the PR; it now does so in the daemon, as do
  `stream merge`, `issues show`, `pr show` and every other forge read. Workers' commits stay local
  in their worktree: the branch is shared with the main checkout's refs, so the daemon pushes it.
- **Only inside the project.** The daemon reads and writes with the owner's full access, so an
  agent's command acts only from a folder inside the main checkout or one of its git worktrees,
  and a file it names (`--file`, `docs verify`, a commit message) must lie there too, links
  followed (`placeProblem` in `src/authority/places.ts`), the `<project>-checks/` folder counting
  as the project. One check covers every command: each option or argument that names a path
  (`--worktree`, `--file`, `--area`, file and path arguments) is judged before the command acts,
  and so is every path in the orchid.config.json an agent's command reads (`configPaths`).
  Otherwise a command would read or write past the sandbox for it.
- **The daemon's git runs nothing from a worktree.** At start the daemon puts git's own
  `GIT_CONFIG_*` overrides in its environment (`src/git/safe.ts`): `core.hooksPath` to nowhere
  (/dev/null; on Windows an empty folder in Orchid's machine state, which agents cannot write,
  checked empty before each use, #184), `core.fsmonitor=false`, no `ext::` transport (diff.external was dropped: git aimed at an agent's place reads only a daemon-owned config, src/git/daemon-git.ts). They beat every config file
  and reach every git the daemon starts, rather than a flag at each call site. Diff and filter
  drivers need a definition in git config, which the sandbox keeps agents from writing. Agent
  sessions get the environment without them, so their own commits still run the project's hooks.
- **The forgery watch keeps working.** What an agent's command writes in the daemon's process is
  not noted as the daemon's own (`asAgentCall` in `src/authority/applied.ts`), so the watch judges
  it exactly as if the agent had run it in its own shell.
- **Protocol.** Newline-delimited JSON with a version field (`v: 1`; a mismatch is refused with
  "restart Orchid"), one command per connection, lines capped at 8 MiB, 10 seconds for the call to
  arrive, 6 hours for a command (a run that waits for a slot, then builds). With no daemon
  listening the client prints "Orchid's daemon is not running; agents can't act." and exits 69.

## Identity

The socket cannot tell agents apart: they share one Claude Code session and one Unix user, and
anything that can connect can claim any worker's session. So the socket gives agent-level
authority, never owner-level, and the identity a call names is a label, as the variables it
replaces were. Independence checks (a verifier never verified its own work) still read it, with
the same limit as before.

## Considered

- **Running `orchid run` in the daemon.** Simpler, but it would run code an agent wrote with the
  owner's credentials and outside the sandbox: the very thing the sandbox exists to stop.
- **A separate start/finish pair for runs.** Two requests would leave a slot held if the agent
  died between them; one connection that lives as long as the run frees it on hang-up.
- **An allowlist of agent commands.** Every command already asks the one authority check; a
  second list would drift. Only the handful that act on Orchid itself are refused by name.
