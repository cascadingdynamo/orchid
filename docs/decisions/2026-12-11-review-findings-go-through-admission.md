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
- Before merge only, a correction is admitted under the existing exception for a proven failure in
  the parent's own work, inside the stream under review. Two widenings, both limited to that case
  and to the blind review's finding (only the registered reviewer or the owner records one): the
  reviewer's reproduction counts as the proof, and the parent may serve the owner's request as
  well as a goal. After landing every finding waits in the inbox with the follow-up cap, so a
  label never makes work alone and fixes of fixes don't loop into new work. The claim is the
  stream, the reviewed head and the root cause.
- Everything else waits in the inbox under Next release; the pre-merge verdict is `issues` only
  for a correction. A second party checks the label: a pre-merge PR waits until the orchestrator
  has recommended on each inbox finding, or marked it a correction (`task update --correction`,
  one stored mark), which sends it to the stream as a fix.
- A finding naming the root cause of an open one joins it, at the graver relevance (security,
  request, plan, then the rest), and its evidence is shown with the first's.
- The follow-up cap does not pause a done parent: there is nothing left to pause.
- The orchestrator's recommendation is stored per inbox item with `task update --recommend
  --why` (the fields questions have) and drawn on the card and in `task list`.
- From round 3 (#339) the owner hears, once per change, of any open correction found before
  merge, in #alerts. Findings carry no severity, so there is no separate critical rule.

## Guarantees kept

A worker can't make work by calling a finding a correction: `review finding` is refused to anyone
but the bound reviewer or the owner (reviewCaller), and a correction becomes work without the
owner only inside the stream already authorized. `task update --correction` is refused to workers. Corrections are never downgraded: an unmet
request and security defects always block. `task update --recommend` is refused to workers.
