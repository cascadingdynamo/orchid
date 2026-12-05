---
description: Compactions are allowed before a clear (orchestrator 1, stream agents 2). Marc: one or two compactions are usually fine, and one context window is not enough for real progress.
topic: compactions allowed before clear
status: active
---
# 2026-12-04: Compactions are allowed before a clear (orchestrator 1, stream agents 2)

Marc: one or two compactions are usually fine, and one context window is not enough for real
progress. Until now the supervisor cleared after the first compaction and at 60 percent context.

- New setting `compactionsAllowed`, per role: `{ "orchestrator": 1, "stream": 2 }` by
  default; a single number sets both. The name matches the design doc. The orchestrator value
  applies now; the stream value applies when streams land (there, "clear" means hand the task
  to a fresh agent). The orchestrator gets 1 because research suggests 0 to 1 for a planner
  that must keep its decisions sharp; Marc approved that default the same day.
- While a session has compactions left, Claude Code's own auto compaction handles a full
  context: the supervised PreCompact hook lets it run (still saving an automatic checkpoint
  first), and the `contextThreshold` trigger is ignored.
- Once the session has used the allowance, the supervisor checkpoints and clears at the next
  turn boundary, before another compaction can happen. If one is attempted anyway, the
  PreCompact hook blocks it and asks for a clear, as before.
- The PreCompact recovery caveat (above, "PreCompact can block compaction") still holds:
  blocking a compaction that recovers from a context-limit error fails that request. The
  allowance makes this rarer, because the supervisor clears right after the last allowed
  compaction instead of waiting for the next one.
- Task-boundary clears and manual `/clear` are unchanged.
- `compactionsAllowed.orchestrator: 0` restores the old behaviour: clear after the first compaction and
  at `contextThreshold`.
- Under the supervisor, the PostCompact hook no longer counts compactions. The supervisor
  already counts them from the SDK's `compact_boundary` messages, so each was counted twice.
