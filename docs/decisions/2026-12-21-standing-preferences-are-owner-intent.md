---
description: Direct standing preferences use the owner's keyed intent and appear below each session's role heading. A preference changes presentation or routine workflow, never authority or required verification (#424).
topic: owner intent preferences roleNote fresh session prompt worker private scope
status: active
areas: direction, authority, owner-gates, config, supervisor, context, discord, hooks
---
# Standing preferences are owner intent

An automatic checkpoint can lose a preference, and a fresh session may never search for an old
answer. The owner also needs to change a choice once without seeing both versions afterwards.
Use the [intent settings](2026-12-08-plan-from-the-owners-intent.md) with a key per role and
topic. The owner's explicit turn is the answer. No draft or confirmation question is involved.

Only the authenticated message's original words count, before any attachment, link, queued
delivery or system message. An edit counts on receipt. The offline command requires the owner's
own terminal. Even an approved Run button may use an agent's words and cannot set a preference.
The same owner watch that protects the purpose protects project preferences and the config's
`roleNote`. The note remains a default for the orchestrator and never creates a ledger entry.

Recognize complete communication and workflow sentences. Ordinary choices such as a progress
format, reply style, label or handoff detail have stable topics. A general instruction following
“always” is too broad to put into a future system prompt. Unsupported explicit requests and
unusable legacy role notes are reported. This deliberately limits free-form role notes.
Read stored choices through the same grammar, and state the safety boundary in the prompt.

Shared intent lives in `preferences.json` under `orchidUserDir`, using the
[private reader and writer](2026-12-08-private-files-one-folder-for-both-sides.md). Refuse a
folder inside any checkout. A concurrent writer or an unreadable file stops the update so it
cannot discard another answer. Overlay shared then project choices, with a role-specific
answer winning within each scope. The 2,000-character budget only triggers advice.

The supervisor supplies the two role prompts directly. For plain sessions the
[Claude Code hooks reference](https://code.claude.com/docs/en/hooks), checked on 2026-12-21,
documents `hookSpecificOutput.additionalContext` on `SessionStart` and `SubagentStart` and
the top-level `systemMessage` for a notice. Use it only for plain sessions and registered
workers to avoid repeating the block.

`test/direction/preferences.test.ts` covers receipt, a clear, replacement, scoped worker
sessions, refusals and a long block. The hooks, owner watch, config and private-file tests
cover the other entry points.
