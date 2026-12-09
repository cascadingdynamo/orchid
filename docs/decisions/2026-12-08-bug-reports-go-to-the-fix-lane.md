---
description: A task whose source is a bug report (its own wording, a bug label, a reproduced bug, or the drafter's --lane fix; never its goal) goes to the fix lane wherever it is made, unless a lane was chosen; the wording test is narrow; Orchid's own adopt checks are never a task in front of the owner's first request (#241).
topic: lane fix feature bug report classification adopt pacing first request
status: active
areas: all
---
# 2026-12-08: Bug reports go to the fix lane; the owner's first request comes first

## Context

In the #107 pilot the owner gave Orchid one request: a bug report to fix. The version under test
(v0.1.0) made two tasks, Orchid's own adoption checks and the owner's fix depending on them, both
in the feature lane by default. Usage pacing at 88% of the week opened only the fix lane, so
neither could start, and after 40 minutes no worker had run. Plain Claude Code fixed it in 64 s.

## Decision

- **One rule for the lane** (`laneFor` in src/streams/lane.ts). A lane someone chose (`--lane`, a
  `lane:<x>` label) stands. Otherwise a task is fix work when it serves a reproduced bug
  (`--serves bug:<proof>`), carries a bug label (`bug`, `type: bug`, `type/bug`, `type::bug`,
  `kind/bug`, `kind:bug`, `kind::bug`, `bugfix`, `hotfix`, `defect`, `crash`, `regression`,
  `security`), or its wording reads as a bug report: a heading or prefix ("Bug report:", "Bug:",
  "Bugfix:", "Hotfix:", "Hotfix for ...", "Regression:", "Fix:", "fix(scope):", "Fixes #N",
  "Crash on/when ..." at the start), "is a bug report", or fixing a bug, crash, regression or
  defect. The wording test is narrow on purpose, because a wrong fix jumps usage pacing while a
  missed one only waits in the feature lane until a label or `--lane fix` puts it right. The bug
  word counts only as the head of what is fixed: the end of the line, any Unicode punctuation
  (not a hyphen, apostrophe or underscore joined to the word: "bug-tracker" is a compound), a
  preposition or clause word, or an issue number follows it ("Fix the crash when ...", "Fix the
  bug it describes", "Fix the bug — export fails", "Fix the bug and add a test", "Fix bug #12").
  Known miss: "Fix the bug of the week page" reads as a fix, since "of" also heads "the crash of
  the editor".
  A head-word rule, not a list of nouns that may follow: round 2 of the review found eight false
  fixes a noun list missed ("Fix the bug bounty page", "Fixing crash logs UI", "Fix regression
  testing CI job"). A noun phrase that only names a bug stays a feature: "Add bug report
  template", "Show fixed bugs in the release notes", "Add a 'fix crash' button", "Hotfix process
  doc", "Debug view". A table test pins 68 titles.
- **Every place that makes a task uses it**: `orchid task add` (no longer defaulting to feature),
  an accepted plan piece, an issue the sync takes in, and work Orchid files itself
  (`addFoundTask`).
- **Plan pieces: fix is opt-in.** An accepted task piece is fix work when its title reads as a bug
  report (its title only, as for every other task: its text may mention bugs it does not fix), or
  the drafter passed `orchid plan propose-task --lane fix`. Neither its goal nor
  the owner's answer about the next release decides it, since either can ask for a fix and
  features at once. When that answer is a bug report, the orchestrator's prompt says so, says
  to pass `--lane fix` on the fix task only, and to put nothing before the fix. If task pieces are
  drafted and none will get the fix lane (chosen or from its title), the prompt says so: a draft
  can be proposed again with `--lane fix`, while one already asked is the owner's to decide, so
  the drafter waits for their answer rather than drafting a second fix piece and asking twice.
- **One table decides the guard** (review rounds 4 and 5 of #282). The guard had grown four edge
  cases one at a time; the last let an accepted feature-lane task be drafted again as a fix, asking
  the owner twice. It is now one decision from a table of piece state (draft, failed, asked,
  accepted, dropped) by lane (src/orchestrator/fix-lane.ts):

  | State | Fix lane | Other lane |
  |---|---|---|
  | draft | silent | propose again with `--lane fix` |
  | failed | propose again with `--lane fix`, reworded | propose again with `--lane fix` |
  | asked | silent | wait for the owner |
  | accepted (started or not) | silent | silent |
  | dropped (by the owner, or with its task) | silent | not counted |

  A silent fix-lane cell silences the whole guard: the fix is drafted, or the owner dropped it and
  so chose. "Draft the fix with `--lane fix`" is said only while no piece of the first plan is in
  the fix lane and none is asked or accepted, so the owner is never asked twice.
- **Only the first plan counts.** The guard looks at the task pieces proposed before the owner
  accepted the first task piece: the plan drafted for the bug report. Later features never bring it
  back, and once no piece is open the first-plan section, guard included, leaves the prompt. The
  boundary is the first accepted task, not the first accepted goal: a task piece is asked only
  after its goal is accepted, so the fix is often drafted after the goal, and a goal boundary would
  leave it out.
- **No relabel route.** Round 4 let the orchestrator propose an accepted task piece again with
  `--lane` to move its task while it had not started, without asking the owner. Round 5 found that
  this let it move *any* accepted task that had not started into a lane that skips usage pacing
  (fix, or `maintenance`), or into a lane with any name, with no owner in the loop. That widens the
  agent's authority (#285), so the route, its `piece.lane_set` event and its prompt line were
  removed. An accepted task's lane is fixed. The edge it covered (the owner accepted the fix while
  it was in the feature lane, so fix-only pacing holds it) is left to an owner-visible fix:
  [#310](https://github.com/cascadingdynamo/orchid/issues/310) proposes showing the lane on the
  accept card, or a "Move to fix lane" button on the task notice.
- **Lane names are checked.** `--lane` on `orchid task add`, `orchid plan propose-task` and
  `orchid stream open` takes only the built-in lanes (fix, feature, maintenance) and the lanes in
  orchid.config.json's `lanes`. Any other name is refused with the list, so a typo cannot make a
  lane that no slot or pacing rule knows. A `lane:<x>` issue label is not checked: refusing it would
  stop the sync.
- **Adopt's checks are not a gate.** Since [Plan from the owner's intent](2026-12-08-plan-from-the-owners-intent.md)
  adopt drafts no "Adopt Orchid" phase, so nothing turns its checks (doctor, tests, docs check,
  health baseline) into a task the owner's request depends on. The checks stay the owner's steps
  after `adopt --apply`, and a fix's own checks cover the rest. Of the issue's two options (run
  them as fix-lane or maintenance work alongside, or fold them into the first task's checks), this
  is the second, with nothing new to build.
- **Saying why nothing starts** was done with #232: `orchid next` names the setting that holds work
  back, and the prompt tells the orchestrator to pass it on and not to promise a worker.

## Consequences

A request that mixes a bug fix with features ("Fix the crash on export and add dark mode and a
plugin store") puts only the task drafted with `--lane fix` in the fix lane; "Plugin browser
panel" and "Dark mode" stay features. If the drafter forgets `--lane fix` and the task's wording
is not a bug report, the fix waits in the feature lane like any feature: a safe miss, put right
with a lane label or by drafting it again. An earlier draft of this decision read the owner's
answer for every task, which made every task of a mixed plan a fix; the review of #282 reversed
that.

The "owner's answer is a bug report" reminder keeps to the first plan, like the fix-lane guard: it
shows while no task piece is accepted, or while a first-plan piece is still draft, asked or failed,
and never in a later planning round. The trade-off: when the owner accepts a feature first and the
fix is drafted afterwards, the reminder is gone too, so the fix may land in the feature lane. #310
is the owner-visible answer to that.
