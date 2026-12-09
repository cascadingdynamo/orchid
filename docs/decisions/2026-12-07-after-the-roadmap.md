---
description: Once the roadmap's phases are done, bug and security fixes are always welcome, reliability and maintainability work needs evidence, new features are deferred by default, and architectural changes need research or a measured shortcoming.
topic: after the roadmap policy new work features architecture
status: active
areas: all
---
# 2026-12-07: What work Orchid takes on after the roadmap

The owner set this policy for when the roadmap's phases are done:

| Kind of work | Policy |
| --- | --- |
| Bug and security fixes | Always welcome |
| Reliability and maintainability improvements | Supported by evidence |
| New features | Deferred by default |
| Architectural changes | Driven by research or measured shortcomings |

**What it means in practice.**

- A bug or security fix needs no case beyond the bug itself (reproduced, as the evidence rule already asks).
- A reliability or maintainability change names its evidence: a reproduced failure, a measured cost, or a recurring problem with links. It follows [mechanisms earn their place](2026-12-07-mechanisms-earn-their-place.md); numbers there are decision support, not targets.
- A new feature is filed as an issue and waits. It becomes work only when the owner schedules it.
- An architectural change cites the research it rests on, or the measured shortcoming it fixes, in its issue before work starts.

Agents planning work apply this when choosing what to start; an item that doesn't fit is filed and left for the owner.

## Amended 2026-12-07: Orchid stops by itself when the roadmap is done (#130)

The owner asked that Orchid decide it is done and stop. No new mechanism: when `orchid next`
finds nothing left, nothing is open and the forge confirms every ROADMAP task's issue is closed,
Orchid enters Idle as the `roadmap done` variant ([guide](../guide/actors.md#maintenance-when-the-roadmap-is-done)).
It applies this policy in code: fix-lane work (bug and security fixes, critical tasks) still
starts, open PRs still land and release, and everything else is refused.

**Amended 2026-12-09** ([Working hours, and Maintenance](2026-12-09-working-hours-and-maintenance.md), #415):
this variant is now called Maintenance, and fix-lane work goes through in two steps. A checking
agent may reproduce any bug or security fix; the fix itself starts only once it is reproduced (or
it is a forge issue whose repro gate requires that first). Choices made building it:

- A ROADMAP task is a task of a roadmap phase or section, as the roadmap view counts them, less
  fix-lane tasks, so a fix filed under a milestone neither blocks entering nor ends the Idle.
- A ROADMAP task without an issue counts as done by the ledger; one with an issue needs the forge.
  An unreachable forge means Orchid keeps working and says so once.
- After the owner resumes, the same set of ROADMAP tasks does not re-enter it (as `idle.after`
  fires once per tag).
- No ROADMAP file, or one with no ROADMAP task, never enters it: nothing planned is not done
  (owner, in review).
- It ends when any work that is not a fix is queued: a new ROADMAP task, a task the owner adds
  or promotes from the inbox, or an untasked roadmap section. A ROADMAP issue synced from the
  forge lands in the inbox like any synced issue, so it ends the Idle once the owner queues it.
- A stream is fix work only when every task it names is (the `--lane` flag does not count); a
  worker only when its task is.
- Every forge's issue lookup tells "can't reach" from "not found" (HTTP 404) in one place
  (`getIssue` in src/github/issues.ts); the roadmap check asks strictly, so an unreachable forge
  is said once and an error never counts as closed.
