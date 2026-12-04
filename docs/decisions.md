# Decisions

Newest last. Each entry says what was decided and why.

## 2026-12-04: Stack and test strategy

- TypeScript on Node 20+, ESM. better-sqlite3 for the ledger, discord.js for the bot,
  commander for the CLI, vitest for tests, tsx to run TypeScript directly.
- Every outside dependency sits behind an interface with an in-memory fake, because the
  first build happens in a cloud session that cannot reach Discord or a local Claude
  Code install. Reconcile tests use real temporary git repositories, since git is
  available everywhere and faking its output would hide porcelain parsing bugs.

## 2026-12-04: Phase 1 owner lock

The hello bot drops every message whose author is not `DISCORD_OWNER_ID`, and every
message from a bot, before any other handling. The check lives in the shared bot code,
not in the discord.js adapter, so the fake exercises it too.

## 2026-12-04: Ledger details beyond the plan

- **`stalled` is a real agent status.** The plan lists queued, running, blocked, done,
  failed, abandoned, but reconcile marks dead running agents `stalled`, so the schema
  allows it. Done, failed and abandoned are terminal and reconcile never touches them.
- **`agents.pid` column added.** Reconcile needs some way to tell whether a session is
  live. Until the phase 4 supervisor can say which sessions it launched, an agent may
  record a pid, and `PidSessionProbe` checks it with `kill(pid, 0)`. Running agents
  without a pid are reported as "could not check" and left alone, rather than guessed at.
- **Queued agents are not abandoned for a missing worktree.** The plan requires a ledger
  entry before a worker is spawned, so an agent can legitimately exist before its
  worktree does. Only agents that have started (running, blocked, stalled) are marked
  abandoned when their worktree disappears.
- **A worktree git still lists but whose directory is gone** is shown as MISSING, not as
  an orphan. Orchid never runs `git worktree prune`.
- **One ledger per repository, shared by all worktrees.** The ledger lives under the main
  worktree (found with `git rev-parse --git-common-dir`), so a worker running
  `orchid agent update` from its own worktree writes to the same file. `ORCHID_ROOT`
  overrides this.
- **Event log stays quiet.** `orchid status` reconciles on every run, so reconcile only
  logs an event when it changes something, and logs each orphan once.
- **Tasks and questions got minimal CLI commands** (`task add/update`,
  `question ask/answer`) so STATE.md has something to show and phase 5 has a base.
- **STATE.md is written atomically** (temp file and rename) after every write command.
- `orchid init` (phase 3) must add `.orchid/` to the target repo's `.gitignore`.
