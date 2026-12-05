# What the work serves

<!-- orchid:description Release goals (owner only), what each task serves, Next release, the evidence rule, Why this why now, Not now, and the precision badge. -->

Orchid works only on what you asked for. In its first self-run it filled its queue with work it
gave itself: hardening for its own sake, "split handlers.ts" from file-size sweeps, follow-ups
of follow-ups ([the decision](../decisions/2026-12-05-work-serves-an-owner-goal.md)). So every
task names what it serves, and work that serves nothing waits for you.

## Release goals

A goal is a milestone or roadmap phase you have said the work is for.

- `orchid goal set <name> [--text "..."]` sets or changes one. `orchid goal list` shows them,
  with who set each and when. `orchid goal drop <name>` drops one.
- Only you set goals. When an agent runs `orchid goal set`, it becomes an action question in
  #inbox with one button, **Set goal &lt;name&gt;**: pressing it sets the goal as you. Every
  change is in the ledger with who made it.
- Roadmap work an agent adds (`--ref`) starts planned only when its phase is a goal.

## Every task names what it serves

`orchid task add ... --serves <what>`, one of:

- `goal:<name>`: a release goal;
- `request:<link>`: your request, linked to your Discord message or issue (`#12` works);
- `bug:<proof>`: an evidenced bug (see below).

A task you add yourself is your request, so it needs nothing more. A task from an issue serves
that issue. An agent's task that serves nothing valid, every follow-up, and every task the
sweep or the bug tracker files itself go to the inbox under **Next release**, and nothing
starts them until you promote them (Promote in #inbox, or `orchid task promote`).

## The evidence rule

A problem Orchid finds (an agent, the sweep, a gate, a review) becomes a task only with a
reproduced failure attached: `bug:run:<id>` (an `orchid run` that failed), `bug:bug#<n>` (a
bug class with real hits), or `--repro "<command>" --observed "<the wrong result>"`.
Without one it is recorded as a note: it shows in the weekly report and nowhere else.

## Why this, why now, and Not now

Each stream's forum post, and its first line in #orchestrator, opens with one line: **Why
this, why now:** and what its tasks serve. Under the post, a **Not now** button:

- moves the stream's open tasks back to the inbox under Next release;
- stops the stream (the orchestrator is told to stop its worker);
- keeps its branch and archives it as `refs/archive/<branch>`, here and on the remote. It is
  never deleted; [branch upkeep](branches.md) treats it as any idle branch later.

The button turns into a badge saying what moved. `orchid stream not-now <name>` does the same.

## Precision

Of the tasks Orchid found itself, the share that were fixed rather than dropped. It shows as a
badge on the board in #orchestrator, on the status page and in `orchid goal list`: 🎯 70% (7
fixed, 3 dropped). A falling number means Orchid is finding the wrong things.
