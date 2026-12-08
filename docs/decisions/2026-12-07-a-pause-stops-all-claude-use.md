---
description: The owner's pause (/orchid pause, orchid pause, --all) stops all Claude use through the usage limit's own stop and resume path, holds every actor but the safety hooks and the Discord sync, and is lifted from the terminal too; it reuses the owner-only registry and the confirm-in-Discord rule.
topic: pause resume owner terminal stop all claude use
status: active
areas: src/actors, src/authority, src/cli, src/supervisor, src/daemon
---
# 2026-12-07: A pause stops all Claude use

Issue #120: a pause lived in the ledger and only Discord's /orchid pause and /orchid resume changed
it, so an owner running `orchid supervise --no-discord` could not lift one. While fixing it the
owner widened what a pause means (2026-12-07): it must stop all Claude use, not only interrupt the
orchestrator's turn, since the session stayed open and its workers carried on.

## Decision

- A pause takes the usage limit's path. `enterLimit` and `resumeFromLimit` now share
  `stopWork` (close the session, its workers with it; mark running tasks and agents paused; save
  a checkpoint) and `resumeWork` (tasks back to ready, agents abandoned). The owner's pause uses
  them with no reset timer: only a resume lifts it, and the fresh orchestrator is told to pick up
  the interrupted tasks first. The interrupted work is kept in the ledger (`paused.work`), so it
  survives a restart.
- A pause holds whatever stopped first. Started paused, the supervisor still loads a saved usage
  limit (its timer off), and a resume before the limit's reset goes back to waiting for it rather
  than starting a session into the limit. A pause lifted with `orchid resume` while Orchid was
  stopped is picked up at the next start the same way a resume would. `launch()` itself refuses
  while paused, so no path (a clear or crash restart finishing mid-pause, a terminal pause the
  minute timer has not seen) starts Claude, and pause and resume run one at a time.
- While paused, `actorHeld` holds every actor except `hooks` (safety) and `discordSync` (so the
  owner sees where things stand and can resume): nothing runs on a timer. The supervisor's timed
  snapshots skip too.
- `orchid pause` and `orchid resume` write the same stored pause. They are one more entry in the
  owner-only registry (`OWNER_ONLY.pause`), so agents are refused and, while a daemon runs, a
  terminal command asks for confirmation in Discord like every owner-only command; Run executes it
  in the daemon, which then has the supervisor follow the stored pause at once (`noticePause`, also
  checked each minute). With `--no-discord` running, the command refuses as every owner-only one
  does: stop Orchid, run it, start again. No new authority rule was added.
- `--all` runs the command in each project the account database has recorded (the `claims`
  table every supervised project writes), each judged on its own, so a supervised project asks in
  its own #inbox. Discord's grant from one project is not carried to another, whose watch would
  take the write for forged.

## Consequences

Pausing costs the orchestrator its context, as the usage limit does; the checkpoint carries it.
A project first supervised while already paused is not recorded for `--all` until it runs
unpaused once, since account claims are an actor and hold while paused.
