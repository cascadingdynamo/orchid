---
description: More fixes from the PR 2 test report. Answers reach the orchestrator without Discord.
topic: more fixes test report
status: active
---
# 2026-12-04: More fixes from the PR 2 test report

- **Answers reach the orchestrator without Discord.** Only the Discord bot relayed
  `question.answered`, so an answer given with `orchid question answer` (or with Discord
  off) never reached an idle orchestrator. The supervisor now relays answers itself from
  its event poll, whatever answered them; the bot no longer does, so nothing is sent twice.
  The poll starts at the newest event when a supervisor first runs on a ledger, so old
  answers and stalls are not replayed.
- **No "turn failed" alert for Orchid's own interrupts.** Interrupting a turn to deliver a
  stall message (or to pause or clear) ends it with `error_during_execution`; that is now
  expected and not alerted.
- **The usage notice follows the budget.** "Usage is close to the … limit" now appears only
  when the pace budget actually slows Orchid, and says why.
- **Plain times in the terminal.** With Discord off, `<t:…>` timestamps print as UTC times.
- **The plan template the gate names exists.** A refusal for a missing plan re-creates
  `.orchid/plans/TEMPLATE.md` if it was deleted.
- Tests that run commands keep `PATH`, so they pass where node lives under nvm.

- 2026-12-04, Marc: "Pace shouldn't matter sub a certain percent usage." `usage.pace.ignoreBelow`
  now defaults to 0.5: below half of a window used, every stream runs whatever the pace.
  It applies to each window on its own. The boost stays off (no answer yet).
