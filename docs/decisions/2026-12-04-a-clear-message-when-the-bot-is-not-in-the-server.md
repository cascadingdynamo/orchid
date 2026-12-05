---
description: A clear message when the bot is not in the server. Marc's step 5 hit Unknown Guild (10004) and got a raw discord.js stack trace.
topic: clear message bot server
status: active
---
# 2026-12-04: A clear message when the bot is not in the server

- Marc's step 5 hit `Unknown Guild` (10004) and got a raw discord.js stack trace. A guild
  lookup that fails with 10004 or Missing Access (50001) now ends in one line that names
  the server ID and gives an invite link built from the application ID, with exactly the
  permissions the bot needs (`src/discord/invite.ts`). `npm run bot` prints it and exits 1;
  `orchid supervise` prints it through the CLI's usual error line.
- View Channels and Read Message History are now in the listed permissions and the invite.
  A fresh server grants them to @everyone, but a private channel would not.
