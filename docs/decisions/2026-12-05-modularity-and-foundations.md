---
description: Duplicate logic, cross-area internal imports and undocumented interfaces are flagged; foundations get budget room.
areas: all
topic: modularity checks foundation tasks
status: active
---
# 2026-12-05: Modularity checks and foundation tasks

Marc likes work that makes future changes easier. Approved as proposed, plus the coordinator's
follow-up: adopt drafts foundation tasks for a messy codebase's worst spots.

- **Duplicates.** Windows of `modularity.window` meaningful added lines (imports, braces and
  comments skipped) that exist elsewhere. Two or more other copies make it a third copy: consider
  extracting; a reason is enough if the copies may diverge (amended 2026-12-07, #140).
- **Cross-area imports.** Only when the target area has an entry file (index, mod, __init__, ...).
  Projects without entries are not flagged, so the check stays quiet until a project opts in by
  structure.
- **Interfaces.** Only interfaces or abstract classes with methods count as extension points; data
  shapes don't. A decision note or a filed ADR naming it clears the finding.
- **Foundations.** Like spikes, budgets bend: over-budget findings on new code are dropped, but
  existing code's ratchets hold. The spec adds Unblocks.
- **Adopt.** Worst spots are ranked by size, copies and churn, with untested code ranked higher;
  each gets a foundation section, preceded by characterization tests when untested.
- **Principles.** setup and adopt offer docs/principles.md, tagged for every area.
