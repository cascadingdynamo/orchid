---
description: Orchid fills gaps in the underlying agent runtime and doesn't permanently own those capabilities; when Claude Code makes one reliably native, Orchid considers delegating to it and retiring its own, with the owner's approval and by archiving, never deleting.
topic: retire capabilities runtime redundant delegate claude code native
status: active
areas: all
---
# 2026-12-07: Orchid fills the runtime's gaps, and retires what the runtime takes over

The owner's principle: Orchid should be willing to retire its own capabilities when the underlying agent runtime makes them redundant. If a future Claude Code provides reliable native persistence, worker isolation or independent verification, Orchid considers delegating those responsibilities rather than keeping a competing implementation. Orchid's goal is to fill the gaps in the runtime, not to own those capabilities permanently.

**What Orchid owns today, and the gap each fills.**

| Orchid capability | Gap in the runtime it fills |
| --- | --- |
| Ledger, checkpoints and handoffs | Continuity across context resets and crashes |
| Planning from the roadmap and issues | Turning intent into coordinated work |
| Stream worktrees and the OS sandbox | Isolated concurrent work |
| Reviewer role and checks before merge | Verification independent of the author |
| Daemon socket, roles and permission rules | The owner's authority over agents |
| Usage-limit waits and resume | Working within subscription limits |

The list follows [architectural completeness](2026-12-07-architectural-completeness.md). Keep it current when Orchid gains or loses a capability.

**How it's applied.**

- When Orchid moves to a new Claude Code version, compare its release notes with the table. A native feature that covers a row is a candidate to delegate to.
- A candidate is retired only when the native feature is shown to be reliable for Orchid's use (tests, and a real run), not when it first appears.
- Retiring needs the owner's approval, like any retirement. The old code is archived, never deleted, and the change names what Orchid now relies on instead.
- Before adding a new capability, check whether the runtime already offers it. Prefer configuring the runtime to building beside it.
