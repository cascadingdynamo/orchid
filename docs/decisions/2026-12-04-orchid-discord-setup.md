---
description: `orchid discord setup`. Marc's step 5 stopped on a server with no #inbox.
topic: discord setup
status: active
---
# 2026-12-04: `orchid discord setup`

- Marc's step 5 stopped on a server with no `#inbox`. `orchid discord setup` now creates
  whichever of `#inbox`, `#orchestrator`, `#alerts`, `#activity` and the `tasks` forum are
  missing, using the bot's Manage Channels permission, and says which it could not create
  (a forum needs Community mode). It never renames or deletes a channel.
  `ChatClient.createChannel` is optional, with a fake.
