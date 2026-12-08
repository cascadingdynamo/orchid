---
description: A fresh orchestrator and STATE.md list a bounded SQL selection of tasks (in-flight work, built-not-landed, ready and planned, the dependencies of unfinished tasks other than inbox ideas, the last 10 finished, inbox ideas last; capped at 60, never cutting in-flight work) plus one history line of counts, so the prompt stays the same size however long the history; `orchid task list` pages through the rest, and `task add` notes a likely duplicate of finished work (#247).
topic: bounded initial context prompt STATE.md task table history task list duplicates
status: active
areas: src/ledger, src/orchestrator, src/cli
---
# 2026-12-08: Bounded initial context for fresh sessions

Issue #247. The owner's principle: bounded initial context, unbounded persistent knowledge. A
project with ten years of history should not need much more starting context than one with ten
weeks, for a comparable active workload. The owner made it a v1 requirement and gave the go-ahead
on 2026-12-08.

## Evidence

The investigation built ledgers through the ledger API with a fixed active workload and growing
history. Only one prompt input grew: the task table, about 29 tokens for every task ever. The
same table is STATE.md. Measured again here with the regression fixture
(test/orchestrator/history-ledger.ts), before the change:

| history tasks | prompt tokens | `buildOrchestratorPrompt` | `snapshot()` |
|---|---|---|---|
| 50 | 4,518 | 42 ms | 39 ms |
| 2,000 | 44,465 | 509 ms | 610 ms |
| 10,000 | 212,597 | 2,283 ms | 2,073 ms |
| 50,000 | 1,080,105 | 21.4 s | 36.6 s |

At about 280 tasks a fresh orchestrator passes the boundary-clear threshold on a 200k window, so
the large prompt reloads at every task boundary; past about 6,900 tasks it does not fit at all.
`snapshot()` runs on every CLI write and every SubagentStart and SubagentStop, so its cost was paid
on every spawn too.

## Decision

### The selection

**Deterministic selection in SQL** (src/ledger/context.ts, `contextTasks`). No model calls, no
embeddings, no new subsystem. The task table of the prompt and STATE.md lists, in this order and
without repeats:

1. **In flight:** paused, running, verifying and blocked tasks, in `orchid next`'s rank order
   (src/ledger/rank.ts, now shared with `next`: paused first, then critical, then effective
   priority, then the order added).
2. **Built, not landed:** done tasks on a stream that is still open, with no landing recorded.
   Bounded by the open streams, so ranking it above queued work costs little, and many ready
   tasks cannot hide work that only waits to land. A done task with no stream and no landing is
   not in this group: it shows as "built" only while it is among the last 10 finished.
3. **Queued:** ready and planned tasks, in the same rank order.
4. **Dependencies:** the tasks an unfinished task other than an inbox idea depends on directly
   (`json_each(depends_on)`), done or dropped. A dropped dependency is listed too, since it
   explains why the task waits. An inbox idea's own dependencies are not picked: ideas are
   unbounded, and 70 ideas each naming a different finished task would push all recent history
   out of the list.
5. **Recent:** the last 10 finished tasks (done or dropped) by `updated_at`, newest first.
6. **Inbox:** ideas nobody has planned yet, in the same rank order. They come last because they
   are the one group with no bound: the owner and agents can file any number. Ranked above the
   other groups (as in the first version of this change), 60 inbox ideas hid built work,
   dependencies and all recent history. An inbox idea that a planned task depends on stays in
   the inbox group: its status, not the dependency, decides where it lists.

Past **60 rows** the rest is counted by kind, each with the command that lists it: "14 more tasks
not shown: 14 inbox ideas (`orchid task list --status inbox`)." Ready and planned tasks point to
`--status ready,planned`, finished ones to `--all`. **In-flight work is never hidden:** in-flight tasks sort first, and the
list always holds all of them, past 60 if they alone are more. The cap is there to stop inbox
ideas and queued work from growing the prompt; running and verifying work is bounded by the agents
running it, and an orchestrator that cannot see a running task would start it again. Blocked and
paused tasks are not bounded by running agents: nothing caps how many can wait. The exemption
accepts that the prompt can grow with them, in exchange for never hiding them, since a hidden
blocked or paused task would be started again or never resumed. Labels (built, landed, verified) are computed for the listed rows only.

### The history line and the rest

**One history line** under the table, from SQL counts: "History: 43,995 done, 6,005 dropped
across 2,000 milestones, 12,500 closed streams. Finished tasks not listed above are in the ledger:
`orchid task show <id>`, `orchid recall <topic>`, `orchid task list --all`." Milestones are those
finished tasks belong to; closed streams are merged or dropped.

**`orchid task list`** is the retrieval the line points to: `--status` (comma-separated ledger
statuses), `--milestone`, `--all` (finished tasks too; the default is unfinished ones), `--limit`
and `--offset`, `--json`. It pages 100 rows at a time (`--limit 0` for no limit) and ends a
partial page with the exact command for the next one. A default page, rather than every row,
because the command exists for agents whose context is the thing being protected; `--all` means
every status, and paging through it returns every task once (tested).

**Duplicates of finished work.** `findDuplicate` skipped done and dropped tasks; the full table in
the prompt was the only catch for re-adding finished work. `task add` now also looks among done
tasks (built, landed or verified) and prints a note, never a refusal: "Note: this looks like
finished work: T1 (..., landed). `orchid task show T1` shows it.", logged as
`task.duplicate_finished`. It runs on every add, not only inbox ones, because a planned roadmap
task can repeat finished work too. The open-task check stays inbox-only, as before. Both select
candidates in SQL (titles holding one of the words), so neither loads every task.

### Building it stays bounded

**The rest of the build stays bounded too**, since criterion 2 counts time:

- Roadmap gaps (the prompt and the roadmap-done check) are judged against
  `SELECT DISTINCT roadmap_ref`, still all of history, so a section only a long-finished task
  covered is not a gap.
- The warnings line counts the warnings of unfinished tasks in SQL, instead of parsing every
  warning ever.
- Agents: the snapshot loads the active ones and counts the finished ones in SQL (`status --all`
  still lists all). Reconcile walks only active agents. Matching worktrees resolved every agent's
  path once per worktree, 0.7 s at 2,000 finished agents; now it reads the agents that can be in
  a listed worktree (below), and resolves each distinct path once.
- The prompt reads only open streams.

**Indexes, the `bounded-context-indexes` migration.** Each part of the selection reads through an index instead of
scanning history: `tasks(status, milestone)` for unfinished tasks and the history counts,
`tasks(updated_at)` for the newest finished ones, `streams(status)` and `tasks(stream_id)` for
built work, `agents(worktree_path)` for the agents in listed worktrees. Without them the build
still grew from 53 ms to 430 ms between 50 and 50,000 tasks, after the selection was already
bounded in size. The migration adds indexes only and changes no row, but like any schema change
`orchid update` needs `--allow-migration` for it, and the ledger is backed up first. It uses
`CREATE INDEX IF NOT EXISTS`, so running it again changes nothing.

Worktrees are matched against the active agents plus those whose stored path equals a listed
worktree's path. Stored paths are resolved when an agent registers, as git's are, so the same
folder is the same string; an agent registered through a symlink that later changed is matched
only while it is active.

**Nothing is deleted or changed.** The selection only reads; a test compares every table's row
count and every task row before and after the prompt, `status` and `task list`.

### Migrations are named and locked

A migration's number is only its place in the list (it sets
`PRAGMA user_version`), so two branches that each append one would take the same number, and a
ledger migrated by the first would never run the second. Each migration now has a short stable
name, and test/ledger/migrations.lock lists every one (number, name, hash of its SQL); a test
fails if an entry changes or moves, or if the list and the lock disagree. Two branches adding the
same number then conflict on the lock file, and the second renumbers on purpose. No
schema_migrations table: the lock catches the collision before merge, which is where it can be
fixed.

## Not done here

- `orchid next` and `orchid recall` still load the whole task table to build their bounded
  output; the issue allows a follow-up for them. The quadratic `status` and `stream list` are
  #248, a separate bug.
- `status --json` and the dashboard's status JSON (`/api/status`) now carry the bounded task
  list, the history counts and the active agents, like the text view: `snapshot.tasks` is the
  capped selection above, not every task, with `snapshot.hiddenTasks` counting the rest by kind.
  `task list --json` has the full table.

## Consequences

After the change, on the same fixture (the fastest of three builds; the machine was shared, load
about 19):

| history tasks | prompt tokens | `buildOrchestratorPrompt` | `snapshot()` |
|---|---|---|---|
| 50 | 3,888 | 126 ms | 72 ms |
| 10,000 | 3,881 | 117 ms | 59 ms |
| 50,000 | 3,893 | 69 ms | 50 ms |

Most of what is left is `git worktree list`, the same at every size. The prompt at 50,000
historical tasks is within a few tokens of the prompt at 50
(test/orchestrator/prompt-size.test.ts builds 5,000 and checks both the size and the time bound).
An orchestrator that needs older work asks for it by id, topic or page, as it already does for
decisions, answers and closed streams.
