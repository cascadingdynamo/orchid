---
description: Scheduling design, part 3: task gates (warn mode first). enforcement is off, warn (default) or block.
topic: scheduling design task gates
status: active
---
# 2026-12-04: Scheduling design, part 3: task gates (warn mode first)

- `enforcement` is `off`, `warn` (default) or `block`. Warn lets every move through, prints
  why block mode would refuse it, and logs `gate.would_block`; block refuses and logs
  `gate.blocked`. The owner (no `ORCHID_ROLE`) can pass `--force`, logged as `gate.forced`;
  agents cannot.
- The gates, in `src/ledger/gates.ts`:
  - inbox → planned: only `orchid task promote` (owner only). Tasks an agent adds now start
    in `inbox`; tasks you add start in `ready`. Marc's re-test saw the orchestrator add T7 on
    its own; that would now wait in the inbox.
  - planned → ready: `orchid task ready` parses `.orchid/plans/<id>.md` for Scope, Risk
    (low, medium or high), Test plan and Files, and stores the risk and plan path. Only high
    risk asks for approval (the doc's default): one ledger question with Approve and Reject.
  - ready → running: every `depends_on` task is done. Checked when the orchestrator spawns
    the task's worker (PreToolUse on Agent), which also marks the task running. Stream
    checks come with streams.
  - running → verifying: SubagentStop now moves the task to `verifying`, not `done`.
  - verifying → done: `orchid task done` needs a passing `orchid run` for the task on the
    head commit of the task's worktree (its owner's, else any of its agents', else its
    stream's, else the main one), from a clean tree.
  - Backward moves and blocked, paused, dropped are always allowed.
- **Plans are not committed.** The doc puts plans "in the repo under .orchid/plans/". `.orchid/`
  is gitignored and shared by every worktree (like the ledger), so a plan written by any
  agent is visible to all of them and survives a clear, without a plan commit landing on
  whichever branch wrote it. `orchid init` writes `.orchid/plans/TEMPLATE.md`.
- **Unwrapped test commands.** A Bash command that starts with a job kind's pattern (after
  any `VAR=value` prefixes) and is not `orchid run` is logged in warn mode and refused in
  block mode, with the exact command to use. This runs in the PreToolUse hook for every role,
  and in the supervisor's `canUseTool` in block mode in case the hooks are not installed.
- Deferred: the git pre-commit and pre-push hooks, and the Stop-hook version of the done gate.
