---
description: Read before changing what happens when a worker ends with its task unfinished, what `orchid next` offers, or the line that shows each worker in Discord and `orchid status`.
topic: worker ended blocked waiting question answer paused task next status line heartbeat stalled session
areas: src/supervisor/workers.ts, src/streams/next.ts, src/streams/worker-status.ts, src/discord/control.ts
status: active
---
# 2026-12-11: A worker that waits for the owner gives its task back, and says so

Issues #615 and #600. A worker that asked the owner something and ended left its task `running` under
a worker that was gone, so nothing offered it again. And nothing showed what a worker was doing.

- An implementer that ends without finishing (it asked, or reported blocked) leaves its task
  `paused` with no owner: no new task state. While a question of its own, or its command's approval,
  is open, `orchid next` names that question; then it offers the task again in the same worktree. The relay
  of the owner's answers names the task, so the orchestrator goes on without another message.
- A worker that asked is never a failed attempt, even when the answer came before it ended.
- A worker marked stalled kept its session open and a replacement shared its folder. Its session is
  closed now, and a start is refused while any session is open in that folder.
- One builder (`src/streams/worker-status.ts`) says what each worker does: the Discord board and
  `orchid status` show it, and the terminal (#539) can. It names a tool call by the program or file only, never
  a command's arguments, which may hold a secret. What workers do edits the board at most every 15 s.

An approval covers one agent's one command, so a new worker's same command asks again. That is the
authority rule, unchanged.
