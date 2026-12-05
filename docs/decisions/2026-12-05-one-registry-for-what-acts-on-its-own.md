---
description: Every part of Orchid that acts without the orchestrator or owner deciding registers in src/actors/registry.ts, with a switch, a kind and a trace mode.
topic: actor registry autonomous switches traces
status: active
areas: src/actors, src/daemon.ts
---
# 2026-12-05: One registry for what acts on its own

An inventory found 19 parts that act on their own (issue sync, auto-land, branch upkeep,
releases, update offer and restart, the approvals loop, skill retire questions, scheduled
jobs, the health sweep, account claims, the supervisor's timer, usage-limit pause and resume,
crash restart, reconcile, Discord sync, hooks, usage pacing). Each was built separately, many
left no visible trace, several had no off switch, and the approvals loop logged as "owner".

- **The registry** (`src/actors/registry.ts`, entry `src/actors/index.ts`) lists each actor
  with a name, a switch (`actors.<name>` in orchid.config.json, on by default, so behaviour is
  unchanged), a kind (development or plumbing) and a trace mode. The Idle trigger is the
  twentieth.
- **Each run goes through it.** The actor's entry point calls `actorRuns` (switch, then Idle for
  development) and reports with `trace`. The actors' own logic is unchanged; only entry points
  are wrapped. A run can override its kind: a scheduled summary is plumbing, a scheduled sweep
  development.
- **Traces.** An `actor.trace` event logged as the actor. Trace mode `activity` puts it in
  #activity through one batcher (one post or edit a minute); `ledger` keeps it out of Discord
  when the actor's result already has its notice, so an event gets one notice.
- **Honest attribution.** What the approvals loop does is logged as `approvals`, with the
  question and time of the owner's yes; the CLI's `apply` commands log as whoever ran them.
- **Hooks are safety rules, always on.** Their refusals and guards (landing, delete, skill
  writes, Discord, source edits) and the sandbox rewrite are not convenience actors: the hooks
  entry is listed as "always on (safety)", and the config refuses `actors.hooks: false`.
- **Extending.** Add an entry, wrap the entry point, trace what it did. A test checks that
  every actor is named in operations.md (generated from the registry) and configuration.md.
