---
description: Read before adding an owner decision (a question kind, a Discord button, an owner command), changing how the orchestrator hears of one, or using questions.acted_at. What the owner decides is delivered to the orchestrator once, tracked apart from "acted on".
topic: owner answer decision delivery relay orchestrator wake acted_at delivered promote drop merge run button
areas: src/supervisor/owner-decisions.ts, src/supervisor/supervisor.ts, src/discord/control.ts, src/daemon.ts, src/ledger/answers.ts
status: active
---
# 2026-12-11: The owner's decisions are delivered to the orchestrator once

Issues #594, #595 and #540. `acted_at` (someone used the answer) also stood for "the orchestrator
was told". So an answer Orchid used itself was never told (the Run button left the orchestrator
idle), one read at start was told twice, an approval the relay "used" was asked again, and inbox
buttons were told to nobody.

**Decision.** "Delivered" is its own durable fact: the ledger setting `owner.delivered`, the last
event whose owner decisions the orchestrator has read. `src/supervisor/owner-decisions.ts` turns the
events after it into one message, for answers, Run results, inbox decisions and the rest alike.

- The ledger is the queue. Nothing waits in memory, so a decision made while Orchid is stopped,
  paused, clearing or mid-turn is told when it can be: in a new session's first message, or at once
  to an idle one. The mark moves when the turn that read it ends well, so a crash repeats a decision
  and never loses it. Only the turn that carried it counts, never a checkpoint's or another's.
- A turn that failed (an API error counts, though its SDK result says "success") sends it again after
  30 s, 2 min and 8 min. Then the owner is told once and it stops, until they write, decide something
  else, another turn works, or a session starts. A usage limit is no failed try; pause and Idle hold the resend. The count
  is in memory, since a start sends anyway; that the owner was told is in the ledger. Whatever else
  Orchid sent in a failed turn (a worker's result, a session's first message) shares that one backoff.
- It runs in seconds: the daemon's pass at the owner watch's pace (3 s), and at each turn's end. The
  same pass applies what Orchid carries out from an answer (intent, plan pieces). The watch looks
  before anything is applied or told, so a forged answer is put back first.
- Told: every answer, whether or not Orchid acts on it too, since the orchestrator may have been
  waiting on it. Not told: Orchid's own process (usage limit, its updates, scheduled jobs, a cause in
  the machine), an approval whose command already ran, and the first-plan answers (told once applied).
  An approval waits 5 s first, so a command still waiting on it takes it without waking anyone. The
  relay never uses an approval up. A drop or merge by actor `terminal` (maybe an agent) is not told.
- Telling marks an answer acted on, as before, so a later change is an undo request. Not for an
  approval, nor for an answer Orchid carries out: what uses those marks them. A note or change on one
  told but not used yet goes to the orchestrator as it is, with nothing to undo.
- `actors.supervisorTimer` off still stops the passes; the first message of a session always tells.

Alternative: a `delivered_at` column on questions. It would not cover inbox decisions, failed runs
or stream decisions, which are events and no question.

One request takes one approval: `question ask --run "task promote X"` is refused once X is out of
the inbox, pressing an inbox card closes such a question already open, and the orchestrator gets the
link of each message the owner types, so `--serves request:<link>` can prove it.
