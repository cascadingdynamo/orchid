---
description: Scheduling design, part 1: ledger migration 3 and the usage-limit pause. Source: the design doc "Orchid: work and test scheduling design".
topic: scheduling design ledger migration 3
status: active
---
# 2026-12-04: Scheduling design, part 1: ledger migration 3 and the usage-limit pause

Source: the design doc "Orchid: work and test scheduling design". Built on the stacked branch
`claude/orchid-scheduling`, so PR 1 stays stable for Marc's local re-run.

**Migration 3.** Status checks move out of SQL and into code (`assertOneOf`), so adding a
status no longer needs a table rebuild. Tasks get the design's stages
(`inbox → planned → ready → running → verifying → done`, plus `blocked`, `paused`,
`dropped`); an old `todo` becomes `ready`. Tasks gain lane, severity, priority, parent,
plan_path, risk, size, stream_id, issue, milestone and seq (queue order, filled from the old
row order). Agents gain `paused`, stream_id and kind. Sessions gain cost_usd and the end
reason `limit`. New tables: `streams` and `runs`. Migration 1 now spells out the status lists
it was released with, so changing the constants can never change a released migration.
`orchid task add` defaults to `ready` for now; intake into `inbox` comes with part 5.

**Usage-limit pause.** Checked against @anthropic-ai/claude-agent-sdk 0.3.336's types:
`rate_limit_event` carries `rate_limit_info {status: allowed | allowed_warning | rejected,
resetsAt?, rateLimitType?, utilization?}`, and an assistant message can carry
`error: "rate_limit"`. The types do not say what unit `resetsAt` is in; the CLI copies the
API's reset header (seconds), so the adapter treats values under 10^12 as seconds and larger
ones as milliseconds. Utilization above 1 is read as a percentage.

When a turn ends rate-limited (or a `rejected` event arrives between turns, or the process
exits after one), the supervisor:
- marks running tasks and agents `paused`, writes an automatic checkpoint that names them,
  ends the session with reason `limit`, and logs `usage.limited`;
- saves the wait in kv `usage.limit`, so it survives an Orchid restart;
- sends one alert with the resume time as a Discord timestamp (each reader sees their own
  time zone) plus UTC;
- resumes at the reset time plus a 2-minute margin (`limitMarginMs`), or after 15, 30, then
  60 minutes when Claude Code gives no reset time;
- on resume, sets the paused tasks back to `ready`, marks the paused agents `abandoned`
  (their processes ended with the session), and starts a fresh orchestrator whose first
  message lists the interrupted tasks first and warns that their worktrees may hold
  uncommitted work.

`/resume` while waiting tries at once; if the limit still holds, the next turn pauses again.
For a weekly limit (`seven_day*`) Orchid also asks in #inbox: "Wait for the reset" or "Resume
now (uses extra usage if your plan has it)". It never offers switching to an API key: that
would break the subscription-only guarantee. The answer to this supervisor question is not
relayed to the orchestrator. `allowed_warning` gives one alert per window.

Deferred: the design's StopFailure hook for unsupervised sessions. Unsupervised orchestrators
are not the main path, and the hook's payload was not checked yet.
