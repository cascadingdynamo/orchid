---
description: After v0.6.0 is released, roadmap feature work pauses for a bounded evaluation under #107 of whether Orchid's infrastructure is worth its cost and complexity; its findings inform the remaining roadmap before work continues toward v1.0. Necessary bug and security fixes stay allowed during the pause.
topic: evaluation harness value cost complexity v1 roadmap pause 107 measure mechanisms model capability task complexity duration
status: active
areas: all
---
# 2026-12-09: A bounded evaluation of Orchid before v1

## Decided

The owner set this as a standing project decision on 2026-12-09.

1. **When.** Once v0.6.0 is released, roadmap feature development pauses. A bounded evaluation
   under [#107](https://github.com/cascadingdynamo/orchid/issues/107) runs before work continues toward v1.0.
2. **What it answers.** Whether Orchid's existing infrastructure gives enough value for its cost
   and complexity. The infrastructure covered includes, for example, the ledger, the supervisor
   and context resets, worker streams, gates and reviews. The parts listed under How to read the
   results are never varied.
3. **What it is for.** Its findings inform the remaining roadmap: what to keep, simplify, switch
   on by context, or drop. It is not a development initiative of its own.
4. **Bounded.** The evaluation's plan names its questions, the configurations it compares, the
   tasks it uses and the usage it may spend. It ends with a written recommendation to the owner.
   As with any plan ([Plan from the owner's intent](2026-12-08-plan-from-the-owners-intent.md)),
   the owner approves it before the evaluation starts. Work the evaluation suggests becomes
   roadmap work only when the owner schedules it.
5. **What continues.** Necessary bug and security fixes are still allowed during the pause, under
   [What work Orchid takes on after the roadmap](2026-12-07-after-the-roadmap.md).

## How to read the results

- Measure each mechanism in context, not with one verdict. Its value may depend on model
  capability, task complexity and development duration. A mechanism that helps in one context
  can be unnecessary in another.
- Treat outside articles and their benchmarks as hypotheses to test, not as evidence that transfers to Orchid.
  #107 lists hypotheses taken from Anthropic's *Unhobbling agent harnesses*.
- The direction is strict on authority boundaries and verified outcomes, and as flexible as the
  evidence allows about how agents reach them. As models improve, Orchid should become less
  procedurally prescriptive, without giving up continuity, security, owner authority or
  independent verification.
- These are never an evaluation arm: the OS sandbox, the authority hook and permission callback,
  protected paths, owner-only records, required checks, owner approvals, and author ≠ verifier.

## Why

Orchid has added many mechanisms, and nothing yet measures whether they are worth their cost.
[Mechanisms earn their place](2026-12-07-mechanisms-earn-their-place.md) asks each mechanism for
evidence, but nothing yet measures Orchid itself as a harness (#107). Measuring between v0.6.0
and v1 tells the remaining roadmap which mechanisms to keep, change or drop before v1.
