---
description: A view that asks about one stream, task, prefix or question at a time uses an indexed lookup (streamTasks, streamAgents, runningEditor, countTasksWithPrefix, listEvents by task, ask's open-plus-named questions), never a full list filtered in code, so status and list commands grow linearly with history (#248).
topic: ledger performance history scans status stream list
status: active
areas: src/ledger, src/streams, src/cli, src/discord, src/direction
---
# 2026-12-08: No per-stream full scans

Issue #248: `orchid status` took 138 s at 10,000 tasks and `orchid stream list` 11 s at 2,000.
Each one called a helper once per stream, and the helper loaded every task (or every agent) and
filtered the result in code. That makes the command quadratic in history.

**The rule.** A question about one stream, task, prefix or question goes to the ledger as that
question, answered through an index:

- `streamTasks(id)` and `streamAgents(id)` return one stream's rows (`streamTasks` through the
  `tasks_stream` index from #247; `streamAgents` is called only for open streams). They replace `listTasks().filter(t => t.stream_id === id)` in the slot
  check, the board, forum tags, blind review, spikes, merge, landing and the direction checks.
- `runningEditor(id)` replaces the scan of every agent in `activeEditor` (`agents_status`).
- `countTasksWithPrefix(p)` counts a stream's post-merge findings (`REV-<stream>-`) and numbers new
  ones as a range on the primary key, still case-sensitive.
- `listEvents({ kind, task })` filters a task's reviews in SQL. `task show` and the strict review
  gate no longer load up to 100,000 events and then filter them.
- `ask` gives `planAsk` the open questions plus any it names by number, not every question ever.
- `nextAgentId` reads the highest `<role>-<n>` with one SQL aggregate. It no longer returns every
  agent id to code.
- `status` looks up landed outcomes only for streams with a measured rework, once per stream.

`listTasks()` and `listAgents()` remain for code that truly needs every row (exports, the gates
report's id masking, measurement). A per-item call inside a loop is the pattern to avoid.
`test/ledger/history-scale.test.ts` builds a history, then one twice as large, and checks that the
rows read stay linear. No new migration was needed: the per-stream task lookup uses #247's
`tasks_stream` index, the running-editor lookup uses `agents_status`, and the questions and
review events that remain unindexed are filtered inside SQLite instead of being loaded into code.
`stream list` still prints every stream, merged ones included, so it remains linear in
history rather than bounded; whether to bound its default is a separate question about what the
command shows.
