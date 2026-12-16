---
description: Round 3 fixes: plans, slots, and a readable #orchestrator. From Marc's round 3 run.
topic: round 3 fixes plans slots
status: active
---
# 2026-12-04: Round 3 fixes: plans, slots, and a readable #orchestrator

From Marc's round 3 run.

- **Plans are drafted, not left to the model.** Roadmap tasks start planned and need
  `.orchid/plans/<id>.md`, but nothing wrote it, and `orchid next` only offered ready tasks,
  so it said "wait" while nine tasks sat at planned. (Warn mode did not block anything:
  `task ready` was simply never called.) Now `task add` of a planned task and `task
  promote` draft the plan from the task's roadmap section (the heading that contains the
  `--ref` text): the section as Scope, a "medium" risk guess, done-criterion and test lines
  as the Test plan, backticked paths as Files. `orchid next` gains a `plan` action: when no
  stream can continue or open, it names the best planned task whose dependencies are done
  and its plan, drafting it if missing. The draft starts with a `<!-- draft: -->` line; the
  plan gate treats that as unchecked, so block mode wants a human or the orchestrator to
  read it first, while warn mode lets it through and logs `gate.would_block`.
- **Finished streams give their slot back.** An open or in-review stream holds a slot only
  while it has an unfinished task or an editor at work (or no tasks yet). A stream whose
  tasks are all done shows as "done, waiting to merge" and no longer blocks new streams.
  Orchid still does not merge or close branches itself (the no-automatic-deletion rule);
  #orchestrator says when a stream is ready to merge.
- **#orchestrator is written by Orchid, not the model.** The orchestrator's text from every
  step (narration, hashes, plans) no longer goes to Discord; it stays in the session log
  and the terminal. What #orchestrator gets:
  - the orchestrator's answer to a message the owner typed there: only the last text of
    that turn, with a note on the message asking for at most three short sentences that
    name tasks by title;
  - one line per task event, formatted from the ledger: "Started **Add sum.js** (M1) in
    math." (changed by 2026-12-13-a-worker-start-has-one-notice: none while the orchestrator
    answers the owner, and none for a stream's last task built), "Done: …", "Blocked: …", "Paused: …", and "Stream X has finished all its tasks
    and waits to be merged";
  - one board message, edited in place on each change and pinned when the bot may (best
    effort: pinning needs the Pin Messages permission): slots in use, each stream with what
    it is doing and how many tasks are done, what is up next by name, and counts of
    planned, inbox and open questions. Questions stay in #inbox with buttons.
  Details (registrations, runs, checkpoints) stay in #activity and the stream threads.
