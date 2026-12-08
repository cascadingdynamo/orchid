---
description: Orchid is architecturally complete when it reliably keeps continuity across resets and crashes, turns intent into coordinated work, runs concurrent tasks isolated, verifies independently, enforces the owner's authority, stays within usage limits, and runs for long periods without maintenance of Orchid itself.
topic: architectural completeness definition done criteria
status: active
areas: all
---
# 2026-12-07: When Orchid is architecturally complete

The owner's definition. Orchid is architecturally complete when it can reliably:

1. Maintain project continuity across context resets and crashes.
2. Translate human intent into coordinated engineering work.
3. Execute concurrent tasks with appropriate isolation.
4. Independently verify implementation and integration.
5. Enforce human authority and permission boundaries.
6. Operate within subscription usage limits.
7. Run for extended periods without requiring maintenance of Orchid itself.

**How it's used.**

- "Reliably" is shown by evidence: tests for each capability, and real runs on real projects, not by the feature existing.
- Under [what work Orchid takes on after the roadmap](2026-12-07-after-the-roadmap.md), an architectural change must fix a measured shortcoming. A shortcoming is a place where Orchid falls short of one of these seven, with the evidence linked.
- A change that serves none of the seven is not architectural work. It is a feature (deferred by default) or a fix.
