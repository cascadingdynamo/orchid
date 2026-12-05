---
description: Fitting a repository that already has issues and plans. Marc asked how to move a large existing project onto Orchid.
topic: fitting repository already has issues
status: active
---
# 2026-12-04: Fitting a repository that already has issues and plans

Marc asked how to move a large existing project onto Orchid. The owner's other project's roadmap is a hand-written ROADMAP.md
with its own CI rule, its work lives in plan files (`### Task N: ... (#113)`, with Risk,
Files and stream lines), and its issues are already linked from those plans.

- **`roadmapTasks`** (a regular expression) picks the headings that are units of work, so a
  plan file can be Orchid's roadmap without its prose sections ("How this plan runs") being
  reported as missing tasks.
- **Existing issues are linked, not duplicated.** A task whose roadmap heading or title names
  `(#N)` gets issue N. An issue several tasks share closes with the last of them; the others
  leave a comment.
- **`github.dryRun`** and `issues sync --dry-run` preview every write against a copy of the
  ledger, so the first sync on an existing repository can be read before it touches GitHub.
