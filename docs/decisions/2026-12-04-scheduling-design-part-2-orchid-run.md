---
description: Scheduling design, part 2: `orchid run`. orchid run <kind> [--task T] -- <command> waits for a slot, runs the command, and records the run in the project ledger's runs table: task, kind,...
topic: scheduling design run
status: active
---
# 2026-12-04: Scheduling design, part 2: `orchid run`

`orchid run <kind> [--task T] -- <command>` waits for a slot, runs the command, and records
the run in the project ledger's `runs` table: task, kind, command, cwd, branch, head commit,
whether the tree was clean (`.orchid/` excluded), exit code, start, end, duration, and a log
under `.orchid/runs/<id>.log`. `Ledger.passingRun(task, commit)` is the evidence the done
gate will look for: exit 0, clean tree, exactly that commit.

- **Machine-wide queue.** The doc's recommended default. The queue is one SQLite file per
  machine (`ORCHID_JOBS_DB`, else `$XDG_STATE_HOME/orchid/jobs.db`, else
  `~/.local/state/orchid/jobs.db`; `%LOCALAPPDATA%\orchid\jobs.db` on Windows). A slot is
  taken in a `BEGIN IMMEDIATE` transaction, so two processes never share one. Each project
  ledger keeps its own results.
- **Pools and kinds** come from `orchid.config.json` and merge over the defaults:
  pools `{test: 2, heavy: 1}`; kinds `commit` and `test` (pool test) and `build` (pool heavy,
  2400 MB free-memory floor, as the owner's other project's lock had). When projects disagree on a pool's
  size, the largest count among the queued jobs wins.
- **Order:** critical tasks, then tasks in `verifying`, then higher priority, then the kind
  whose median of its last 20 runs is shorter, then arrival.
- **Waiting:** gives up after `maxWaitMinutes` (default 20) with exit 75, the same as
  the owner's other project. Agents are told to start `orchid run` with the Bash tool's background option,
  because a Bash call times out first.
- **Dead holders:** each row records the `orchid run` pid plus its start time (Linux
  `/proc/<pid>/stat`), so a reused pid is not mistaken for the holder. When the holder is gone,
  the command's process group is ended and the slot freed. SIGINT and SIGTERM are passed on to
  the command's process group.
- **Re-entrant:** inside an `orchid run` (`ORCHID_JOB_HELD=1`) or with `CI` set, the queue is
  skipped, but the run is still recorded. Changed 2026-12-09 (#402): "on CI" now means `CI` is
  `true` or `1`, or `GITHUB_ACTIONS` is set (src/env/ci.ts, the one reading of it), so a leftover
  `CI=false` or `CI=0` in a shell no longer skips the queue.
- `orchid run --queue` lists holders and waiters. Refusing unwrapped test commands is part 3,
  with the enforcement modes; `enforcement` (default `warn`) is already in the config.
