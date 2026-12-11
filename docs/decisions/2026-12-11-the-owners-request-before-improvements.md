---
description: Why orchid next ranks work serving the owner's request or an accepted goal ahead of promoted improvements and review findings, and critical work ahead of interrupted work.
topic: rank order priority serves request goal promoted improvement critical paused orchid next
areas: src/ledger/rank.ts, src/streams/next.ts, src/ledger/context.ts
status: active
---
# 2026-12-11: The owner's request before incidental improvements (#624)

Approved by the owner on 2026-12-11 as items 5 and 6 of the #107 scope. In the link checker run
(#605) the question was how Orchid ranks work. `taskOrder` never read what a task serves, so at equal
priority an older promoted improvement or review finding went ahead of the owner's request.

- **One more key, no scores.** `taskOrder` ranks critical, then interrupted (paused), then
  objective work, then effective priority, then the order tasks were added. The key sits before
  priority because agents set priority freely: after it, an agent's priority 1 would beat the
  owner's request. Priority still orders work within each group.
- **What counts as objective.** The owner filed it, in Orchid or as their own forge issue
  (`issueAuthor`; an issue Orchid filed with the owner's login stays Orchid's); or it serves a goal or an owner request (or
  came from an issue), has no parent and never went through the inbox (a `task.promoted` event or
  a "promoted by the owner" `serves`), whatever an agent's `serves` says. A finish or merge-main
  task of a stream holding objective work counts too: finishing authorized work is part of it
  (#428). A task an objective task depends on inherits it, like priority.
- **Only a sort.** Blocked work, or work waiting on its dependencies, isn't in the list it sorts,
  so an improvement still starts while the request is blocked. Step 1 of `orchid next` (an open
  stream continues its own task) still runs before any new stream opens, so productive work isn't
  preempted. Integration pressure and `blockedBy` are unchanged.
- **Critical before interrupted, in both pressure states.** Before, `taskOrder` put paused work
  first and `orchid next` put critical first only under pressure. Now both put critical first.
