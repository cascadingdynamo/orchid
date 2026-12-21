---
description: Keep release commitments in one owner-controlled roadmap and check the chosen tag against landed work.
topic: release commitments milestones roadmap purpose working hours
status: active
areas: src/release, src/orchestrator, src/authority, src/github, src/supervisor
---
# 2026-12-21 – Keep decisions with the current plan

[Issue #422](https://github.com/cascadingdynamo/orchid/issues/422) records how v0.5.1
and v0.5.2 left required work behind even though the ledger still held the tasks.
The owner combined the subsequent patch plans into v0.6.0, with #415, #256, #319 and
#339 in scope. Later gates such as [#605](https://github.com/cascadingdynamo/orchid/issues/605)
applied to a particular release. The [changelog](../../CHANGELOG.md) records what shipped.
Past plans belong in history so the roadmap always names the work ahead.

## Decision

Keep a single [release list](../guide/releases.md#release-commitments) in the configured
roadmap, alongside the purpose. Only the owner changes either section. A row joins a
release tag to a task ID or linked issue number. This also works offline and leaves
each forge issue free to keep its phase milestone. The sync honors changes and removals
on the forge. A local goal on a task filed without a forge milestone stays local until
the forge assigns one.

Reuse the ledger's landed and verified states. No release row grants a task status,
permission or exception to review. Without a matching task the owner can identify an
existing landing by its full commit ID. Check both a named commit and each recorded
landing against the release target. A release PR may predate work that has since landed.
The owner can also defer, change or withdraw a commitment with an explanation. Follow
explicit destination tags per item and reject cycles because they leave the work with
no destination. The ledger remembers
required IDs per tag so deleting a row or recategorizing it as optional cannot waive the
agreement. The roadmap is the only source of the owner's current decision.

Check the chosen tag before a release and again after checks, including before a pending
release PR merges and before its commit is tagged. Other tags can proceed independently,
as decided in [Incremental pre-v1 releases](2026-12-08-incremental-pre-v1-releases.md).

A fresh orchestrator compares headings, completion criteria and release entries against
the previous session, ignoring order. The comparison prompts reconciliation without
editing tasks or choosing a replacement for an ambiguous rename. The existing
[working-hours notice](2026-12-09-working-hours-and-maintenance.md) adds one reminder
to revisit the plan when work resumes. Routine transitions stay quiet for the owner.
