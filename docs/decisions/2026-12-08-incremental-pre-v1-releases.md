---
description: Before v1, releases follow verified progress on main; independent work runs in parallel and nothing waits or idles to make a version; phases order dependencies, not gates; v1.0.0 needs the owner's OK and comes after the roadmap is done and every open bug issue is resolved (amended 2026-12-09: every supported mode's documented guarantees hold, and a bug is resolved when fixed or labelled hardening).
topic: releases versions pre-v1 phases parallel work v1.0.0 roadmap order
status: active
areas: all
---
# 2026-12-08: Incremental pre-v1 releases

The roadmap said "keep the order: earlier phases unblock later ones", and CLAUDE.md said to work
"phase by phase". Both could be read as gates: a phase finishing before the next one starts, and
a release waiting for a phase to end. Read that way, independent work could wait behind unrelated
tasks, and verified fixes on main could wait for a version.

Decision (owner, 2026-12-08):

- **Releases follow verified progress on main.** A 0.x minor or patch is cut when verified work
  lands, through the usual `release/<tag>` PR.
- **Independent work runs in parallel.** A task waits only for the work it depends on. The phase
  order in ROADMAP.md shows those dependencies; it is not a gate.
- **No artificial serialization or idling for a version.** Work is never held back, and no slot is
  left idle, to line up a release.
- **v1.0.0 needs the owner's OK.** It comes after the roadmap is done and every open bug issue is
  resolved. Amended 2026-12-09 (#317,
  [OS isolation is the control](2026-12-09-os-isolation-is-the-control.md)): v1 comes after the
  roadmap is done and every supported mode's documented security, correctness and reliability
  guarantees hold. A bug is resolved when it is fixed, or labelled `hardening` with a comment
  naming the documented guarantee it doesn't break.

Consequences: 0.x minors and patches appear as verified work lands, so versions move faster than
phases. Version numbers say nothing about which phase is done; the roadmap and the milestones do.
v1.0.0 is the one release that needs the owner.
