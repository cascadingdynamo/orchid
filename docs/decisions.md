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

## 2026-12-04: Hook and Agent SDK check (for phases 3 and 4)

Checked against code.claude.com/docs/en/hooks and the Agent SDK TypeScript, sessions and
hooks pages on 2026-12-04. Re-check before building phase 3, since these change often.

Where reality matches the plan:

- `SessionStart` has matchers `startup`, `resume`, `clear`, `compact`, `fork`, and can
  inject context through plain stdout or `hookSpecificOutput.additionalContext`.
- `SubagentStop` gets `agent_id`, `agent_type`, `agent_transcript_path` and
  `last_assistant_message`, which is enough to update the ledger entry.
- `PreToolUse` gets `tool_name` and `tool_input` and can deny with exit code 2 or
  `hookSpecificOutput.permissionDecision: "deny"`. Matchers like `Edit|Write` match
  exact tool names.
- Every hook gets `session_id`, `transcript_path` and `cwd`. Inside a subagent it also
  gets `agent_id`, which is how the edit guard can tell the orchestrator from a worker.
- The SDK (`@anthropic-ai/claude-agent-sdk`, `query()`) loads project settings, hooks
  and CLAUDE.md by default, and also accepts hooks as in-process callbacks.

Where reality differs from the plan, or adds to it:

- **PreCompact can block compaction** (exit 2 or `"decision": "block"`). For a proactive
  auto-compaction Claude Code skips it and carries on. But when compaction is a recovery
  from a context-limit error, blocking makes the current request fail. Plan: block only
  while the supervisor is ready to checkpoint and clear right away, and keep the
  threshold trigger (60 percent) well below the auto-compact window so that case is rare.
- **The subagent tool is called `Agent`, not `Task`.** The "require a ledger entry
  before spawning a worker" guard matches `Agent`.
- **`SubagentStart` exists** (it cannot block). It can register or mark running the
  ledger entry automatically, so the orchestrator does less bookkeeping.
- **The SDK reports context use directly.** `Query.getContextUsage()` returns
  `totalTokens`, `maxTokens`, `percentage` and `autoCompactThreshold`, and the stream
  emits a `compact_boundary` system message with `pre_tokens` after a compaction. The
  supervisor can drive the threshold and "second compaction" triggers from these.
- **The SDK has no clear call.** A supervisor "clear" means closing the current
  `query()` and starting a new one without `resume`. The new session's `SessionStart`
  source is then `startup`, not `clear`, so the supervisor should pass the fresh prompt
  itself (system prompt append or first message) and not rely on the hook alone. The
  `SessionStart` hook still covers a human typing `/clear` in a terminal session.
- `PostCompact` and `SessionEnd` also exist and may be useful for the `sessions` table.

Open question 2 in the plan (SDK or `claude -p --resume`) now leans to the SDK, because
`getContextUsage()` and the compaction message give the supervisor what it needs without
parsing transcripts.

## 2026-12-04: Phase 3 hooks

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
