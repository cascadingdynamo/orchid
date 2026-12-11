---
description: Read before changing how a blind review finding becomes work, the pre-merge round rule, or what an inbox card shows. Findings go through admission; only corrections become work or hold a PR; cards carry relevance, impact and the orchestrator's recommendation.
topic: review finding admission relevance correction improvement inbox card recommendation pre-merge rounds root cause follow-up cap
areas: src/streams/blind-review.ts, src/streams/pre-merge.ts, src/direction/admit.ts, src/direction/serves.ts, src/direction/inbox-card.ts, src/discord/control.ts, src/cli/honesty.ts, src/cli/app.ts, plugin/agents/reviewer.md
status: active
---

# Review findings go through admission

Date: 2026-12-11. Issue #623, from the owner's approval on #107 (items 1-3).

## Context

In the link checker run, the blind review's findings skipped admission: each became an inbox
task with no relevance, impact or recommendation, one of them (`--timeout` overflow) in URL
checking the owner had excluded, and the owner promoted all four in seconds. Pre-merge review had
no bound and the reviewer prompt said "repeat until a round finds nothing".

## Decision

- `recordFinding` files through `fileTask` (direction/admit.ts), the path `task add` uses. Each
  finding states its relevance (request, plan, security: a correction; improvement, outside: not),
  impact and root cause. Its id form (PRE-/REV-) stays reserved: `fileTask` takes `generated` from
  Orchid's own generator only.
- A correction is admitted under the existing exception for a proven failure in the parent's own
  work. Two widenings, both limited to the blind review's finding (only the registered reviewer
  or the owner records one): the reviewer's reproduction counts as the proof, and the parent may
  serve the owner's request as well as a goal (found up its parents, so a fix of a fix keeps its
  authority). After landing, the post-merge review of that same merged stream still admits it,
  as planned work with no stream: that review is part of the stream's landing. The claim is the
  stream, the reviewed head and the root cause.
- Everything else waits in the inbox under Next release and never holds a PR; the pre-merge
  verdict is `issues` only for a correction. A finding naming the root cause of an open one joins
  it.
- The follow-up cap does not pause a done parent: there is nothing left to pause, so findings on
  landed work go to the owner one card each.
- The orchestrator's recommendation is stored per inbox item with `task update --recommend
  --why` (the fields questions have) and drawn on the card and in `task list`.
- From round 3 (#339) the owner hears, once per change, only of an open unmet requirement,
  security or critical defect, in #alerts; plain plan corrections continue without a notice.

## Guarantees kept

A worker can't make work by calling a finding a correction: `review finding` is refused to anyone
but the bound reviewer or the owner (reviewCaller). Corrections are never downgraded: an unmet
request and security defects always block. `task update --recommend` is refused to workers.
