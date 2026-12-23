---
description: A merge into local main is offered only once every review of the stream's finished tasks is over and passed; a review counts once it was started or recorded, never because a task's risk or the config implies one, and the owner can still merge by naming the commit.
topic: task review reviewer merge offer ready to merge waiting on you local landing 710
status: active
areas: src/streams/task-review.ts src/streams/local-land.ts src/daemon.ts src/owner/waiting.ts src/discord/control.ts src/streams/next.ts src/supervisor/supervisor.ts
---
# 2026-12-22: A task review holds the offer to merge

## Context

A worker calls its task done, its session ends, and only then does the orchestrator start a reviewer
on that commit. Every surface took "all tasks done, no implementer at work" as ready to merge, so the
owner was asked to merge while the review ran, before anyone knew what it would find (#710).

## Decision

One rule, `reviewHold` (src/streams/task-review.ts), asked by every surface that offers a merge into local
main. For each finished task of the stream it asks what each reviewer's last session said since it began:

| The offer waits while | Until | Who is told what to do |
|---|---|---|
| a reviewer's session is open and has given no verdict of its own on a task it covers | it gives one, or ends | nobody while it shows signs of life; after `stallMinutes` without one, everyone: how to end it |
| a reviewer asked the owner something its review needs, and ended, with no answer yet | the owner answers; then a reviewer that began later passes the task | the owner, by the question. Once it is answered the orchestrator: start a review |
| a request for changes stands | a reviewer that began after it passes the task | the orchestrator, by `orchid next`: start a review. In Idle the owner: lift Idle, or record the review |
| a reviewer that began for finished work ended without a verdict, or one is registered and not started | a reviewer that began later passes the task | the same |
| the task was reviewed, but by no reviewer that began since its last round of work | such a reviewer passes the task | the same |
| the task was passed at a commit after the one it was called done at, which is the one that would land | it is called done again there, and reviewed | the orchestrator: send it back. In Idle the owner: lift Idle |
| no review was started or recorded, and the orchestrator has not read that the task is done | a turn of its ends with nothing left to read; or that worker's session crashed or hangs, and `stallMinutes` passed | nobody, the orchestrator is at it. In Idle the owner, as above |

- **Passing** is a clean verdict at the commit the task was called done at, or at one between that and the
  commit that would land. One verdict has to meet every row.
- **When a session began** is the first event at which the reviewer's row ran in it, never when the row was
  registered. A row set running again in the same session (a resumed subagent) began nothing, so a session
  never settles its own request for changes. One started in a new session has seen nothing yet, so it counts as a
  new reviewer, under the same name too. A verdict recorded by a person counts as begun when it was given, and
  no agent may take the names those are recorded under ("owner", and "reviewer" up to v0.7.0). A clean one that an implementer or the orchestrator
  records of its own accord passes nothing.
- **A round of work** begins when the task is sent back or picked up again, also when it adds no commit:
  `task review` stamps the worktree's HEAD, which says nothing about what an earlier reviewer read.
- **`--task` covers one task**, whatever else the reviewer looks at: the ledger cannot know. A review of
  several tasks is registered with `--stream`, and owes a verdict on each finished one. If it ends
  having spoken on some of them only, a task reviewed before it began is judged by that earlier review.
- **`orchid agent update <id> --status abandoned` is what ends a reviewer.** `--status done` is the reviewer's
  own word, and leaves its session open.
- **Orchid keeps no fact that says a task needs a review**: the orchestrator decides by risk. Reading a need out
  of the risk tier or `standards` would stop documentation and other work nobody reviews.
- **The owner's yes waits, their command does not.** A ✅ already given lands once a review passes the
  commit. `orchid stream merge <stream> --commit <sha>` merges at once and names the review it skipped.

`awaitingMerge` keeps its meaning: a stream under review holds no slot and takes no new work. Landing through a PR
is unchanged, its words included.
