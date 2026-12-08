---
description: A project's first plan starts from the owner's answers (purpose, next release, out of scope); the orchestrator drafts goals and tasks as pieces, and the owner accepts, changes or drops each one on its own; no phase becomes a milestone, epic or task before that (#97).
topic: first plan owner intent pieces adopt setup accept change drop
status: active
areas: all
---
# 2026-12-08: Plan from the owner's intent, approved piece by piece

The last self-run turned a roadmap that `orchid adopt` drafted into epics #32 to #34 that the
owner never chose. [Work serves an owner goal](2026-12-05-work-serves-an-owner-goal.md) already
required every task to name a goal the owner set; this makes the first plan come from the owner
too (#97).

## Decision

- **Ask first.** `orchid adopt`, and `orchid setup` on any project, ask three text questions
  through the normal question flow: the purpose in one sentence, what the next release should
  do, and what is out of scope. What the repo says (a stated purpose, the README's first
  sentence, open milestones, ROADMAP.md and TODO.md sections) is the recommended answer or listed
  in the question as input; it never becomes a goal on its own. A project that already has
  release goals is not asked. The purpose answer sets the purpose; out of scope is written under
  it in ROADMAP.md.
- **Pieces.** The orchestrator drafts the plan from the answers with `orchid plan propose-goal`
  and `orchid plan propose-task`: goals first, then the tasks under each, each task naming its
  goal. Each piece is one choose question with Accept, Change and Drop, Accept recommended with
  a reason. A task is asked only once its goal is accepted and never under a dropped goal.
- **One answer, one piece.** Accept on a goal sets the release goal; Accept on a task adds it
  planned, serving the goal, in the goal's milestone. Drop drops the piece (a goal takes its
  task drafts with it). Change asks for the owner's wording, with the draft recommended, and
  accepts it as it stands. There is no accept-all, and unanswered pieces stay drafts.
- **Closed routes.** The adopt draft of ROADMAP.md and the `orchid init` templates hold no
  phases; what adopt found moves to PLAN.md as input. With no release goal, the orchestrator
  prompt and `orchid next` say to draft pieces instead of adding roadmap sections as tasks. The
  GitHub record makes milestones and epics only for goals the owner set.

Defaults the owner approved with the plan: at most 5 piece questions open at once; the
orchestrator drafts the pieces; existing projects with goals skip the intent questions; Change
applies the owner's wording directly; Accept on a task gives a planned task.

## Mechanisms earn their place

Nothing new gates work. The questions, their ⭐ recommendation and buttons are the existing
question kinds; pieces and answers live in the kv table, like goals; the answers apply in the
existing approvals pass, the way an approved archive request does. It retires the routes above:
adopt's drafted phases and `--apply` copying them whole, the found-purpose action question (the
found purpose is now the recommended answer), the template's "1. First milestone", the prompt
line that added every roadmap section as a task, and a milestone for every phase a task named.

## Open owner question

Should tasks an agent adds later with `--ref` under an accepted goal also become pieces the
owner accepts one by one? That would reverse [Roadmap tasks an agent adds start
planned](2026-12-04-roadmap-tasks-an-agent-adds-start-planned.md), so it is not changed here:
such tasks still start planned. It waits for the owner's call.

## Amended 2026-12-08: goal-less projects are asked once; a dropped goal frees its name (#211)

- A project with no release goal that setup or adopt never asked (an existing one from before
  #97) planned from its ROADMAP.md sections with no word from the owner, and nothing ever asked
  it. The daemon's approvals pass now asks the three intent questions once for such a project
  when ROADMAP.md or TODO.md has an open section. Once means once per project (a kv flag): a
  project asked before, by setup, adopt or an earlier pass, is not asked again, even if the owner
  cancelled those questions. A project with goals, or with no open section, is not asked; a
  roadmap that gains an open section later is.
- A goal piece the owner accepted kept the goal's name after the owner dropped the goal with
  `goal drop`, so the goal could not be proposed again. An accepted piece whose goal is no longer
  set now lets go of its name: proposing it again starts a new draft, in a new place in the
  proposal order, asked like any other. No task can be proposed under it until it is accepted
  again.
