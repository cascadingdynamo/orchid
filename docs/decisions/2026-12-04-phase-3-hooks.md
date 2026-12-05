---
description: Phase 3 hooks. One entry point, orchid hook <name>, for session-start, pre-compact, post-compact, subagent-start, subagent-stop and pre-tool-use.
topic: phase 3 hooks
status: active
---
# 2026-12-04: Phase 3 hooks

- **One entry point, `orchid hook <name>`,** for session-start, pre-compact,
  post-compact, subagent-start, subagent-stop and pre-tool-use. `orchid init` writes
  them into `.claude/settings.json`, keeps any hooks you already have, and replaces only
  its own entries, so it is safe to re-run. `--command` sets how hooks call Orchid
  (default `orchid`, which needs `npm link` or a global install).
- **Who is the orchestrator.** `ORCHID_ROLE` wins (the supervisor sets it). Otherwise a
  hook inside a subagent (payload has `agent_id`) is a worker, a session whose git
  top-level is the main worktree is the orchestrator, and a session in a linked worktree
  is a worker. Worker sessions get no prompt injection and no edit guard.
- **Linking a spawn to the ledger.** The orchestrator registers a worker, then puts
  `[orchid:<id>]` in the Agent tool's prompt. PreToolUse refuses the spawn unless that
  agent exists and is queued, and logs `agent.spawn_requested`. SubagentStart's payload
  has no prompt, so it claims the oldest requested spawn without a session and stores
  the subagent's `agent_id` as the agent's `session_id`. Two spawns in the same instant
  could be paired the wrong way round; the cost is two swapped summaries, which is
  acceptable for now. SubagentStop marks it done with its last message as the summary.
- **The edit guard covers Edit, Write, MultiEdit and NotebookEdit,** not Bash. A shell
  command can still write files; blocking that reliably would need parsing commands.
  The allowed paths come from `orchestratorEditable` in `orchid.config.json`.
- **PreCompact always saves an automatic checkpoint** (source `auto`, with the
  orchestrator's last message from the transcript). Under the supervisor
  (`ORCHID_SUPERVISED=1`) it blocks auto compaction with exit 2 and logs
  `clear.requested`; manual `/compact` is never blocked. Unsupervised, it lets
  compaction run and tells the summary to stay short because the ledger holds the state.
- **Checkpoints get their own table** (migration 2), plus a `kv` table for supervisor
  settings and `compactions`/`source` columns on `sessions`.
- **No SessionEnd hook.** `sessions.end_reason` only allows clear, compact and crash,
  and a normal exit is none of those. Sessions left open are closed as `crash` by the
  supervisor's crash recovery.
