---
description: Read before changing how Orchid handles a worker that a cause in the machine stopped (src/streams/env-hold.ts), how a worker start is refused (spawnProblem, WorkerPool.start), how a held task is shown (statusLabel), or how a worker's end is judged (WorkerPool.finish, agentEnded). A cause in the machine holds work under one cause-keyed hold; it is never a failed attempt.
topic: environment hold cause sandbox can't start blocked infrastructure retry budget probe check again notice resume paused
areas: src/streams/env-hold.ts, src/supervisor/spawn.ts, src/supervisor/workers.ts, src/supervisor/supervisor.ts, src/streams/work-state.ts, src/streams/next.ts, src/discord/control.ts
status: active
---
# 2026-12-10: A cause in the machine holds work; it is not a failed attempt

Issue #500, on top of #498 (#510). In the owner's run every worker Bash call failed because the
sandbox could not start. Both workers still ended `done`, their task went to `verifying` with no
commit, the orchestrator set it blocked by hand, the feed offered 🔁 and said "See #alerts" with
nothing there, and the owner's 🔁 started another worker into the same failure: 37 Discord posts in
four minutes. Every rule downstream judged outcomes by session exit and task status, never by cause.

**Decision.** A cause Orchid recognises in the machine (first: the worker sandbox that can't start,
the `sandbox_failed` event from #498) opens a hold keyed by the cause, generalised from the
usage-limit hold (holdWork/resumeWork): `{cause, detail, since, tasks, question, checking}`, kept in
the ledger setting `env.holds`.

- The worker ends failed but is no attempt (`endedByEnvironment`, #510): no retry budget, no fresh
  agent. Its task goes paused and joins the hold in the same transaction, so whoever sees the task
  paused sees why.
- Every worker start asks one check, `envStartProblem`: spawnProblem (`orchid agent start`, the
  PreToolUse hook) and WorkerPool.start behind it, the one place a worker session is made. The heal
  timer offers no fresh agent while a hold is open, `orchid next` does not hand a held task back
  (it says why instead), and 🔁 on an older post does not retry a held task. The refusal names the
  cause, since when, and what to do, without a "Refused:" prefix (#334: callers add it once).
- The cause shows on the task itself: statusLabel gives "waiting: worker sandbox can't start (since
  07:40) — <what to do>", which feeds the thread's Status line, the board, `orchid status` and
  STATE.md. A held task gets no feed line and no 🔁; the blocked feed line no longer says "See
  #alerts", which nothing filled.
- One notice per cause: one Orchid question tagged and keyed `env:<cause>`, whatever number of
  tasks it holds. The agent's failure is not posted to #alerts as well. With `--no-discord` the
  notice is one terminal line with the question's number and how to answer it there.
- Resume goes only through a re-check: on supervise start, and when the owner answers the question
  "Fixed, check again". No command can be run in Claude Code's sandbox before a session starts
  (#510), so the probe is the next worker start, let through alone: the first held task is made
  ready for it, and every other start is refused until the probe's first Bash command has run.
  When it runs, the hold clears, the other held tasks come back ready and first (the orchestrator
  is told, as after a usage limit), in the same worktree and branch with their notes, nothing
  charged, and one "Resolved" line is posted. When the probe meets the same cause, the hold stays,
  with one reply to the owner's check (the question again, "Checked again: it still fails").

**Fallback for causes Orchid does not recognise.** An `orchid:implementer` whose session ends "ok"
without having reported (`orchid agent update --status done`, or its task moved on) counts as a
failed attempt, and a task goes to `verifying` only when its worker reported done. The implementer
brief always ends with that report; other worker types are not asked to make it and are unchanged.

**Also.** A new start owns its task (`owner_agent` moves to it), and #498's detector reads only the
first block of a tool result, which must be text.

**Not done.** No new retry system: the retry budget, heal and 🔁 are the existing ones, each told
about the hold. Only the sandbox cause exists; a new cause adds a name to `ENV_CAUSES` and its words.
