---
description: Several Orchids on one Discord server and bot token: a category per project, a machine-wide record of claimed channels, and each event handled only by the project that owns its channel.
topic: discord projects
status: active
areas: discord
---
# 2026-12-05: One category per project on a shared Discord server

Issue #22. Another project joins the server Orchid uses, run by its own `orchid supervise` on the same
machine and with the same bot token. Before this, a project with no saved channel id looked the
channel up by name across the whole server, adopted the other project's `#inbox` and the rest,
and moved them into its own category; and since both daemons receive every Discord event, both
would act on every button press, form and command.

The owner chose (2026-12-05): **one category per project, `Orchid · <project>`, with the same
channel names in each** (Discord allows duplicate names). So:

- **Claims.** A machine-wide record in the account database (`account.db`, next to the job
  queue; tables `discord_claims`, `discord_projects`, `discord_commands`) lists which project
  claimed which category and channel ids, per server. The first claim wins. A project never
  uses, adopts or moves an id another project claimed, even one it saved before the fix.
- **Names only inside the category.** With the record, a channel is found by name only inside
  the project's own category (anywhere unclaimed with `category: false`). A channel elsewhere is
  never adopted or moved; a missing one is created. The default category is
  `Orchid · <project>` for every project; an existing category is kept by its saved id.
- **Events.** Every inbound event (message, edit, thread reply, reaction, poll vote, button,
  dropdown, form, slash command) is routed by its channel: the channel, its parent (for a thread)
  or its category, looked up in the record. Only the owning project handles it; the others drop
  it before any handler runs. The discord.js adapter checks the same before acknowledging an
  interaction, and runs one listener per interaction kind, so an interaction is acknowledged
  once, by the process that answers it.
- **Commands outside every project.** Answered by exactly one running project, the one with the
  lowest category id (snowflakes sort by time, so the oldest): `/orchid status` shows its
  status; anything else gets an ephemeral "Use this in a project's channels." when more than one
  project runs. A project alone answers as before.
- **Registration.** The `/orchid` command set is registered when its hash differs from the one
  recorded for the server, or after a day, so two daemons do not register it on every start.
- **Presence.** The bot user is shared, so each project records its status line in the record
  and every daemon sets the same joined text (`my-app: 2 waiting · orchid: Idle`, at most 128
  characters). Both write the same text, so it does not flap. A project that has not reported for
  two minutes, or stopped, drops out.

Without the record (tests, a client with no account database), behaviour is as before. Several
projects in one process (`--projects`) use the record too, with their prefixed names.
