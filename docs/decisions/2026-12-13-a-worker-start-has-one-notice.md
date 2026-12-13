---
description: Read before adding or changing a line Orchid posts in #orchestrator for a task event. A worker start has no Orchid line (the orchestrator's message is its notice, the board its state); a stream's last built task has none either (its merge post is the notice); a repeated verification or blind finding is recorded once.
topic: discord feed orchestrator started why this why now built notice duplicate board activity line verified blind finding repeat
areas: src/discord/control.ts, src/streams/worker-status.ts, src/streams/verify.ts, src/streams/blind-review.ts
status: active
---
# 2026-12-13: A worker start has one notice

Issue #635, from gate run 2 (#605): one worker start reached the owner three times in
#orchestrator: "Why this, why now: …", "Started X (x) in x." and the orchestrator's own message.
`task.verified` was recorded twice for one commit, and one blind finding twice.

## Decision

- **A start has no feed line.** The orchestrator's own message is the notice; the board says
  which task each stream works on and, per worker, what it is doing and when it last acted
  (`working, editing parse.py, last active <time>`), edited in place at most every 15 s. This
  replaces the round-3 decision's "Started" line, and #86's "first #orchestrator line opens with
  why": the why line stays at the top of each stream's forum thread.
- **A stream's last task built has no Built line.** The stream's merge post follows as its notice.
  A stream with more tasks still gets "Built: …". A spike still gets "Explored: …".
- **A stream named as its task is named once** ("Blocked: **X** (x).", not "… (x) in x.").
- **A repeated check is recorded once.** `orchid task verify` exits 1 while a point is left, so
  a verifier re-ran it; each run logged `task.verified` and counted another failed check toward
  asking the owner. Now a report on the same commit with the same points left, since the work
  landed, rewrites the record but logs no event and counts nothing. A new landing is checked
  again. A blind finding sent again with the same scenario and evidence changes nothing; another
  finding with the same root cause still joins its task.

#activity and each stream's forum thread are the stream's log and keep their lines.
