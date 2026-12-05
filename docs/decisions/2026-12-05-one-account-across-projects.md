---
description: One account across projects. Marc approved multi-project hardening.
topic: account across projects
status: active
---
# 2026-12-05: One account across projects

Marc approved multi-project hardening. Phase 6 already ran several projects in one process, with
one bot and one machine-wide job queue (the heavy-job lock included). What was missing:

- **The usage budget was per project.** Each project paced only by readings from its own
  session, and each could use its full `maxStreams`, so two projects on one login could
  together use twice the cap. Now `orchid supervise` sets `ORCHID_ACCOUNT_DB`
  (`~/.local/state/orchid/account.db`, next to jobs.db), and sessions inherit it. The supervisor
  writes readings and a reached limit there. `usageBudget` takes the newest reading per window
  from any project, and treats the account's limit as its own.
- **Slots across projects.** Each project saves a claim: open streams, waiting work, share,
  priority and maxStreams. The daemon refreshes it every 5 minutes, and a claim older than 15
  minutes is ignored, so a stopped project does not hold slots. `canOpen` asks the account
  after the project's own checks. Free slots are ranked by how far a waiting project is below
  its weighted fair share, then by priority, and a project opens only when fewer projects are
  ahead of it than there are free slots. We considered a strict-priority rule, but it can starve
  a low-priority project; weighted shares guarantee each one a part, and priority settles ties.
  Borrowed slots are never taken back: streams are not preempted.
- **Hermetic tests.** Without `ORCHID_ACCOUNT_DB`, which no test sets except the account tests,
  a project paces alone as before.
- **`/orchid status`** gained a `project` option and a line per project. A command used in a
  channel no project owns is answered once, by the bot that registered the commands.
