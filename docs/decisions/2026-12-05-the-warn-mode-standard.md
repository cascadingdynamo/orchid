---
description: Warnings fire at the moment of action with file, line, rule and fix; going past one takes a logged reason.
areas: all
topic: warn-mode standard every gate
status: active
---
# 2026-12-05: The warn-mode standard for every gate

Marc: warn mode should make an agent think twice, so warnings must be specific and visible when
it acts, not buried. Approved for every gate.

- **Moment of action.** Hook checks (doc reads, unwrapped runs, comments) warn in the tool call's
  context. Checks that need the whole branch (modularity, stale comments) warn at done.
- **Specific.** File, line, rule, the usual fix, and an id (a hash of task, rule, file and spot).
- **A reason to proceed.** An agent's move stops at an unexplained warning until it gives a
  one-line reason (`orchid warn ack`, or `--reason`). The owner's moves go ahead with a note, so
  the owner is never held up by their own gates. Reasons are logged as `warning.overridden`;
  `orchid warn report` ranks rules by overrides.
- **Dedup.** Once per task, rule and spot. The spot is the code or text the warning is about, so
  changing it raises the warning again. A fresh agent on the task sees the earlier reason once.
- **Existing behaviour changed.** Before, warn mode let every move through silently except for a
  log line. Agent moves in warn mode now need a reason; tests were updated to say so.
