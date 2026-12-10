---
description: Shared foundations are doc-map areas marked "foundation"; a change to one notes the open streams that also change its code when it goes ready; plans land a new foundation first and batch by tier; step 1b already keeps tiers apart (#339 P7, P9).
topic: foundation shared foundation doc map hits stream note fan-in batch tier risk class adopt nextWork step 1b planning prompt depends_on
status: active
areas: src/streams, src/docs, src/orchestrator, src/cli
---
# 2026-12-09: Foundations first, and batches by tier

#339 P7 and P9, kept to the existing doc map, `hits`, the `foundation` task kind, `depends_on`,
the stream notes and `nextWork`.

## Which modules are shared foundations

Measured, not guessed: import fan-in over `src/` (298 modules) puts `src/ledger/ledger.ts` (111
importers), `src/text/lines.ts` (85) and `src/config.ts` (61) far ahead; the next is 32. Those
three form the `foundations` area. A project marks its own with `"foundation": true` on an area,
the one field this adds to the map, next to `review`.

## The note

When a task moves from planned (or inbox) to ready, and it is a foundation task or its plan Files
fall in a foundation area, each open or in-review stream other than its own whose plan Files or
changed files (`changedAgainstBase`) fall in the area's code gets one line in its notes, and one
`foundation.noted` event records it. A task back from blocked or running is not a new change and
notes nothing. Sequencing stays `depends_on` and #319's `blockedBy`.

The reach is the area's own code, not its `hits` (review of #452). Over 131 landings, reaching
everything a foundation is imported by would have noted 74% of stream pairs (71% with importers
only); streams changing the same foundation file are 16%, the ones that actually conflict. So
`hits` don't drive the note, and the map doesn't require them on a foundation area. The note is
advice: one that can't be written (a NOTES.md that is a folder, say) is reported in one line, and
the task's move stands.

## Tiers, and why step 1b needed no new rule

Step 1b adopts only into an open stream that holds no unfinished task (its own check) and is not
finished and waiting to merge (`takesNewWork`). So a stream that reaches 1b holds no work at all,
and a low-risk task can't join a high-risk stream that way. A tier comparison there would never
run. Instead a test pins the guarantee, so loosening either check fails it. Batching by tier where
it does happen, when the orchestrator plans a batch, is one line in its prompt, next to the line
that lands a new shared foundation first.
