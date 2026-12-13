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

- **Which processes:** only by proof read from the process now, never by a pid on record. A root
  is a process that proves it is a dead daemon's session process, not one that only carries the
  right text:
  - on Linux, its starting environment carries the key of a session the ledger records
    (`ORCHID_SESSION_KEY`, which the ledger keeps only as a hash; every SDK session gets it);
  - or its parent is pid 1 and its arguments carry `--session-id=<id>` for such a session beside
    `--input-format stream-json` and `--output-format stream-json` (the Agent SDK always starts
    Claude Code with all three; checked in SDK 0.3.336's ProcessTransport). A
    daemon killed hard leaves its children to init: launchd on macOS, which has no other reaper.
    On Linux a subreaper (`systemd --user`) may take them instead, which is why the key is the main
    proof there.
  Then every descendant of a root, by parent pid, that started after its parent (on Linux, where
  /proc is read one process at a time, a "child" older than its parent is a later process on a
  reused pid).
- **Never touched:** this daemon, its ancestors (the keeper) and its own children (which may carry
  a key the daemon inherited from an old session's shell); any process under a live parent unless
  it carries a recorded session's key (Linux) or descends from a root; any process without the SDK's
  stream-json arguments unless it carries the key or descends from a root. So the owner's own
  `claude`, even one resuming a recorded session by hand with `--session-id=<id>` (under its shell,
  or left to init with `nohup`), a `grep -e --session-id=<id>`, or a shell whose quoted command
  holds that text (under its shell or left to init) keeps running. The one exception: a process
  left to init (pid 1 as parent) whose arguments carry a recorded session id together with both
  `--input-format stream-json` and `--output-format stream-json` is taken for a session process,
  whoever started it; the owner would have to start Claude Code by hand the way the SDK does, with
  that session's id. Another project's sessions are in another ledger.
- **How:** SIGTERM (git removes its lock files on it). After up to 3 seconds the table is read
  again, for children the targets started since the first read (still under a slow parent, or on
  Linux carrying the session's key after their parent died), which get SIGTERM too; at most three
  reads. Then SIGKILL for what still runs. Only these two signals: an earlier round froze targets
  with SIGSTOP first, and a read failing after it left them frozen (holding git's index.lock), so
  that was dropped (review 2). A child started after the last read, under a parent that died on
  SIGTERM, is missed on macOS.
  Each signal is sent only while the pid still names the process that was read, by its start as
  processStart reads it (src/fs/process-holder.ts), so a pid reused in between is never signalled.
- **When the look fails** (`ps` times out, say, on the first read or a later one): the start says
  so (a later one: the look was incomplete), the tasks are given back
  anyway (#660), and the session records are kept, so the next start looks again. Kept records
  name no one (a record of an ended session authenticates nothing); they only hold back carrying an
  ended worker's approvals to its successor until a start forgets them.
- **The terminal says it:** `Stopped N process(es) the earlier daemon's sessions left running (pid
  ...)`, counting only processes it signalled, and names any pid another user owns (refused) or that even SIGKILL did not end.
- Cost: nothing on a clean start (a clean stop forgets every record); after a crash two or three
  /proc passes (Linux) or `ps` runs (macOS) and the SIGTERM wait.

## Per platform

- **Linux:** /proc: arguments, starting environment (the key also finds a process that left the
  tree by double-forking, as long as it kept the variable), parent pid, start ticks and boot id.
- **macOS:** one `ps -ax -o pid,ppid,lstart,command` in a fixed locale and time zone. `ps -E` no
  longer shows other processes' environments (checked on Darwin 27.2), so only the `--session-id`
  flag with the SDK's stream-json arguments (and pid 1 as parent) and the process tree count: a command whose Claude Code already
  exited, reparented to launchd, is not found. A follow-up is to find those by their working
  folder inside a recorded worker's worktree.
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
