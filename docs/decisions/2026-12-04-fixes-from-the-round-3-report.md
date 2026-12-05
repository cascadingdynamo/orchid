---
description: Fixes from the round 3 report. Marc's report (PR 2 comment) was from commit 1b24552, before the plan, slot and feed fixes above.
topic: fixes round 3 report
status: active
---
# 2026-12-04: Fixes from the round 3 report

Marc's report (PR 2 comment) was from commit 1b24552, before the plan, slot and feed fixes
above. Its other findings:

- **Roadmap never read.** With only the pre-seeded drill task in the ledger, `next` said
  "Nothing is ready. The roadmap may be done." and the orchestrator believed it. `next` now
  compares ROADMAP.md's leaf sections (headings of level 2 or deeper with no sub-heading)
  with the tasks' `--ref`s. Sections no task refers to, unless marked done (✅, `[x]`,
  `(done)` or a first line "Status: done"), give a `roadmap` action that lists them and says
  how to add them. It comes after continue, open and plan, before "wait". The first-run
  prompt now says to add every roadmap section as a task first, even when the ledger already
  has tasks.
- **Idle stream, waiting tasks in its area.** An open stream with no unfinished task and no
  editor is offered a ready, unstreamed task whose plan's `## Files` names a path the stream
  owns. `orchid next` moves the task into the stream and says so. This comes before opening
  a new stream, so related work stays on one branch.
- **Crash on stop.** `ControlBot.stop()` now sets a stopping flag and waits for a sync that
  is under way, so the daemon closes the ledger only after it. A timer that fires after
  stop does nothing.
- **`/status` clashed with another app's.** Every command is now a subcommand of one
  `/orchid` command (`/orchid status`, `/orchid next` and so on), registered per guild.
  Registering replaces the old bare commands. Messages and the README say `/orchid …`.
- **Duplicate questions.** `orchid question ask` returns the open question from the same
  asker that shares most of its words (Jaccard 0.6 or more), instead of filing another.
- **Stalled agent after its task was done.** When a task moves to done, agents on it still
  marked stalled are set to done ("finished by another agent").
