---
description: Every agent shell command runs in Claude Code's OS sandbox (bwrap/Seatbelt) with no unsandboxed retry, agents work in their own clones and never write the main repository, and Orchid's git never reads an agent's git folder; without one agents do not start unless the owner opts into restricted mode, where every command past reading is a one-run owner approval; destructive commands ask in every mode with an undo point; snapshots in .orchid/backup.git back it all.
topic: agent sandbox bubblewrap restricted mode destructive commands approvals snapshots undo
status: active
areas: src/authority, src/supervisor, src/backup, src/git, src/hooks, src/cli
---
# 2026-12-05: Agents run in the operating system sandbox

Agents run as the owner's user, so Orchid's checks were enforced against easy paths and only
detected otherwise (#80). Agents now acting through the daemon made an operating system sandbox
possible. This decision turns it on, and adds what the sandbox cannot do: asking before work is
lost, and getting it back.

## Decision

- **Sandbox every session.** Claude Code's sandbox is on for every session, through the Agent SDK's
  `sandbox` option, built in `src/authority/sandbox.ts`:
  - `failIfUnavailable`;
  - `allowUnsandboxedCommands: false`, so `dangerouslyDisableSandbox` is ignored;
  - no excluded commands;
  - `autoAllowBashIfSandboxed: false`, so Orchid's canUseTool still judges every command.

  A real run checked every rule against Claude Code 2.1.336 (`scripts/sandbox-real-run.ts`, not
  shipped).
- **Fail closed.**
  - Linux without bwrap and socat: no agents, one alert, and a doctor failure with the install
    commands.
  - Windows: no agents unless the owner sets `agentSandbox.required` to false. Then they run in
    **restricted mode**:
    - reads, `orchid` and the exact commands the owner listed run without asking;
    - writes outside the agent's place never run;
    - anything else is one Allow/Deny question per invocation;
    - auto-land merges nothing;
    - a lasting "Unsandboxed: restricted" badge shows it.
  - The owner turned down remembered or per-stream approvals: each yes covers one run of one exact
    command, in one folder, by one agent.
- **Destructive commands, in every mode.** Deleting uncommitted work, discarding changes and
  rewriting history are one question each (`src/authority/destructive.ts`). The question names what
  would be lost. Allow first saves an undo point, which `orchid undo <id>` restores. Deleting the
  project or anything outside the agent's worktree is never allowed. This extends the archive guard
  for tracked files; it does not replace it.
- **Snapshots.** A snapshot goes to `<project>/.orchid/backup.git`, which agents cannot write:
  - before every agent command, and every 5 minutes per active worktree;
  - with objects copied in, branch and tag tips saved, and 14 days kept.

  It catches what no check recognises (a delete through `node -e`). `orchid restore` reads it.

## Choices on the way

- **The config key is `agentSandbox`, not `sandbox`.** `sandbox` already names the Docker/ssh
  backend for streams (`src/sandbox/`).
- **Agents never write the main repository; each place is its own clone.** An adversarial review
  found the earlier design open:
  - A writable main `.git` (`commondir`) led the daemon's git to an agent's config.
  - A checks worktree's planted filter ran in the daemon.
  - `~/.local/state/orchid` (update requests, the job queue) was writable.
  - `refs/origin/main` shadowed the base.

  The fix is by class:
  - Streams, checks and the orchestrator each work in a clone that Orchid builds in `.orchid/staging`.
    The main repository is read-only to agents.
  - Every git Orchid runs goes through `src/git/daemon-git.ts`, enforced by a test. Git aimed at an
    agent's place is pinned to a daemon-owned mirror. Fetches from a clone run its upload-pack with
    hooks and alternate-refs commands overridden on its own command line, since git drops `-c` for
    the other side of a local transport.
  - Work comes back only as the ledger's branch for that stream, fetched from the mirror.
  - The base is named in full everywhere, also enforced by a test.
  - The `.git-admin` relocation is gone.
- **All Unix sockets are open on Linux.** Claude Code ignores `allowUnixSockets` on Linux, and the
  daemon socket must work. The session bus, Docker, systemd, ssh-agent and X11 sockets are hidden
  by read denies. A real run showed `systemd-run --user` failing.
- **The orchestrator's cwd is its own clone, `<project>-worktrees/.orchestrator`.** Claude Code keeps
  a session's cwd writable. The clone is made afresh before each session. Its Claude Code files are
  read-only to agents. It counts as the main checkout for who-is-calling (`isMainPlace`).
- **Snapshots before every file-changing tool call, of every agent place.** One agent deleting
  another's place loses nothing. `~/.claude` and Orchid's machine state are unreadable to agents.
- **Restricted mode.** Any command that runs project code (runners, package scripts, interpreters,
  a program by path) is asked on every run, and `restricted.allow` may not name one (refused at
  config load). Git asks with Deny when the repository names hooks or programs. Questions recommend
  Deny unless the command is an everyday git step with none configured.
- **Second review, by class.**
  - Git that Orchid runs fails closed for any folder in an agents' area that is not a place Orchid
    made, the area itself included.
  - The sandbox writes only places, not the areas.
  - Agents name a place; Orchid computes its path and moves it in after rechecking the area's real
    path. There is no copy fallback, and staging is unreadable to agents.

## Not covered

Not covered (documented in docs/guide/sandbox.md):

- file tools, which go through Orchid's permission checks instead;
- hooks and MCP servers;
- one sandbox shared by all subagents;
- the same uid;
- domain fronting;
- Docker and ssh stream sandboxes.
