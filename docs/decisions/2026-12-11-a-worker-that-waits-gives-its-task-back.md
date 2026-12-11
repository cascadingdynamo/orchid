---
description: Read before changing what happens when a worker ends with its task unfinished, what `orchid next` offers, or the line that shows each worker in Discord and `orchid status`.
topic: worker ended blocked waiting question answer paused task next status line heartbeat stalled session
areas: src/supervisor/workers.ts, src/streams/next.ts, src/streams/worker-status.ts, src/discord/control.ts
status: active
---
# 2026-12-11: A worker that waits for the owner gives its task back, and says so

Issues #615 and #600. A worker that asked the owner something and ended left its task `running` under
a worker that was gone, so nothing offered it again. And nothing showed what a worker was doing.

- An implementer that ends without finishing leaves its task with no owner: `paused` when it asked
  the owner something, `blocked` when it reported blocked with nothing asked. A blocked task is
  offered again only once someone sets it `ready` (`orchid task update T1 --status ready`); the
  orchestrator is told once. No new task state, and neither spends a failed attempt.
  A blocked task is never invisible: its worker's line on the board and Waiting on you show the
  reason, in a code span. The orchestrator clears it itself, or asks the owner with
  `orchid question ask ... --about task:T1`: the task waits for that answer as for a worker's own
  question, then is offered again. Only the orchestrator's or the owner's question ties a task so. While a question of its own, or its command's approval,
  is open, `orchid next` names that question; then it offers the task again in the same worktree. The relay
  of the owner's answers names the task, so the orchestrator goes on without another message.
- A worker that asked is never a failed attempt, even when the answer came before it ended.
- Silence never ends a worker: a long command starts no tool call. A worker whose session is open
  and has started nothing for `stallMinutes` stays running; the orchestrator is told once per silent
  stretch, spends no retry, and decides. Only the session's own end, or the orchestrator or owner
  setting it `abandoned` (workers may not), ends it: Orchid closes the session and offers the task
  again. A start is refused while any session is open in that folder.
- Orchid restarting ends the workers it ran: at start their tasks are offered again
  ("Interrupted by Orchid restarting", never a failed attempt), and an open question of theirs
  still holds the task until it is answered.
- The board says Orchid is idle with approved work only after 30 s with nothing running, and never
  while the orchestrator waits on its own question, a slot or usage pacing.
- One builder (`src/streams/worker-status.ts`) says what each worker does: the Discord board and
  `orchid status` show it, and the terminal (#539) can. It names a tool call by the program or file only, never
  a command's arguments, which may hold a secret. What workers do edits the board at most every 15 s.

An approval covers one agent's one command. The one exception: an ended worker's question, still open
or answered and unused, stands for the worker started after it, once, when the supervisor's own
`worker.started` records give both the same task and folder and the request is exactly the same
(command text, folder, what it does and would lose). Anything an agent wrote (its row's task) never
counts. Used, cancelled, or anything different, and the owner is asked again.
