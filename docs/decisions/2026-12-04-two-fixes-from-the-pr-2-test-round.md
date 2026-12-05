---
description: Two fixes from the PR 2 test round. The soft limit is the owner's setting.
topic: fixes test round
status: active
---
# 2026-12-04: Two fixes from the PR 2 test round

- **The soft limit is the owner's setting.** `usageBudget` throttled whenever Claude Code
  reported `allowed_warning`, whatever `usage.softLimit` said, so at 85% with a 90% soft
  limit Orchid ran one stream and fixes only. Now, when a reading has a utilization figure,
  only `softLimit` and `hardLimit` decide; `allowed_warning` throttles only when there is no
  figure, and `rejected` still stops new streams. A reading whose window has already reset
  (`resetsAt` in the past) no longer counts.
- **`orchid run` runs where the work is.** It used the folder the process started in, and
  `--stream` only labelled the run. Agents start in the main checkout and the guard refuses
  `cd`, so no stream could produce evidence for its own task. Now `--stream` runs in that
  stream's worktree (an error if the recorded worktree is missing). Without `--stream`, or
  for a stream with no worktree recorded, a run started from the main checkout for a task
  runs in the task's worktree, the same one the done gate checks (owner agent's, any
  agent's, then the stream's). A run started inside another folder stays there. Orchid says
  where it ran when that is not the starting folder. Worker rules now pass `--stream`.
