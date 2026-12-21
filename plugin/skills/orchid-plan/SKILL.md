---
name: orchid-plan
description: Write the plan for an Orchid task before work starts (.orchid/plans/<task>.md). Use when a task is planned and needs a plan, or a planned → ready move was refused for a missing plan.
---

# Write an Orchid task plan

Orchid's planned → ready gate reads this file, so the headings must be exactly these.

1. Read the task: `orchid task show <id>` (title, roadmap section, linked issue, and the owner's
   request quoted when it serves one), and the stream's notes if it belongs to one
   (`.orchid/streams/<stream>/NOTES.md`). The owner's request is the authority: keep every explicit
   requirement in it (never under Non-goals) and add nothing it excludes. Where the request is
   ambiguous, infeasible or a material trade-off, ask once (`orchid question ask --about task:<id>`); otherwise
   decide and write the reading under Assumed reading. The verifier checks every line of the request.
2. Look at what exists before planning anything new: `orchid catalog --query <words>`.
3. Write `.orchid/plans/<id>.md`:

```markdown
# <id>: <title>

## Scope
What changes, and what is deliberately left out.

## Done when
<!-- Give at least one testable outcome. Use one bullet per outcome. Orchid fixes these bullets
and each Acceptance criteria bullet at ready. At done each needs a test or command as proof.
Orchid cannot read a paragraph or a table here. -->

## Risk
low | medium | high, and why. Medium blocks on every gate; high is strict and waits for
the owner's approval of this plan. High risk means it touches security, permissions or
sandboxing; spending; publishing; the owner's config or protected files; or it can lose data;
or it is a consequential architecture change that is hard to reverse, or a compatibility break
or data migration that is hard to undo for users or their data. Ordinary engineering
(refactors, internal changes, tests) is not high risk.

## Test plan
Which tests prove it works, run with `orchid run test --task <id> -- <command>`.

## Files
The files or folders this task will touch.

## Redo-better candidates
Optional: leave it out when there is nothing worth naming. Things in this area that should be
redone better, each with its cost, its benefit and a decision (now, later as a
`orchid stream note`, or never).

## Planned regressions
Only when the task must make a code-health number worse for a while (a refactor that gets
worse before it gets better). One line each, with a limit, an end date and a reason:
- fileLines src/parser/index.ts up to 900 until 2026-12-20: split lands in the next task
The owner approves these with the plan. Leave the section out when there are none.
```

   Every plan says under Scope which recurring bug class the change belongs to and where its rule will live (one function); high-risk and before-merge-area plans answer this in full under `## Class and foundation` (`orchid spec template`).
   For a feature, foundation, high-risk task or large plan, add the spec from `orchid spec template`.
   Under `## Acceptance criteria` give each outcome an id, for example `- AC1: commas are quoted`.
4. Move it on: `orchid task update <id> --status ready`. If the gate refuses, it says what is
   missing.

A spike (kind spike) needs only `## Scope`: the question it answers and what it should teach,
and how the owner will see the result (`orchid share`). It skips Done when, Risk, Test plan and Files,
and its code never lands.

Code health: new code is judged against each metric's budget, and code already over budget
against its bar in `orchid.health.json`, at the done gate only (`orchid health --task <id>`).

Keep the plan short. It is a contract for the next agent, not an essay.
