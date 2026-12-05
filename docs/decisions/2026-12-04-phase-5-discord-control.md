---
description: Phase 5 Discord control. The bot mirrors the ledger by polling its events (every 2 seconds) and remembers the last event it handled, so a restart does not repost history.
topic: phase 5 discord control
status: active
---
# 2026-12-04: Phase 5 Discord control

- **The bot mirrors the ledger** by polling its events (every 2 seconds) and remembers
  the last event it handled, so a restart does not repost history. Everything (CLI,
  hooks, buttons) writes to the ledger and the bot reacts, so there is one path.
- **Routing:** routine agent changes and checkpoints to #activity; blocked and stalled
  agents and questions to #inbox; failures, abandoned agents, orphan worktrees and
  context resets to #alerts; orchestrator chat to #orchestrator.
- **Questions** use their own options as buttons (up to 4) plus "Answer later", or
  Approve / Reject / Answer later when they have none. `/answer id text` covers free
  text. An answer from anywhere is passed to the orchestrator as a message.
- **Owner lock** on messages, buttons and commands. Others get a one-line refusal on
  buttons and commands (Discord shows an error otherwise) and nothing else.
- **ntfy fallback** fires only when a send to #inbox or #alerts fails, and once per
  question.
- **Forum:** one post per task, tags running/blocked/done created if missing, archived
  when done or dropped. Without a forum channel the bot alerts once and carries on.
