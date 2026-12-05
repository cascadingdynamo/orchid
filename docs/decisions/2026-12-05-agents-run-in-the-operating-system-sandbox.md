---
description: Every agent shell command runs in Claude Code's OS sandbox (bwrap/Seatbelt) with no unsandboxed retry; without one agents do not start unless the owner opts into restricted mode, where every command past reading is a one-run owner approval; destructive commands ask in every mode with an undo point; snapshots in .orchid/backup.git back it all.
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
- **Worktree admin folders move to `<project>-worktrees/.git-admin/`.** Claude Code keeps
  `.git/worktrees/` read-only in its sandbox, except for worktrees the session made, and an
  allowWrite there does not help. A link stays at the old place. The pointers (`.git` file,
  `commondir`, `gitdir`) are denied to agents, and Orchid's own git pins `GIT_DIR` and
  `GIT_COMMON_DIR`.
- **Only existing git paths are denied.** A deny on a missing path leaves a placeholder that git
  cannot read, so `prepareRepoForSandbox` creates packed-refs and loose base refs first.
- **All Unix sockets are open on Linux.** Claude Code ignores `allowUnixSockets` on Linux, and the
  daemon socket must work. The session bus, Docker, systemd, ssh-agent and X11 sockets are hidden
  by read denies. A real run showed `systemd-run --user` failing.
- **The orchestrator's cwd is its own place, `<project>-worktrees/.orchestrator`.** Claude Code
  keeps a session's cwd writable. With the main checkout as cwd, an agent could add new files at
  its top. The place is a detached worktree at `<remote>/<base>`, refreshed by the base sync after
  each landing, and it counts as the main checkout for who-is-calling (`isMainPlace`). The main
  checkout's only write allowance is its `.git`, with the control files denied; a real run showed
  a new top-level file refused first time. As a backstop, the supervisor still re-reads the plan
  before each command and alerts once on a new top-level entry.

## Not covered

Not covered (documented in docs/guide/sandbox.md):

- file tools, which go through Orchid's permission checks instead;
- hooks and MCP servers;
- one sandbox shared by all subagents;
- the same uid;
- domain fronting;
- Docker and ssh stream sandboxes.
