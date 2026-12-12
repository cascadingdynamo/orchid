---
description: Read before changing how a task's owner request is kept or shown, the verifier's checklist, the setup (intent) questions' recommendations, or when Orchid enters Maintenance. The owner's request message is the authority over the plan; a standalone objective completes into Maintenance.
topic: owner request brief authority plan verification checklist relay intent draft answer maintenance roadmap done standalone objective completion inbox
areas: src/direction/record.ts, src/streams/checklist.ts, src/cli/honesty.ts, src/cli/app.ts, src/direction/intent.ts, src/discord/question-view.ts, src/discord/control.ts, src/streams/roadmap-done.ts, src/streams/next.ts, src/discord/idle-notice.ts
status: active
---
# 2026-12-11: The owner's request is the authority; a standalone objective completes

Issues #620 and #621, from the Discord run in #605 (Markdown link checker brief). One root: the
owner's request was kept, but nothing used it as the record of what was asked.

## Where the request lived

- **Discord.** The bot keeps every owner message it relays as `relay:<message id>` (text, channel;
  only the bot writes it, and an owner edit updates it). A task filed for it names the message's link
  in `serves` (request:<link>), and an agent's link is accepted only when that relay exists. So the
  verbatim brief was in the ledger, tied to the task by link, but no reader followed the link.
- **`orchid task add` (the owner's terminal).** The title is the request (`serves` = "added by the
  owner"). Nothing longer exists to lose. An owner-filed **issue** body is kept as `github.body:<n>`
  and was already the verifier's checklist.
- **The terminal session.** What the owner types to a Claude session never passes an owner-authority
  path, so it cannot be the authoritative request; their `task add` or issue is.

## Why JSON was dropped and URL checking added unnoticed

The first orchestrator session read the brief and wrote a matching plan, but the write failed and a
supervisor restart ended the session. The next session got only "the owner promoted link-checker
('Markdown link checker CLI')"; `orchid next`, `task show`, the verifier's `task checklist` and the
blind reviewer's goal all showed the title alone. It planned from the title ("Assumed reading"),
listed JSON under Non-goals and added HTTP checks. The plan had no `Done when` section, so the
verifier's checklist was the title, which it ticked. The relay was also saved only after the message
was handed to the session, so a fast turn could file its task before the link was valid.

## Decision

**#620.** Existing records only: the request is read from `serves` + `relay:` wherever a task is
read (`ownerRequest`, src/direction/record.ts), so it survives restarts and clears.
- `orchid next` (plan step) and `orchid task show` quote it; the implementer is pointed at it.
- The orchestrator prompt and the orchid-plan skill say the request wins: keep every explicit
  requirement, add nothing it excludes, correct the plan yourself, and ask only for real ambiguity,
  infeasibility or a material trade-off, once, with `question ask --about task:<id>`. No plan review.
- Verification at two levels. The objective is the tasks serving the same message; its root is
  the first filed. Each other task checks its own plan plus "adds nothing the request excludes".
  The root checks every line of the request (bullets and sentences: an exclusion in prose counts),
  and its verification waits until every task of the objective has landed, so the whole request is
  checked once, against main, before completion. An unpromoted inbox task is not a commitment and
  does not hold it; Maintenance waits for the root's check to pass; objective work landing after it
  passed runs it again. Lines about how to work ("work independently",
  "choose ... yourself") are context, shown and never checked. The verifier (and the blind
  reviewer's goal) see this; an unticked line is
  the existing failed check: the task is planned again for the orchestrator, no owner question until
  the existing third failure. `task checklist` prints the owner's answers about the task, which amend
  the request. The one new check is that the checklist has these lines; no new gate.
- The relay is saved before the message goes to the session.

**#621.** Setup questions: `orchid plan draft-answer <kind> "<text>" --why` (orchestrator) puts a
draft from the owner's own words as the open question's recommendation, once per question. Discord
shows "⭐ Use this answer" (one press) and prefills the Answer form. Nothing waits on these questions.

Completion reuses the roadmap-done Idle (Maintenance, src/streams/roadmap-done.ts): with no ROADMAP
task, the tasks that serve an owner request are the planned set. When they and every other task are
done, landed, verified and reviewed, no streams are open and no setup answer or plan piece is on its
way, and no owner message is waiting for or in its turn, Orchid enters Maintenance and says once
what was done. Leaving for a setup answer clears the fired mark, so if no task follows, the same work
settles into Maintenance again. Inbox findings are the owner's to promote,
not open work: they no longer hold completion back (roadmap or not) and are counted in the line. An
answer to a setup question the owner had left resumes development like a new task.

**#618 (wrap-up).** Not needed for the immediate problem: the run ended only by Idle because
completion could not be recognized. With this change it ends by itself in Maintenance once the work in
flight lands and is checked. Wrap-up stays useful for stopping early with work in progress.

## Trade-offs and limits

- Tasks verified before this change that serve a Discord request show as not verified until a
  verifier checks the request's lines.
- "How to work" lines are told apart by a short word list (yourself, independently, ask me, my
  input), and a line that also states a constraint (never, must, don't, without, only, should,
  outside its "ask me" clause) stays a requirement. A line the list misses is checked as one.
- Follow-up tasks are checked against their own plan; the parent carries the request.
- The roadmap and Maintenance texts elsewhere (status line, orchestrator brief) still say "the
  roadmap is done".
- **No flapping (fixed after the first merge).** An applied answer about the next release with no
  goal or piece drafted yet ended Maintenance, while the roadmap path entered it regardless: each
  check undid the last, so Maintenance and its notice came and went every minute (the local-landing
  journey's flake). One rule now both ends Maintenance and holds its start: an owner answer not yet
  applied, or pieces drafted or asked. "Nothing drafted yet" only holds a standalone objective's start.
