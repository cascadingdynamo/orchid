---
description: Question types, and one control per type. Marc wanted polls, dropdowns, forms, reaction shortcuts, forum tags and a weekly review event (not voice notes), "clearly defined so agents aren't...
topic: question types control per type
status: active
---
# 2026-12-04: Question types, and one control per type

Marc wanted polls, dropdowns, forms, reaction shortcuts, forum tags and a weekly review
event (not voice notes), "clearly defined so agents aren't using different ways for me to
respond to every question".

- **The asker picks a type, Orchid picks the control.** `orchid question ask --type`
  confirm, choose, text or poll (migration 5 adds `kind`, `default_answer`, `expires_at` and
  `multi`). `src/ledger/questions.ts` holds the only mapping: confirm → Approve/Reject
  buttons; choose with 1 to 4 options → buttons; choose with 5 to 25 → a dropdown; text →
  an Answer button that opens a one-field form; poll (2 to 10 options, a required
  `--default`, `--expires` 1 to 168 hours, optional `--multi`) → a Discord poll. Bad
  combinations are refused at ask time. Without `--type`, questions with options are
  choose and without are confirm, so existing callers keep their buttons. `/orchid answer`
  works for all.
- **Polls.** A single-choice poll is settled by the owner's vote. A multi-choice poll,
  or one nobody votes in, is closed at its deadline on the next sync: the most-voted
  option(s), else the default. `question.poll_closed` records the counts.
- **Reactions are not answers.** They are two fixed shortcuts on Orchid's own
  #orchestrator posts, where the bot adds the emoji: ✅ on "waits to be merged" logs
  `stream.merge_approved`, which the supervisor relays to the orchestrator as "merge it";
  🔁 on "Blocked"/"Paused" puts the task back to ready and tells the orchestrator. Owner
  only, the matching emoji only, one use per post.
- **Forum tags for streams:** in progress, needs you (an open question from one of its
  agents or a plan approval, or a paused task), blocked, ready to merge, done. Recomputed
  on each sync and set only when they change.
- **Weekly review event.** With the weekly bug report, the bot creates an external
  server event an hour later, "Orchid weekly review", whose description holds the bug
  report, the usage line and the gates ready for block.
- **Agents cannot post to Discord themselves.** The PreToolUse hook refuses Bash and
  WebFetch calls that reach Discord's API or webhooks or use the Discord token variables,
  pointing at `question ask` and `orchid image`.
- The invite asks for Add Reactions, Attach Files, Manage Events and Pin Messages too, and
  the client adds the poll and reaction intents (not privileged) with partials for posts
  from before a restart. Each is best effort: without a permission that feature is skipped.
- Checked against the discord.js 14.28 API in node_modules: `poll` in `send`,
  `Poll.end()`, `Events.MessagePollVoteAdd`, `ModalBuilder`, `StringSelectMenuBuilder`,
  `guild.scheduledEvents.create` with an External entity.
