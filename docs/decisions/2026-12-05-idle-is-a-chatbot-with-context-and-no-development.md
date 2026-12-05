---
description: Idle mode keeps the orchestrator as a chatbot with its context and stops all development; Orchid enforces it, not the orchestrator. Marc confirmed.
topic: idle mode chatbot no development
status: active
areas: src/actors, src/supervisor
---
# 2026-12-05: Idle is a chatbot with context, and no development

Marc confirmed on 2026-12-05: in Idle the orchestrator stays on as a chatbot with its context
(no forced clear), and nothing develops. Requests he makes while idle are recorded to the inbox
for later.

- **Enforced by Orchid.** The supervisor refuses new workers (the Agent tool) in its permission
  callback; the CLI refuses an agent's `stream open`, worker registration and task starts;
  `orchid next` answers that Orchid is idle; development actors in the registry (auto-land,
  releases, the health sweep, scheduled development jobs) are held, and the supervisor hands
  no failed work to a fresh agent. The orchestrator is told, in its prompt and by one message
  when Idle changes, but nothing depends on its restraint.
- **Inbox.** Whatever an agent files with `orchid task add` while idle goes to the inbox,
  whatever status it asked for, so the owner's requests wait for him to promote them.
- **Running work finishes.** Idle stops new work only; nothing is interrupted.
- **Owner only.** `orchid idle` and `orchid idle off` refuse agents. The owner's own terminal
  commands still go through: they are his decision in the moment.
- **Ways in and out.** `orchid idle`, `/orchid idle`, and `idle.after` (a release tag; fires
  once per tag, so resuming does not send Orchid straight back). Out: `/orchid resume` (one
  command for "get going"), the notice's Resume work button, `orchid idle off`.
- **Distinct from pause.** `/orchid pause` stops the orchestrator; Idle keeps it talking.
- **State.** A ledger setting, so it survives a restart and every process sees it. Discord
  shows one notice per Idle period (edited when it ends) and "Idle" in the bot's status line;
  Waiting on you is unchanged. The disconnected-supervisor status, which used to read "idle",
  now reads "stopped", so the word means one thing.
