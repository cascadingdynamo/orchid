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
  terminal prints that question, with how to answer it, as it prints every question (#495).
- Resume goes only through a re-check: on supervise start, and when the owner answers the question
  "Fixed, check again". No command can be run in Claude Code's sandbox before a session starts
  (#510), so the probe is the next worker start, let through alone: the first held task is made
  ready for it, and every other start is refused until the probe's first Bash command has run.
  When it runs (a command that succeeded, or failed with its own exit code; a refusal or other tool
  error is no verdict), the hold clears, the other held tasks come back ready and first (the
  orchestrator is told, as after a usage limit), in the same worktree and branch with their notes,
  nothing charged, heal steps put off during the hold run (unless their task has moved on to
  another agent since, such as the probe), and one "Resolved" line is posted.
  The pool claims the probe's slot only after every refusal, so a refused start never holds it.
  When the probe meets the same cause (its sandbox fails, or the pool finds no sandbox at all),
  the hold stays, with one reply to the owner's check ("Checked again: it still fails").
- Every other way a probe ends is one path, `probeUnresolved`: it ended or failed before a
  command ran, stalled, did not start, or was lost in a restart (the next start's re-check, and
  each tick for a probe no longer running). Its task goes back under the hold, paused and owned by
  no one, the slot is free, the end is not counted (`worker.probe_unresolved`), and the question
  is asked again, once ("The check did not finish …").
- The hold always has an open question while it is not being checked: an answer other than
  "Fixed, check again" (matched in any case), a dismissal or an expiry asks again on the next tick,
  and a held task's status never names an answered question.

**Fallback for causes Orchid does not recognise.** An `orchid:implementer` whose session ends "ok"
without having reported (`orchid agent update --status done`, or its task moved on) counts as a
failed attempt, and an implementer's task goes to `verifying` only when it reported done (a worker
session or a SubagentStop). Reporting blocked, or waiting on its own open question, counts as a
report. The implementer brief always ends with the report; other worker types are not asked to
make it and keep the old rules, `owner_agent` included.

**Known.** Holds are per project: two supervised projects on one broken machine ask one question each.

**Also.** A new implementer start owns its task (`owner_agent` moves to it), and #498's detector
reads only a Bash call's result, from its first block, which must be text.

**Not done.** No new retry system: the retry budget, heal and 🔁 are the existing ones, each told
about the hold. Only the sandbox cause exists; a new cause adds a name to `ENV_CAUSES` and its words.
