---
description: Why Claude Code's tools for listing and messaging other sessions are off in every Orchid session, and how the orchestrator reaches a worker instead.
topic: ListAgents SendMessage other sessions sockets worker message
areas: src/supervisor/session-start.ts, src/supervisor/permissions.ts, src/authority/sandbox.ts
status: active
---
# 2026-12-11: Sessions don't message sessions (#602)

Claude Code's `ListAgents` showed agents your other projects' sessions, and `SendMessage` could reach
them. Claude Code runs both without asking Orchid.

- `ListAgents`, `SendMessage`, `SendToProject` and `SendToProjectContext` are on `disallowedTools` in the one session
  builder, so no session has them, and the permission check refuses them too. Run against Claude
  Code 2.1.336 and 2.1.345 with a stand-in API: both tools were offered before, neither after.
- `RemoteTrigger` (your cloud routines and their run logs) and `Projects` (a claude.ai Project's
  docs) are off for the same reason, by the SDK's types. `CronCreate` and its kind stay: they
  schedule prompts in the session itself.
- Claude Code's socket folders (`/tmp/cc-socks*`, `/tmp/cc-daemon-<uid>`) are hidden there or not
  yet. `/run/user/<uid>/cc-socks` and `~/.claude` already were.
- The orchestrator reaches a worker through its brief and the stream's notes, both recorded. A
  running worker isn't sent anything. Results come back as before, and so do Explore's and Plan's.
