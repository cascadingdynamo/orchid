---
description: Phase 4 supervisor. A session runner interface (SessionRunner/OrchestratorSession) with two implementations: the Agent SDK adapter and a scripted fake.
topic: phase 4 supervisor
status: active
---
# 2026-12-04: Phase 4 supervisor

- **A session runner interface** (`SessionRunner`/`OrchestratorSession`) with two
  implementations: the Agent SDK adapter and a scripted fake. The supervisor is tested
  entirely against the fake, including a simulated long run with many clears.
- **The fresh prompt goes in as a system prompt append** on Claude Code's own preset,
  plus a short first user message. Under the supervisor (`ORCHID_SUPERVISED=1`) the
  SessionStart hook records the session but does not inject the prompt a second time.
- **The supervisor picks the session id** (`sessionId` option) and passes it as
  `ORCHID_SESSION_ID`, so hooks, checkpoints and the `sessions` table agree.
- **Trigger order** follows the plan: task boundary, then compaction, then the context
  threshold, with manual `/clear` first because you asked for it. Details:
  - Task boundary = some agent reached done, failed or abandoned during this session and
    nothing is queued, running or blocked. It is skipped while context use is under
    `boundaryMinFraction` (default 15 percent) so tiny rounds do not throw away a nearly
    empty session.
  - "Second compaction about to happen" is implemented as "a compaction has happened in
    this session, so clear at the next turn boundary". The supervisor also blocks auto
    compaction through the PreCompact hook and clears instead.
  - A fresh session already above the threshold would be cleared forever. The supervisor
    alerts once and does not clear on context for that session.
- **Checkpoint verification.** The supervisor asks for `orchid checkpoint`, waits for the
  turn (10 minutes by default), and checks for a new orchestrator-written checkpoint row.
  It asks twice. If there is still none: for a compaction or manual clear it writes an
  automatic checkpoint (with the last orchestrator message) and clears, with an alert;
  for a boundary or threshold clear it alerts and tries again after the next turn,
  forcing it on the second failure.
- **Human messages** from #orchestrator are queued during a turn and delivered at the
  next turn boundary, including after a clear.
- **Crash recovery.** An unexpected session exit is recorded as `crash`, alerted, and
  restarted with a doubling delay. After 3 crashes in 10 minutes the supervisor halts
  and waits for `/resume`. On start, sessions left open by a dead supervisor are marked
  crashed. `stop` was added to `end_reason` for a clean shutdown (migration 1 was edited
  rather than adding a migration, since no ledger has been created from it yet).
- **Pause persists** in the ledger's `kv` table, so a restarted daemon stays paused.
