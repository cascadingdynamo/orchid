---
description: Agents can share pictures in Discord. Marc: "make it possible for an agent to pass a picture to discord".
topic: agents can share pictures discord
status: active
---
# 2026-12-04: Agents can share pictures in Discord

Marc: "make it possible for an agent to pass a picture to discord". `orchid image <file>
[--caption] [--task] [--stream] [--question]`:

- Only PNG, JPEG, GIF and WebP, checked by the file's first bytes (not only the name, and
  the name must match), up to 8 MB (under Discord's upload limit for bots). Only files inside
  the project root or a known worktree (streams', agents', the task's), after resolving
  symlinks, so an agent cannot post an arbitrary file from the machine.
- The file is copied to `.orchid/images/<n>-<name>` and logged as `image.posted`, so the
  upload survives a removed worktree and a bot that was offline; the bot uploads it on its
  next sync, like every other ledger event.
- Where it goes follows the feed design: with `--question`, #inbox (next to the card);
  otherwise the stream's forum thread (from `--stream` or the task's stream); otherwise
  #orchestrator. Orchid writes the caption: "Picture from <stream> · <agent> on **<task
  title>** (<id>): <the agent's one line>". A failed upload goes to #alerts with the local
  path.
- `ChatClient` gains optional `sendFile` and `postFileInThread`, with the fake recording
  file names. Worker rules and the orchestrator prompt say how and when to use it.
