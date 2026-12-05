---
description: Discord channels by id, in a category. Marc asked whether Orchid uses channel ids and wanted its channels in a category.
topic: discord channels id category
status: active
---
# 2026-12-05: Discord channels by id, in a category

Marc asked whether Orchid uses channel ids and wanted its channels in a category. Until now the
bot looked each channel up by name at every start and kept the ids only in memory, so renaming a
channel broke the next start.

- **Ids are saved** in the ledger (`discord.channels`), one set per project: the category, the
  four text channels and the tasks forum. Names are used only the first time, or by a chat
  client that cannot look ids up. The bot now does the find-or-create itself at start, so the
  daemon no longer calls `setupChannels` separately.
- **A deleted channel** (Discord's Unknown Channel error, 10003) is made again, and `#alerts`
  says so. Any other error is raised, not treated as a deletion, so a network blip never
  duplicates a channel. The board message id is reset, because it lived in the old channel.
- **The category** is `Orchid`, or `Orchid · <project>` when several projects share a
  server (the same rule as the prefixed channel names). A projects-file entry can set
  `category`, including `false`. Channels found by name and new ones go in. A channel the owner
  moves elsewhere stays there, unless `orchid discord setup` runs, which moves everything.
- discord.js calls used: `guild.channels.create({ parent })`, `channels.fetch(id)` and
  `setParent(id, { lockPermissions: false })` (v14). With `lockPermissions` false, a channel's
  own permission settings survive the move.
