---
description: Read before showing a task's progress anywhere, posting the orchestrator's words, or changing how issues are reproduced, checked before close, or reopened (issue #83).
topic: built landed verified honesty
status: active
---
# 2026-12-05: Built, landed, verified, and claims that carry proof (issue #83)

The owner, 2026-12-05: Orchid "claimed work was done when it wasn't". It is one of the owner's
two biggest concerns from the first self-run: issues were closed as completed while their code
sat on unmerged branches, and #20 was closed with half of it undone. PR #82 made issues close
only once a task's own commits are on main. This decision covers everything else. The user guide
is docs/guide/honesty.md.

## Decision

- A done task shows as built, landed or verified, never "done". The ledger's statuses stay as
  they are (changing them would touch every gate and migration); the display state is derived in
  one function, `workState` (src/streams/work-state.ts), from recorded landings and
  verifications, so no surface runs git to show it.
- The orchestrator's claims about known tasks, issues and PRs are checked in the relay before
  they are posted: proof is added, or the claim is rewritten as "built, not landed". Conservative:
  hedged sentences and unknown references are left alone.
- Workers record a self-check at done; fresh agents reproduce issues before planning, check every
  point on main before close, and review each landed stream blind. Findings need evidence.
- Commits a run saw on main already are not the task's work (re-review of PR #82: a fast-forwarded
  stream with a red run counted as landed).

## Why these shapes

- `selfcheck` and `close_verify` block by default (`BLOCK_BY_DEFAULT` in src/config.ts), unlike
  other new gates: the first run went past 1,199 warn-mode warnings, so a reason is not enough
  here. The owner's way past is a question with Orchid's recommendation, about one exact commit
  or set of unchecked points (src/ledger/override.ts); an agent's reason only goes into it. A
  project can still set either to warn or off. `repro` follows the warn-mode standard.
- Verification is recorded per task, and it also makes the task "verified", so the third state
  and the close check are one fact, not two.
- The verifier and blind reviewer are plugin subagents like the reviewer, registered with
  `--kind reviewer`; the blind reviewer's whole prompt is `orchid review brief`, which leaves out
  the author's notes and plans by construction.
- Rework is a simple heuristic on purpose (commit subjects, and blame of the lines a commit
  touches): it flags, it does not block.

## Extension points

- `CiSource.failures?(sha)` (src/github/ci.ts) returns the failures a forge's failed checks report
  (on GitHub, check-run annotations). A forge without it simply never reopens issues for CI
  regressions; add it to an adapter to turn that on.
- `ForgeLinks.commit?(sha)` (src/forge/forge.ts) links a commit as proof. Optional for the same reason.
