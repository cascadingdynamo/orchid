---
description: A project's first plan starts from the owner's answers (purpose, next release, out of scope); the orchestrator drafts goals and tasks as pieces, and the owner accepts, changes or drops each one, a goal together with the tasks its question lists (#286); no phase becomes a milestone, epic or task before that (#97).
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

## Settled 2026-12-08: roadmap work and fix follow-ups under an accepted goal (#286 D2)

The open question was whether tasks an agent adds later with `--ref` under an accepted goal
should also become pieces the owner accepts one by one. The owner settled it: work Orchid files
goes straight to planned work when it genuinely serves an accepted goal and lies within authority
already delegated. So `--ref` roadmap work for a release goal keeps starting planned ([Roadmap
tasks an agent adds start planned](2026-12-04-roadmap-tasks-an-agent-adds-start-planned.md)),
and so does a fix follow-up (`--lane fix`, kind normal) that serves the accepted goal its parent
task serves. Citing a parent alone is not enough (the owner's refinement): a follow-up for another
goal, a feature, a spike, a foundation, unrelated upkeep or a scope expansion still waits for
Promote. An admitted follow-up logs `task.admitted` and posts a notice in #inbox that needs no
answer and keeps a Drop button; the follow-up cap still applies.

## Amended 2026-12-08: a goal is accepted with its listed tasks (#286 D1)

The owner reversed "there is no accept-all" for one case. A goal's question lists the task drafts
under it (up to ten), and Accept on the goal accepts exactly those listed tasks: each becomes
planned work serving the goal, as if accepted on its own. The list is kept on the goal's piece; a
task drafted while the question is open updates the question in place, and a task reworded after
the owner answered, or drafted later, is not taken from the card but asked on its own. After
Change, the goal is accepted in the owner's words and its tasks are asked one by one. Each task
can still be changed or dropped on its own afterwards. A first plan of three goals and fifteen
tasks then needs three goal answers instead of eighteen piece answers.

