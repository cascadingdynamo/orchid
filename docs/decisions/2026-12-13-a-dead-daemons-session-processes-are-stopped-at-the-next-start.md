---
description: Read before changing what a daemon start does about sessions an earlier daemon left, or how Orchid finds or ends session processes. A start stops a dead daemon's session processes, found by session id or key and judged by pid and start time, before tasks are given back.
topic: crash kill -9 orphan session processes worker orchestrator restart sweep pid reuse start time
areas: src/process/session-orphans.ts, src/daemon.ts, src/authority/session-record.ts
status: active
---
# 2026-12-13: A dead daemon's session processes are stopped at the next start

Issue #661. A daemon killed hard (kill -9, the out-of-memory killer, its terminal gone) leaves
its session processes (the orchestrator's and each worker's Claude Code, and the commands they
started) running under pid 1. #660 settles the dead daemon's worker rows at the next start and
gives their tasks back, so an old worker could keep editing its worktree while a new worker started
in the same place. The owner's rule: ending stops agents.

## Decision

At start, where the daemon already forgets the earlier daemon's session records (it holds the
project's claim, or the project is watch-only with no live daemon), it first stops those sessions'
processes (src/process/session-orphans.ts), before the supervisor starts, gives tasks back or
starts any session:

- **Which processes:** only by proof read from the process now, never by a pid on record. A
  process whose arguments carry `--session-id=<id>` for a session the ledger records (the Agent
  SDK starts Claude Code with that flag, checked in SDK 0.3.336's ProcessTransport), or on Linux
  whose starting environment carries such a session's key (`ORCHID_SESSION_KEY`, which the ledger
  keeps only as a hash). Then every descendant of those, by parent pid, at the moment of reading.
  Never the daemon itself or its ancestors (the keeper). Another project's sessions are in another
  ledger; an owner's own `claude` has no recorded session id or key; neither is touched.
- **How:** SIGTERM (git removes its lock files on it), then SIGKILL after 3 seconds for what still
  runs. Each signal is sent only while the pid still names the process that was read, by its start
  as processStart reads it (src/fs/process-holder.ts), so a pid reused in between is never
  signalled.
- **The terminal says it:** `Stopped N process(es) the earlier daemon's sessions left running (pid
  ...)`, and names any pid even SIGKILL did not end.
- Cost: nothing on a clean start (a clean stop forgets every record); after a crash one /proc pass
  (Linux) or one `ps` (macOS).

## Per platform

- **Linux:** /proc: arguments, starting environment (the key also finds a process that left the
  tree by double-forking, as long as it kept the variable), parent pid, start ticks and boot id.
- **macOS:** one `ps -ax -o pid,ppid,lstart,command` in a fixed locale and time zone. `ps -E` no
  longer shows other processes' environments (checked on Darwin 27.2), so only the `--session-id`
  flag and the process tree count: a command whose Claude Code already exited, reparented to
  launchd, is not found.
- **Windows:** no process start reader (as for the claim in #660), so a pid cannot be told from a
  reused one: nothing is stopped, and when records exist the start says it cannot look and asks the
  owner to end leftover `claude` processes. The worker rows are still settled (#660).

## Not done, and why

- **Tying children to the daemon's life:** Linux's parent-death signal (PR_SET_PDEATHSIG) and
  Windows job objects need a native module, which the repo forbids. Starting sessions in their own
  process group or session would stop a terminal's Ctrl+C or hang-up from reaching them, which is
  worse when the daemon is killed with its terminal. Wrapping the Claude executable, or replacing
  the SDK's spawn (`spawnClaudeCodeProcess`), would mean taking over its stderr handling and its
  graceful stop. The sweep at start needs none of these.
- **Refusing to start while a process survives SIGKILL:** such a process is stuck in the kernel and
  cannot edit; the start names it and goes on.
- Unverified without a Claude login: whether a real Claude Code exits on its own when its stdin
  closes with the daemon. The sweep does not depend on it.
