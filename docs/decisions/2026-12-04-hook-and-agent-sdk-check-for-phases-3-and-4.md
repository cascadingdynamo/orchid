---
description: Hook and Agent SDK check (for phases 3 and 4). Checked against code.claude.com/docs/en/hooks and the Agent SDK TypeScript, sessions and hooks pages on 2026-12-04.
topic: hook agent sdk check
status: active
---
# 2026-12-04: Hook and Agent SDK check (for phases 3 and 4)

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
