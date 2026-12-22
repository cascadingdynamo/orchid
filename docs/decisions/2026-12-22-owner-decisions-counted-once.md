---
description: The measurement report counts each owner decision once by the question, command or interaction its records name, tells planned stops from crashes by the orchestrator session's own ending, and shows the raw records beside both (#711).
topic: measurement owner decisions interventions records planned stop crash unknown ending
status: active
areas: src/measure, docs/measurements
---
# 2026-12-22: Count an owner decision once, and call only a seen failure a crash

Issue #711: a terminal run with 15 answers and two merges was reported as 32 interventions, because
an answer typed in a terminal is recorded as a permission and as an answer. Four workers cut off by
Ctrl+C were reported as crashes, because the next start records every worker it finds that way.

Decisions:

- **The report groups records; the ledger does not change.** The watch and the orchestrator's
  updates need each record, and old ledgers hold them already. So a run measured again gets the new
  figures.
- **Joined by what records name, never by time.** A question's id, a command's words, a Discord
  interaction. An `owner.action` for an answer names no question when one command saves several, so
  it is not counted: the answer it allowed is. Nor is one recorded under `orchid supervise` itself, the
  permission of something done in Discord or on the dashboard: the answer or setting it allowed is.
- **One question, one decision.** A changed answer is counted beside the total, not in it. Counting
  it as another decision would let decisions exceed the questions and commands behind them.
- **An ending needs evidence to be called planned or a crash.** Planned: the orchestrator session
  ended as a `stop`, none was open since, and neither a usage limit nor a run whose own ending is
  unknown had cut the worker off first. A crash: Orchid was running to see it, by the size it recorded
  or the restart it set out on. Anything else is unknown. A usage limit's stop stays unknown, since the
  owner did not ask for it. A worker that had finished before the stop was not cut off, and is in no
  column.
- **The old totals stay readable.** The records total is what earlier reports called interventions,
  and crashes, planned stops and unknown endings add up to what they called crashes. A run
  collected earlier is marked in the report and kept out of the median, not mixed in.

Recovery and retries are unchanged: a worker the next start settles still ends as `crash` in the
ledger, and its task is offered again.
