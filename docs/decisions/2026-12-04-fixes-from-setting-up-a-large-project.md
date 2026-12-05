---
description: Fixes from setting up a large project. No "tests passed" without a run.
topic: fixes setting up a large project
status: active
---
# 2026-12-04: Fixes from setting up a large project

- **No "tests passed" without a run.** The sync closed a done task's issue with "its tests
  passed on the final commit", even for tasks imported as done that Orchid never ran (11 in
  the owner's other project's preview). Now an issue closes only when the task has a passing `orchid run` from a
  clean tree (not a diff check), and the comment names the command, the commit and the run.
  Without one the issue stays open and the sync lists it. Epics follow the same rule.
- **Headings compare as plain text** (`plainHeading`): backticks, emphasis and repeated spaces
  are ignored on both sides, so "Task 9: Kit look page, then `InlineNumber` upgrade" matches
  its reference with or without the backticks.
- **Every part of a compound command is checked** for unwrapped tests: `cd x && npm run
  check:fast`, `a; b`, pipes and subshells. Quoted text is not split. A project whose
  pre-commit hook runs its checks can add `git commit` to a job kind's patterns; `orchid run
  commit -- git commit ...` then records the run against the commit it made.
- **`orchid --version`** prints the package version and, in a git checkout, the commit.
- **Channels are created by `orchid supervise`** at startup, with the environment the owner
  started it with. An agent cannot run `orchid discord setup` because it needs the token, and
  a safety rule rightly stops an agent from sourcing `.env`; the owner no longer has to run it
  either.
