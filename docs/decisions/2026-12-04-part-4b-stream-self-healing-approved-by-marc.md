---
description: Part 4b: stream self-healing (approved by Marc). A stream's state lives in Orchid (branch, worktree, tasks, notes, handoff, runs), so its agent is disposable.
topic: 4b stream self-healing
status: active
---
# 2026-12-04: Part 4b: stream self-healing (approved by Marc)

A stream's state lives in Orchid (branch, worktree, tasks, notes, handoff, runs), so its
agent is disposable.

- **Heartbeat:** every tool call a subagent makes (PreToolUse with `agent_id`) stamps
  `heartbeat:<agent>` in kv. The supervisor checks every minute; a running worker with no
  tool call for `stallMinutes` (default 20) is marked `stalled`.
- **Respawn:** when a worker stalls or reports `failed`, its task goes to `paused` with no
  owner, which puts it first in `orchid next` for its stream, so a fresh agent picks it up in
  the same worktree. The supervisor tells the orchestrator (interrupting its turn first if the
  stalled worker is holding it), alerts once, and notes it in the stream's NOTES.md.
- **Retry budget:** `retryBudget` (default 2) fresh agents after the first failure. Usage-limit
  stops do not count. After that the task is `blocked` and a question asks "Try again",
  "Drop it" or "I'll look at it".
- **Per-stream checkpoint:** SubagentStop writes `.orchid/streams/<id>/HANDOFF.md` with the
  agent, task, worktree, branch and its last message. Fresh agents are pointed at it.
- **Stream agents' compaction allowance** (`compactionsAllowed.stream`, default 2): PreCompact
  with an `agent_id` is counted per agent. Past the allowance it logs `handoff.requested`
  and the orchestrator is told to start a fresh agent for the stream's next step. The
  compaction itself is not blocked, because blocking a recovery compaction fails the request.
  Not verified: whether Claude Code fires PreCompact inside subagents. If it does not, the
  stall check and the retry budget still apply.
- **Repeated failures:** when a task's last `repeatFailureLimit` (default 3) runs of a kind
  all failed with the same fingerprint (the last 30 log lines with numbers and hex ids
  blanked), `orchid run` blocks the task, asks the owner, and tells the agent to stop. Any
  failed run sends a task in `verifying` back to `running`.
