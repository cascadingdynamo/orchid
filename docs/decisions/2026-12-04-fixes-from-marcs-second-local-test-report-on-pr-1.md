---
description: Fixes from Marc's second local test (report on PR 1). The window was 400k tokens, not 200k, so the 25 percent test threshold was never reached.
topic: fixes marc s second local
status: active
---
# 2026-12-04: Fixes from Marc's second local test (report on PR 1)

- **The window was 400k tokens, not 200k,** so the 25 percent test threshold was never
  reached. New optional `contextThresholdTokens` and `boundaryMinTokens` override the
  fractions with absolute counts. At its first turn the supervisor says once what the
  settings mean for this window ("Context window: 400k tokens. The orchestrator may compact
  1 time(s), then is checkpointed and cleared, and at a task boundary once it uses 60k").
- **Sessions after a clear were labelled `startup`.** Fixed on PR 1: the SessionStart hook
  no longer writes the session row under the supervisor. That also explains the extra
  `session.started` events in the report.
- **The orchestrator could not run `npm test` to check master.** It can now run
  `orchid run test -- npm test`, which its Bash allow list already covers, and the prompt says
  tests go through `orchid run`. Adding `npm` to `orchestratorBash` is not needed.
- **The orchestrator added a task (T7) on its own.** Tasks added by an agent now start in the
  inbox, and only the owner promotes them (part 3).
- **An orchestrator waiting on a question went silently idle.** New
  `questionReminderMinutes` (default 30): once a question has been open that long while the
  orchestrator is idle, the supervisor alerts once for it. This works without Discord too.
