---
description: How plans, acceptance criteria and recorded corrections reach the worker and the done gate, and how issue changes reach the orchestrator.
topic: implementation continuity done when acceptance criteria self-check compaction dependencies issue change handoff
areas: src/ledger/selfcheck.ts, src/ledger/gates.ts, src/ledger/spec.ts, src/supervisor/workers.ts, src/supervisor/spawn.ts, src/github/running.ts
status: active
---
# 2026-12-21: Completion criteria stay with the task

Issue #423. An empty list used to satisfy a check for proof of every line. A spec could
also lose a requirement if an agent edited the plan, or a worker could lose sight of it
when Claude Code compacted the conversation.

## Decision

Use one reader for completion criteria. The plan gate asks for at least one testable
bullet under `## Done when`. At ready, save those lines and the spec's acceptance lines
together. Keep them in the implementer's system prompt alongside the plan path. A
verifier or blind reviewer still gets an independent brief. Only an owner or orchestrator
re-plan replaces the saved lines.

At done, require a nonempty list and a mapping to proof for each saved and current line.
The self-check blocks by default and keeps its existing owner override. The separate
acceptance gate still checks test ids in its configured mode. Spikes keep their learning
gate. For work Orchid admits directly into an approved stream, the admission record
identifies the PR findings to finish or the failure to reproduce. This covers work in
flight on upgrade. A completed task keeps the checks it had.

The supervised worker start and the Agent tool share the task gate for prerequisites.
In warn mode an agent must give a reason to start early. An acknowledgement for that
same warning still counts.

During issue sync, compare the linked issue's checklist, explicit completion lines and
recent comments while the task runs. Store fingerprints of comments so retries need
no extra messages and the handoff carries no raw forge text. Send a single
`handoff.requested` event for the task when the sync sees changes. The orchestrator
reads the thread, checks it against the owner's request and, if the brief changed,
stops the worker and re-plans. This keeps [sessions independent](2026-12-11-sessions-do-not-message-sessions.md)
and [the owner's request authoritative](2026-12-11-the-owners-request-is-the-authority.md).
