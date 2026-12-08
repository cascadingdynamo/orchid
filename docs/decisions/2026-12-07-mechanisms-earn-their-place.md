---
description: A new check, warning, gate or guard needs a reproduced failure that cost something or an owner request; a fix to a mechanism under 14 days old asks the owner (simplify, remove, keep) with a recommended answer; one enforced boundary beats several parsers; metrics and thresholds inform, they don't dictate (#140).
topic: mechanisms earn their place guard on guard upkeep
status: active
areas: all
---
# 2026-12-07: Mechanisms earn their place

The owner's concern: an agent makes a mistake, Orchid adds a mechanism to prevent it, that
mechanism brings a new failure mode, and Orchid adds another mechanism on top. Over time,
maintaining the orchestration costs more than the development it supports. Anthropic's
*Building effective agents* says the same: add complexity only when it demonstrably improves
outcomes, measure, and prefer ground truth from the environment over guesses.

## Evidence

- The PR 8 audit fixes added a warn-mode warning to `orchid adr add` that nothing settled, so it
  would have blocked `task done` and the stream PR. It was dropped rather than given settle and
  acknowledge code of its own.
- Command parsing went parse, bypass, patch three times (#73, #89, #10) until #93 put real
  boundaries in place (the OS sandbox and a snapshot before every agent command), which retired #10.
- Size: about 40k lines of TypeScript and 86 decision notes, written in two days.

## Decision

The owner approved these rules on 2026-12-07. They apply to all agent work now, through the
orchestrator prompt (`src/orchestrator/prompt.ts`) and the implementer brief
(`plugin/agents/implementer.md`), which carry the same three lines (and, since #140, the
principle below as a fourth).

1. **A mechanism needs evidence.** No new check, warning, gate or guard without a reproduced
   failure that cost something, or an explicit owner request. This is the same bar as the
   evidence rule for issues.
2. **A fix to a recent mechanism asks the owner.** When a change fixes a mechanism added in the
   last 14 days, Orchid does not add another layer. It asks one question with three options
   (simplify it, remove it, keep it and add the fix) and a recommended answer.
3. **Boundaries over parsing.** Prefer one enforced boundary (sandbox, ref permissions,
   snapshots) that replaces several parsers. A new mechanism names what it replaces or retires,
   if anything.

4. **The upkeep share is information, not a trigger.** `orchid next` and the weekly report show
   the share of stream-hours in maintenance as a trend (this window and the three before it),
   with the maintenance streams behind it. Nothing starts, stops, reorders or blocks because of
   it, and it has no limit: `maintenance.share` is gone, and an old config that sets it loads
   with the key ignored.
5. **Guards are reviewed, not retired by count.** `orchid gates report` says when each gate last
   caught something (all history) and lists each quiet block-mode gate with what it guards
   against; the weekly review slot names them. Quiet alone is no reason to remove one. A
   security or permission guard (owner promotion and approval, one editor per worktree, strict
   review, the merge checks, file deletion, identity) or a required verification (self-check,
   close verification, evidence, repro) is never offered for turning off; the only question is
   whether its threat is gone. Turning any gate off is the owner's call, one at a time.
6. **No counted targets.** The rework ratio is owner context on the status page once a stream
   has landed, beside findings after landing and a revert: review fixes don't count, there is no
   "high" flag, and agents don't see it. File size is a graduated hint (building-well.md), the self-check's failure
   modes are in proportion, and the third-copy and cross-area warnings say a reason is enough.
7. **Workers don't edit their own success criteria.** The plan's Done when lines are fixed when
   the task moves to ready; the self-check maps those as well as the plan's current lines. Only
   the orchestrator's or owner's re-plan (back to planned, then ready) changes them.
8. **Check before you build.** A worker runs the project's tests on its worktree before
   changing anything; a red start is fixed or reported first.
9. **Prompt lines earn their place too.** Rule 1 covers prompt and brief lines: add one for an
   observed failure, retire one that no longer changes what agents do. It lives inside rule 1's
   line rather than as a line of its own.

Rules 1 to 3 and 8 and 9 are instructions, not code: adding a check that enforces "no new checks"
would break rule 1. Rules 4 to 7 change readouts and one existing gate's input (the self-check);
none adds a gate. The KNOWN_GATES list became the table of what each gate protects, and the
rework "high" flag and its event are gone.

## Amended 2026-12-07: metrics inform, they don't dictate (#140)

The owner's principle, approved with the #140 audit: metrics and thresholds inform decisions;
they do not dictate them. Weigh impact, frequency, cost, risk, timing and proportion. Graduated
scrutiny is fine where it helps, but not numeric tiers everywhere. A justified imperfection is
fine with a one-line reason, and not everything noticed is filed: noticed work goes to
`orchid stream note` unless a failure is reproduced. Correctness, security, explicit acceptance
criteria and required verification are not relaxed.

What changed with it:

- `orchid docs check` (the test, CI, releases) fails only on correctness: broken references,
  out-of-date generated sections, decision topics and frontmatter, missing descriptions, and a
  project's own `docs.maxLines`. Size, staleness, orphans and touched-without-docs are advice.
- The self-check still maps every Done when line to proof. Failure modes are in proportion to
  the change (at least one, or `none credible: <why>`), and a changed doc pins only promises it
  adds or changes (`no promise changed: <why>` otherwise).
- The 20% maintenance floor no longer reorders `orchid next`. The upkeep share is one readout in
  `orchid next` and the weekly report; rule 4 (#103) becomes: over the owner's limit, tell the
  owner once or ask once, never block or reorder.
- The plan's "Redo-better candidates" section is optional and the `redo_better` gate is off by
  default; the handoff warning is gone.
- A worse health number needs a one-line reason, not necessarily a fix; only the blocking
  metrics (type and lint errors) need a fix or the owner's yes. A third copy says "consider
  extracting"; comment growth in an existing file asks to check each comment says why.
- The skill cap (10) and the follow-up cap (3) stay.

The orchestrator prompt and the implementer brief carry this principle as a fourth line next to
rules 1 to 3. The other copies of the rules (building-well.md) now link here instead.
