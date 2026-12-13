---
description: Every task names the owner goal, request or evidenced bug it serves; only the owner sets goals; sweeps write notes; Not now; ratchet bars apply from where a branch started.
topic: what the work serves
status: active
areas: src/direction, src/maintenance, src/discord
---
# 2026-12-05: Work serves an owner goal

Marc, after the first self-run: Orchid was "working on wrong things": hardening for its own
sake, metric findings such as "split handlers.ts" from file-size sweeps, ADR churn, follow-ups it
gave itself, and about half of it reworked. His second concern after reliability. Issues #85 and
#86.

Decided:

- **Every task names what it serves**: a release goal, an owner request (a link to the Discord
  message or issue), or an evidenced bug. An agent's task without one, every follow-up, and
  everything the supervisor files itself (sweep findings, recurring bugs) go to the inbox under
  "Next release" and do not start until the owner promotes them. A task the owner adds is their
  request. The goal is the existing milestone (roadmap phase); a fuller release view comes later.
- **Only the owner sets goals** (#85). An agent's `orchid goal set` becomes an owner-action
  question: one button sets it as the owner, so the recommended answer is one tap. The ledger
  keeps who set each goal; every change is an event with its actor.
- **Evidence rule.** A problem Orchid finds becomes a task only with a reproduced failure: a
  failed `orchid run`, a bug class with real hits, or the command and the wrong result it showed.
  Otherwise it is a note in the weekly report.
- **Metric sweeps are notes.** File size, duplication, missing tests and stale docs go in a
  short weekly report in #activity, never in the inbox, never a poll. Old polls the owner
  already answered still count.
- **Why this, why now + Not now** (#86). Each stream's forum post and its first #orchestrator line
  open with what it serves (the #orchestrator half replaced by 2026-12-13-a-worker-start-has-one-notice). Not now moves its open tasks to Next release, drops the stream, tells
  the orchestrator to stop its worker (a message, not an interrupt, which would end every stream's
  worker in that turn), and archives its branch as refs/archive/ while keeping it.
- **Precision**: the share of Orchid-found tasks fixed rather than dropped, as a badge on the
  board and the status page.
- **Ratchet** (Marc's decision the same day). Bars tighten only when work lands on main, and a
  branch is judged against the bars where it started, so a tightened bar applies only to branches
  started after it. Exceptions for warn-only metrics are recorded with their reason without asking;
  only blocking metrics (type and lint errors) ask. "Where it started" is the parent of the
  branch's first own commit, not the merge base: Orchid merges main into every open stream after
  each merge, which moves the merge base and would apply new bars to old branches.

Storage: goals, each task's `serves` and who found it are kv entries (like a task's kind), so
there is no ledger migration while other branches add theirs. A column can replace them later.
