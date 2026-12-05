# What the work serves

<!-- orchid:description The purpose and release goals (owner only), orchid roadmap, what each task serves, Next release, the evidence rule, Why this why now, Not now, and the precision badge. -->

Orchid works only on what you asked for. In its first self-run it filled its queue with work it
gave itself: hardening for its own sake, "split handlers.ts" from file-size sweeps, follow-ups
of follow-ups ([the decision](../decisions/2026-12-05-work-serves-an-owner-goal.md)). So every
task names what it serves, and work that serves nothing waits for you.

## The purpose

The purpose is the long-term goal: one sentence, such as "Make a video editor app anyone can
script", and an optional short test for whether work belongs. Release goals are the short-term
goals that serve it ([the decision](../decisions/2026-12-05-a-purpose-above-release-goals.md)).

- `orchid purpose set "<sentence>" [--test "<text>"]` sets or changes it; `orchid purpose`
  shows it. Only you set it: an agent's attempt becomes a question with a **Set the purpose**
  button. The ledger keeps who set it, and Orchid writes it in a marked section at the top of
  ROADMAP.md, so it lives in the repo. Commit that change.
- `orchid adopt` and `orchid setup` on an existing repo look for a purpose it already states (a
  "Purpose" heading or a `Purpose:` line in ROADMAP.md, README.md or docs/) and ask you to
  confirm it. They never set it on their own.

## The roadmap view

`orchid roadmap` prints the direction: the purpose, each release goal with how it serves the
purpose and its progress in the same built, landed and verified counts as everywhere else
([Built, landed, verified](honesty.md)), then what
waits in Next release for you to promote. `orchid roadmap render` still writes ROADMAP.md from
the ledger and keeps the purpose at its top.

## Release goals

A goal is a milestone or roadmap phase you have said the work is for.

- `orchid goal set <name> [--text "..."] --serves-purpose "<one line>"` sets or changes one;
  once a purpose is set, every goal says how it serves it. `orchid goal list` shows them under
  the purpose, with who set each and when. `orchid goal drop <name>` drops one.
- Only you set goals. When an agent runs `orchid goal set`, it becomes an action question in
  #inbox with one button, **Set goal &lt;name&gt;**: pressing it sets the goal as you. Every
  change is in the ledger with who made it. This is also how Orchid proposes the next release
  goal: a question with its recommendation and one button.
- Roadmap work an agent adds (`--ref`) starts planned only when its phase is a goal.

## Every task names what it serves

`orchid task add ... --serves <what>`, one of:

- `goal:<name>`: a release goal;
- `request:<link>`: your request, linked to your Discord message or issue (`#12` works);
- `bug:<proof>`: an evidenced bug (see below).

A task you add yourself is your request, so it needs nothing more. A task from an issue serves
that issue. An agent's `request:` must point at something you wrote: an issue the sync saw you
file (not one Orchid filed, and not one whose author it does not know), or a Discord message you
sent Orchid. A link it cannot confirm sends the task to the inbox, never to ready. An agent never
picks a new task's status (`--status` other than `inbox` is refused): roadmap work for a release
goal starts planned, everything else in the inbox. An agent's task that serves nothing valid, every follow-up, and every task the
sweep or the bug tracker files itself go to the inbox under **Next release**, and nothing
starts them until you promote them (Promote in #inbox, or `orchid task promote`).

## The evidence rule

A problem Orchid finds (an agent, the sweep, a gate, a review) becomes a task only with a
reproduced failure attached: `bug:run:<id>` (an `orchid run` that failed), `bug:bug#<n>` (a
bug class with real hits from runs or CI, not an agent's own `orchid bug` reports). A typed
`--repro "<command>" --observed "<the wrong result>"` is a claim, not proof: the task waits in
the inbox under Next release until the failure is recorded with `orchid run` or the verifier
reproduces it. Without any of these it is recorded as a note: it shows in the weekly report and
nowhere else.

## Why this, why now, and Not now

Each stream's forum post, and its first line in #orchestrator, opens with one line: **Why
this, why now:** and the chain from its tasks to what they serve, and on to the purpose:
"Parser → release goal M3 → purpose: Make a video editor app anyone can script". Under the post, a **Not now** button:

- moves the stream's open tasks back to the inbox under Next release;
- stops the stream (the orchestrator is told to stop its worker);
- keeps its branch and archives it as `refs/archive/<branch>`, here and on the remote. It is
  never deleted; [branch upkeep](branches.md) treats it as any idle branch later.

The button turns into a badge saying what moved. `orchid stream not-now <name>` does the same.

## Precision

Of the tasks Orchid found itself, the share that were fixed (their work landed on main) rather
than dropped. It shows as a
badge on the board in #orchestrator, on the status page and in `orchid goal list`: 🎯 70% (7
fixed, 3 dropped). A falling number means Orchid is finding the wrong things.
