---
description: Phase 1 owner lock. The hello bot drops every message whose author is not DISCORD_OWNER_ID, and every message from a bot, before any other handling.
topic: phase 1 owner lock
status: active
---
# 2026-12-04: Phase 1 owner lock

The hello bot drops every message whose author is not `DISCORD_OWNER_ID`, and every
message from a bot, before any other handling. The check lives in the shared bot code,
not in the discord.js adapter, so the fake exercises it too.
