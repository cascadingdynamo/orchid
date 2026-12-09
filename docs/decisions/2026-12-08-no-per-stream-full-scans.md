---
description: A view that asks about one stream, task, status, prefix or question at a time uses an indexed lookup (streamTasks, streamAgents, runningEditor, tasksWithStatus, countTasksWithPrefix, listEvents by task, planAskInput), never a full list filtered in code; statements are prepared once per database; a test checks the query plans of status, stream list and the dashboard (#248).
topic: ledger performance history scans status stream list
status: active
areas: src/ledger, src/streams, src/cli, src/discord, src/direction, src/db, src/dashboard-view.ts
---
# 2026-12-08: No per-stream full scans

Issue #248: `orchid status` took 138 s at 10,000 tasks and `orchid stream list` 11 s at 2,000.
Each one called a helper once per stream, and the helper loaded every task (or every agent) and
filtered the result in code. That makes the command quadratic in history.

**The rule.** A question about one stream, task, prefix or question goes to the ledger as that
question, answered through an index:

- `streamTasks(id)` and `streamAgents(id)` return one stream's rows, through the `tasks_stream`
  index from #247 and the `agents_stream` index (migration `history-lookup-indexes`). They replace
  `listTasks().filter(t => t.stream_id === id)` in the slot check, the board, forum tags, blind
  review, spikes, merge, landing and the direction checks.
- `tasksWithStatus(statuses)` reads through `tasks_status`: unstreamed ready work, the dashboard's
  blocked rows and the board's loose tasks. `precision()` walks the `task.found:` keys, not every task.
- `runningEditor(id)` replaces the scan of every agent in `activeEditor` (`agents_status`).
- `countTasksWithPrefix(p)` counts a stream's post-merge findings (`REV-<stream>-`) and numbers new
  ones as a range on the primary key, still case-sensitive.
- `listEvents({ kind, task })` filters a task's reviews in SQL. `task show` and the strict review
  gate no longer load up to 100,000 events and then filter them.
- `ask` gives `planAsk` what `planAskInput` (src/ledger/questions.ts) picks: the open questions
  (`questions_status` index) plus any the text names by number, not every question ever. The
  selection sits next to `planAsk` and lists what each rule reads, so a rule that reads more widens
  it there; a caller never restates it (#317 class 5).
- `nextAgentId` reads the highest `<role>-<n>` with one SQL aggregate. It no longer returns every
  agent id to code.
- `status` looks up landed outcomes only for streams with a measured rework, once per stream.

`listTasks()` and `listAgents()` remain for code that truly needs every row (exports, the gates
report's id masking, measurement). A per-item call inside a loop is the pattern to avoid.

**Statements are prepared once.** `Database.prepare` (src/db/sqlite.ts) keeps up to 256 prepared
statements per database, by SQL text. At 10,000 tasks, preparing the same few lookups again for
every task was over a third of `stream list`. A statement offers `run`, `get` and `all` only, each
of which runs to completion, so a reused statement is never caught halfway through an `iterate`.

**Tests.** `test/ledger/history-scale.test.ts` builds a history, then one twice as large, and checks
that the rows read by status, stream list, gates show, task show, ask, agent register and the
dashboard stay linear. It also runs `EXPLAIN QUERY PLAN` on every query status, stream list and the
dashboard run, and fails on a full SCAN of tasks, events or agents. The one allowed SCAN is the
context selection's walk down `tasks_updated`, which stops at its LIMIT.

Migration 10, `history-lookup-indexes`, adds `agents (stream_id, started_at)` and
`questions (status)`. Both are indexes only, IF NOT EXISTS, so no rows change.

Measured at 10,000 tasks on a ledger seeded through the real API: `stream list` went from 1.1 s to
0.53 s, and the dashboard's board went from 5.4 s to 1.1 s (node startup is 0.21 s of each
command). `stream list` still prints every stream, merged ones included, so it remains linear in
history rather than bounded. Whether to bound its default is a separate question about what the
command shows.
