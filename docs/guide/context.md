# What a fresh session is told

<!-- orchid:description The bounded task list a fresh orchestrator and STATE.md get, the history line, `orchid task list` for the rest, and the note for a task that repeats finished work. -->

A fresh orchestrator starts from a prompt Orchid rebuilds from the ledger (`orchid prompt` prints
it), and `.orchid/STATE.md` holds the same view. Both stay about the same size however long the
project's history: the ledger keeps every task, and the prompt lists only what the next piece of
work needs. The reasons are in [the decision](../decisions/2026-12-08-bounded-initial-context.md).
Its planning rules include landing a new shared foundation as its own small PR before the batch
that needs it, and batching by tier ([Foundations](building-well.md#foundations)).

## Reassessing the plan

A fresh session compares the current roadmap with the last one it saw. It flags removed
or renamed headings and changes to Done when, acceptance criteria and [release commitments](releases.md#release-commitments).
Moving a section or reordering items alone leaves the plan unchanged. The orchestrator
checks existing tasks before adding work under a new heading. Printing `orchid prompt`
leaves these notices for the next session.

When working hours start, the supervisor also reminds the active orchestrator to
check its work against the plan. Routine schedule changes send you no alert.

## Owner preferences

Fresh orchestrators and workers get your [standing preferences](direction.md#standing-preferences)
directly below their role heading. Each sees only the choices that apply to it. The orchestrator
also gets the project's optional `roleNote` there. Preferences stay out of checkpoint decisions.
If the block grows past 2,000 characters, Orchid tells you and keeps every entry.

## The task list

The Tasks table lists, in this order:

1. work in flight (paused, running, verifying, blocked), in the order `orchid next` ranks it;
2. built work not landed yet: done on a stream that is still open;
3. ready and planned tasks, in `orchid next`'s order;
4. the tasks an unfinished task other than an inbox idea depends on, finished or dropped;
5. the last 10 finished tasks, newest first;
6. inbox ideas, in `orchid next`'s order, last so that any number of them never hides the rest.
   An idea that a planned task depends on is listed here too, not earlier.

Past 60 rows it stops and says how many more there are of each kind, with the command that
lists them, but it always lists every task in flight, even past 60. Under the table, one line counts the
history: tasks done and dropped, the milestones they span, and the closed streams, with the
commands that reach the rest.

## Reaching the rest

- `orchid task show <id>`: one task in full.
- `orchid recall <topic>`: what was decided, answered or tried about a topic.
- `orchid task list`: unfinished tasks, 100 a page, oldest first. `--all` includes finished
  ones; `--status done,dropped` and `--milestone <name>` filter; `--limit` and `--offset` page
  (`--limit 0` lists every match). The end of a page gives the command for the next one.

## Finished work added again

`orchid task add` checks the new title against finished tasks. A close match prints a note,
"this looks like finished work: T1 (..., landed)", and the task is still added; drop it if it is
the same work. Inbox items are also checked against open tasks, as before.
