---
description: A merge into local main is offered only once no review of the stream's tasks is open; a review counts once it was started or recorded, never because a task's risk or the config implies one, and the owner can still merge by naming the commit.
topic: task review reviewer merge offer ready to merge waiting on you local landing 710
status: active
areas: src/streams/task-review.ts src/streams/local-land.ts src/daemon.ts src/owner/waiting.ts src/discord/control.ts src/streams/next.ts src/supervisor/supervisor.ts
---
# 2026-12-22: A task review holds the offer to merge

## Context

A worker calls its task done, its session ends, and only then does the orchestrator start a reviewer
on that commit. Every surface took "all tasks done, no implementer at work" as ready to merge, so the
owner was asked to merge while the review ran, before anyone knew what it would find (#710). (The merge
keeps the reviewer's worktree while a session may work there.)

## Decision

- **One rule, `reviewHold` (src/streams/task-review.ts).** The terminal, "Waiting on you", Discord's
  ✅ post, board and forum tag, `orchid next`, `orchid status`, `orchid stream list` and `orchid stream merge` ask it.
  `awaitingMerge` keeps its meaning: a stream under review still holds no slot and takes no new work.
- **A review counts once it was started or recorded.** Orchid keeps no fact that says a task needs
  one: the orchestrator decides by risk, and a strict task's done gate requires one. Reading a need
  out of the risk tier or `standards` would stop documentation and other work nobody reviews.
- **The orchestrator reads the result first.** Between `task done` and the turn that starts a reviewer
  nothing in the ledger shows a review is coming. An agent's `task done` marks the task
  (`task.unread:<task>`) while Orchid runs, and the supervisor clears it at the end of a turn that worked,
  with nothing left to deliver and that worker's session closed.
- **An open reviewer holds, whatever it has recorded.** One reviewer may cover several tasks, so its first
  verdict says nothing about the rest; the offer comes when it ends. What it leaves is judged per task: a
  verdict on another task is none on this one.
- **It cannot hold forever.** A stalled, paused or abandoned row has no open session, so its verdicts settle
  it at once. A row that stays open (a session that hangs, one started without a supervisor that nobody
  ends) stops counting once it owes no verdict and has shown no sign of life for `stallMinutes`. Silence
  never settles one that still owes a verdict.
- **A verdict speaks for one commit.** The done gate now records each task's commit
  (`task.built:<task>`), so later tasks of a stream, or main merged in, leave a clean review standing. A
  stream finished before that has no such commit, and a clean review of an older one still counts there.
- **A review of a later commit does not move the built one.** `task review` records the worktree's HEAD. The
  way out is the task's own: back to ready, and done again there, through every gate. Letting `task done`
  move the commit of a task already done would skip them, since no gate judges a done task again.
- **A reviewer that stopped before the task was finished reviewed no finished work**, such as a diagnoser
  that came and went while it ran: the ledger's event order tells them apart.
- **The owner's yes waits, their command does not.** A ✅ already given lands once a review passes the
  commit. `orchid stream merge <stream> --commit <sha>` merges at once and says which review it skipped, so a review that
  never ends cannot trap the work.

Landing through a PR is unchanged, its words included: it has its own checks, so no surface there says a
review holds the merge.
