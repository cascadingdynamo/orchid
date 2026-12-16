---
description: Read before adding or changing a line Orchid posts in #orchestrator for a task event. A worker start has one notice: Orchid's "Started" line with a board link, posted for every start, also while the orchestrator answers an owner message; a stream's last built task has none (its merge post is the notice); a working worker's time reads "since"; a repeated verification or blind finding is recorded once.
topic: discord feed orchestrator started why this why now built notice duplicate board activity line since status verified blind finding repeat relevance
areas: src/discord/control.ts, src/streams/worker-status.ts, src/streams/verify.ts, src/streams/blind-review.ts, src/cli/honesty.ts
status: active
---
# 2026-12-13: A worker start has one notice

Issue #635, from gate run 2 (#605): one worker start reached the owner three times in
#orchestrator: "Why this, why now: …", "Started X (x) in x." and the orchestrator's own message.
The owner could not tell work was going on. `task.verified` was recorded twice for one commit, and
one blind finding twice.

## Decision

- **A start has one notice.** Orchid posts "Started **X** (x)." in #orchestrator, with a jump link
  to the board ("The board shows what its worker is doing."), and no why line: that stays at the
  top of the stream's forum thread. Every start gets this line, also one made while the
  orchestrator answers a message the owner typed in #orchestrator. That answer answers the owner's
  message, a different event: it may be about something else, a crash or a turn with no text posts
  none, and a start in the turn the owner's message waited behind is not the owner's turn at all.
  An earlier version skipped the line during such an exchange, judged by timing, and review 2 of
  PR #684 showed four ways a start then reached the owner with no notice. The orchestrator's text
  reaches #orchestrator only as such an answer, so the other starts (a promoted fix card, the
  orchestrator's own pick after a merge or a restart, a hand-run task) need Orchid's line too.
- **The activity line is findable.** The board says per worker what it is doing and since when
  (`working, running npm test, since <time>`), edited in place at most every 15 s. The time is
  when the current tool call began (the heartbeat is written before each call), so a long call
  reads "since", never "last active", which looked idle; waiting and stopped workers keep
  "last active". The board is pinned but the owner's chat pushes it up, so the start line and
  `/orchid status` link to it, and `/orchid status` lists the same worker lines.
- **A stream's last task built has no Built line.** The stream's merge post follows as its notice.
  A stream with more tasks still gets "Built: …". A spike still gets "Explored: …".
- **A stream named as its task is named once** ("Started **X** (x).", not "… (x) in x.").
- **A repeated check is recorded once.** `orchid task verify` exits 1 while a point is left, so
  a verifier re-ran it; each run logged `task.verified` and counted another failed check toward
  asking the owner. Orchid compares the commit, unchecked points and failed points. If all
  three match, Orchid updates the report without counting another check. A new landing is checked
  again. If a verifier corrects a point with missing evidence to an explicit failure, Orchid plans
  the fix even on the same commit. The command says to rerun only with a corrected report.
- **A repeated blind finding is one finding.** Sent again with the same scenario and evidence, it
  logs no event and adds no copy, but it still takes the graver relevance (a reviewer correcting
  improvement to request gets a correction) and joins the current review's findings, so a later
  review that meets it is not "clean". Another finding with the same root cause still joins its
  task.

#activity and each stream's forum thread are the stream's log and keep their lines.

This changes the round-3 decision's "Started" line (2026-12-04-round-3-fixes-plans-slots-and-a-readable-orchestrator)
and replaces #86's "first #orchestrator line opens with why" (2026-12-05-work-serves-an-owner-goal).
