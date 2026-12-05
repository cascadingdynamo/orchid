---
description: Fixes from the round 4 report. Round 4 tested 0b894d3, one commit before the round 3 fixes (395f516).
topic: fixes round 4 report
status: active
---
# 2026-12-04: Fixes from the round 4 report

Round 4 tested 0b894d3, one commit before the round 3 fixes (395f516). So "the roadmap may
be done" (finding 3) and the missing `/orchid` group were already fixed, and are not changed
again here.

- **No sync tasks for finished streams.** Marking a stream merged adds "Merge main into X"
  only for open streams that still have work (`holdsSlot` and not `awaitingMerge`). A
  finished stream gets main when it merges. Round 4 had 12 sync workers for 11 real tasks,
  and the sync tasks gave finished streams their slots back.
- **Streams keep their area without --owns.** `streamArea` is the owned paths, or else the
  folders its tasks' plans named. An idle stream takes a ready task in that area before a new
  one opens. New streams are named from the plan's folder (`src/math/sum.js` gives `math`),
  then the roadmap section, then the title.
- **Bug fingerprints** match `\w*(Error|Exception)` (TypeError, AssertionError and RangeError
  recorded no bug before). The title is the error line itself when there is one, not the
  source excerpt above it.
- **Flaky message** once per command and commit, and never inside `--repeat`, which prints
  its own tally. `bug list` counts flaky hits separately.
- **Task posts in the forum** are archived with a pointer when the task joins a stream, so
  one thread per piece of work stays live.
- **"Discord bot ready as <name>"** is logged at startup.
- **Backticks in double quotes stay refused.** Bash runs them there, so this was not a false
  positive: the agent's note would have run `name(args)`. The denial and the prompt now say
  to use single quotes.
- Small ones: `gates report` masks every task id (BUG-1, QE) and issue number, so alike
  reasons group; inbox to running is refused under `promote`, not `order`; `check --stream`
  records its run against the stream's task at hand; a finished agent's heartbeat key is
  deleted.
- **Roadmap seeding does not wait on the orchestrator.** Every orchestrator prompt now lists
  the roadmap sections with no task, by name, until each has one. `next` already asks for them
  (395f516); this covers the start, before the first `next`.
- **Stream threads post under the stream's name.** The forum post and the lines in it go
  through the forum's "Orchid" webhook with the stream's display name, like #activity. Without
  Manage Webhooks it falls back to the bot (and stops trying until a restart). The opening
  line is plain text, not bold.
- **Fixes stay on PR 3** rather than being rebased into PR 2: the stack merges in order, and
  rewriting shared branches would break Marc's local checkouts.
