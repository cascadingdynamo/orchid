---
description: A new check, warning, gate or guard needs a reproduced failure that cost something or an owner request; a fix to a mechanism under 14 days old asks the owner (simplify, remove, keep) with a recommended answer; one enforced boundary beats several parsers, and a new mechanism names what it replaces.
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
(`plugin/agents/implementer.md`), which carry the same three lines.

1. **A mechanism needs evidence.** No new check, warning, gate or guard without a reproduced
   failure that cost something, or an explicit owner request. This is the same bar as the
   evidence rule for issues.
2. **A fix to a recent mechanism asks the owner.** When a change fixes a mechanism added in the
   last 14 days, Orchid does not add another layer. It asks one question with three options
   (simplify it, remove it, keep it and add the fix) and a recommended answer.
3. **Boundaries over parsing.** Prefer one enforced boundary (sandbox, ref permissions,
   snapshots) that replaces several parsers. A new mechanism names what it replaces or retires,
   if anything.

The rules are instructions, not code: adding a check that enforces "no new checks" would break
rule 1. Measuring Orchid's own upkeep (rule 4) and retiring mechanisms that never fire (rule 5)
need ledger counts and come later; see #103.
