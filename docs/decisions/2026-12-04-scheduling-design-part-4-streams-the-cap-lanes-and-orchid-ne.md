---
description: Scheduling design, part 4: streams, the cap, lanes and `orchid next`. Streams live in the streams table: a short slug name (the doc's default), display name, lane, status (waiting → open → review → merged | dropped),...
topic: scheduling design streams cap lanes
status: active
---
# 2026-12-04: Scheduling design, part 4: streams, the cap, lanes and `orchid next`

- **Streams** live in the `streams` table: a short slug name (the doc's default), display
  name, lane, status (`waiting → open → review → merged | dropped`), branch, worktree, owned
  paths, depends_on, milestone. `orchid stream open|update|note|list`. A stream with unmerged
  dependencies opens as `waiting` and becomes `open` when they merge. Marking a stream merged
  queues "Merge main into <s>" as a ready task on every other open stream.
- **Area ownership** (Marc, 2026-12-04): a stream owns an area (`--owns web/**`), not a persona.
  `orchid task add --area <path>` routes a task to the stream that owns that path. Each
  stream has `.orchid/streams/<id>/NOTES.md`; every fresh agent is told to read it first and
  to add what it learns with `orchid stream note`. Owner review of cross-area changes comes
  with the verifying check (part 4b).
- **One editor per stream.** Agents carry `stream_id` (from their task by default) and `kind`
  (`implementer` edits, `reviewer` reads). PreToolUse on Agent refuses a second running
  implementer in a stream, or a spawn into a stream that is not open (warn mode logs it).
- **The cap.** `maxStreams` (default 4) is Marc's number; the usage budget can only lower it.
  Streams in `open` or `review` hold a slot; `waiting` ones do not. Streams waiting on Marc
  or on usage keep their slot (the doc's default).
- **Lanes:** `lanes: {fix: {min: 1}, feature: {min: 2}}` by default. A lane below its
  minimum can always open (under the cap). Otherwise a lane may borrow an idle slot, unless
  that slot is needed for another lane that is below its minimum and has ready work. Lane
  minimums may not add up to more than `maxStreams`.
- **Critical** tasks go to the fix lane and may open a fix stream over the cap when no fix
  stream is open (not while waiting for a usage reset).
- **Usage budget** from the latest rate-limit reading (`usage.last`): at `allowed_warning` or
  `usage.softLimit` (0.75) the cap halves and only the fix lane opens; at `rejected` or
  `usage.hardLimit` (0.9) nothing opens; while waiting for a reset, nothing opens. The SDK
  reports utilization reliably only with warnings, so between warnings the full cap applies.
  Pacing the 7-day window and the experimental usage query are not built yet.
- **`orchid next`** answers in this order: an open stream with no running editor continues
  with its best task (paused first, then critical, then priority with inheritance from the
  tasks that depend on it, then queue order); otherwise open a stream for the best ready
  task whose lane has a slot; otherwise wait, saying why (slots in use, editors at work,
  planned tasks without plans, inbox items for the owner). The orchestrator prompt now
  says to ask `orchid next` and never pick a task itself. Aging is not built (off by default
  in the doc).
