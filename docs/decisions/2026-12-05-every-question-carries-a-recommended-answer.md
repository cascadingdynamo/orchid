---
description: Every question with fixed answers carries the asker's recommended answer and a one-line reason, shown first and never applied. Marc, 2026-12-05.
topic: question recommended answer
status: active
---
# 2026-12-05: Every question carries a recommended answer

Marc (2026-12-05): Claude's recommendations serve him well, and he goes against them about 5% of
the time, but `orchid question ask` had no place for one, so it got lost.

- `orchid question ask` takes `--recommend <answer>` and `--why "<one line>"`. They are required
  for every kind with a fixed set of answers (confirm, choose, poll, action) and optional for
  text. The ledger refuses such a question without them, naming both flags, so every asker
  (agents, the orchestrator, Orchid's own loops) is held to it in one place.
- The recommendation is stored in the answer's own form ("Approved", an option, "Run",
  "Declined"), so whether the owner took it is one comparison, recorded with the answer and
  updated when the answer changes.
- In #inbox the recommended control comes first and is marked ⭐; the reason is one line under
  the question (a dropdown or poll also names the option, since it shows no button). The line goes
  once the question is settled; the answer badge says what was chosen.
- It is never applied. Silent defaults stay banned: `--default` is still refused, and nothing
  answers itself on a timeout. A recommendation only orders and marks the controls.
- The board and the status page show the agreement rate per kind as a badge ("⭐ Recommendations
  taken: confirm 95% (19/20)"), so a falling rate is visible.
- Orchid's own questions recommend from what Orchid knows: approve a landing whose checks are
  green, wait for the usage reset, look at a task that keeps failing, keep a gate rather than
  loosen it.
