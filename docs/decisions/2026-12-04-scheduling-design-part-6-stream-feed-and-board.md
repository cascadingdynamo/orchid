---
description: Scheduling design, part 6: stream feed and board. Posting as a stream: ChatClient.sendAs posts through one "Orchid" webhook per channel with the stream's display name plus the agent's kind ("Parser ·...
topic: scheduling design stream feed board
status: active
---
# 2026-12-04: Scheduling design, part 6: stream feed and board

- **Posting as a stream:** `ChatClient.sendAs` posts through one "Orchid" webhook per channel
  with the stream's display name plus the agent's kind ("Parser · implementer") as the
  username. It needs the Manage Webhooks permission; without it, or if it fails, the bot
  posts as itself with the name in bold. Per-stream avatars are not set.
- **Forum:** one thread per stream instead of one post per task. Its tasks, handoffs
  (agent started, finished, stalled), `orchid run` results and status changes are lines in
  that thread, in order; it is archived when the stream merges or is dropped. Tasks outside
  any stream keep a post each, as before.
- **Inbox cards:** each inbox item gets a card in #inbox with Promote, Merge into <duplicate>
  (when one was flagged) and Drop. Only the owner's presses count.
- New slash commands `/next`, `/streams`, `/priority`.
- In warn mode, #activity gets a daily tally of what block mode would have refused.
- **Dashboard:** a board per project with one row per stream (lane, status, current editor)
  and a column per stage (ready, running, verifying, done), the slot count against the cap,
  what waits outside streams, and a panel with the machine's `orchid run` queue.
  `/api/status` includes the board.
