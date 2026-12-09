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
and so does a follow-up that fixes a proven failure in its parent's own approved work. All of
these must hold (`admissionFor` in src/direction/serves.ts): it serves a recorded failure
(`bug:run:<id>`, or `bug:bug#<n>` through a hit from such a run) that proves a failure in the
parent's stream by the one evidence rule (`failureEvidence` in src/direction/evidence.ts, which
bug proof for every other task uses too); the parent serves a release goal the owner accepted and
has a stream; the parent is not done, or is done in a stream that has not merged or been dropped;
and it is kind normal. It then goes in the parent's goal. Citing a parent alone is not enough (the
owner's refinement), and neither is the agent's own word: the first version trusted `--lane fix`,
which an agent sets itself, and was changed after review. The second version took any failed
run as proof, so `orchid run test -- false` admitted "Add a brand new plugin marketplace". The
third accepted a configured check (`npm test`) on a clean tree, but its exit code still comes
from the agent's own shell through the daemon's exec RPC: a hang-up reads as 129, an environment
variable or a broken ignored file can force the failure, a hand-written socket client can send
its own exit, and an old commit can be checked out first; and `orchid ci sync --sha` recorded
any red commit the agent named.

So (amended 2026-12-08 after review, #317 class 5, #314) a run proves a failure only when it is
real red CI on the stream's own work: forge CI that Orchid fetched itself. `orchid ci sync` takes
only a full commit id or a branch named in full (`refs/heads/...`, `refs/remotes/...`), since a
short name resolves through tags an agent can make; it asks the forge, refuses when the forge
reports checks on another commit, and marks the run as read from the forge only when every check
names the commit (GitLab and Gitea statuses name none, so their runs are kept but prove nothing);
only that call site sets the mark. The run's stream must
be the parent's, and its commit must be in that stream's branch and not on the default branch. It
must not be flaky. A local run, configured or not, proves nothing: such a follow-up waits in the
inbox, which is the safe default. A failure Orchid reproduces in a context it controls (the
verifier, or an Orchid-run check in a clean checkout with Orchid's own environment) would also
count; that waits for the verifier to reproduce failures. A guard test keeps every admission and
bug-proof path on the one rule. The notice and the CLI line name the evidence, such as "CI failed on 1a2b3c4 (run #42)". A follow-up without such proof, for
another goal, a feature, a spike, a foundation, unrelated upkeep or a scope expansion still waits
for Promote. An admitted follow-up logs `task.admitted` and posts a notice in #inbox that needs no
answer and keeps a Drop button; the follow-up cap still applies.

Amended again after the fourth review (#317): admission must not scale past its evidence, and what
it read must not change after it. One red run had admitted four unrelated tasks, the fourth after
the cap question was already open; a `--ref "Foundation: ..."` follow-up was admitted as normal
work because its kind was worked out after admission; and `task kind` could turn an admitted fix
into a feature. So:

- one piece of evidence admits at most one follow-up. A later task citing the same run (or a bug
  class proved by it) waits in the inbox with "the failure on <commit> already admitted <task>";
- nothing is admitted while the parent's follow-up review (the cap question) is open;
- `task add` works out everything admission reads (the kind included) before it asks, in one place;
- what admission read (kind, serves, parent) and what it set or derives from (milestone, roadmap
  section) is frozen for anyone but the owner once `task.admitted` is logged. A guard test checks
  that every fact admission reads is in that frozen list.

Amended after the fifth review (#317): the claim was keyed to the run record, not the evidence.
`ci sync` deduplicated per task, so one red commit synced with no task, as P1 and as P2 made three
forge runs that admitted three unrelated tasks. And admission was not atomic: `task add` claimed
the runs, then wrote the task, what it serves, its kind, the cap check and the `task.admitted`
event one by one, so a `task kind` could land in between, and a crash could leave a planned task
with no event. So:

- the evidence is a stream's red commit, `<stream>:<commit>` (evidence.ts `evidenceIdentity`). The
  claim is `admission.evidence:<stream>:<commit>`, so every run recording that commit for that
  stream is the same claim; `ci sync` also records a red forge answer once per stream and commit,
  under any task (a pass is still recorded per task, since the done gate reads the task's own);
- a whole `task add` is one ledger function, `fileTask` (src/direction/admit.ts), in one
  `BEGIN IMMEDIATE` transaction: the admission decision, the claim, the task row, what it serves,
  who found it, its kind, the follow-up cap and the event. If any step fails, all of it rolls
  back, the claim included. Each path that changes a frozen fact reads the lock in its write's own
  transaction (`task kind`, `task spike`, `task update`, `stream open --task`, `recordServes`);
- every ledger transaction now begins IMMEDIATE (src/db/sqlite.ts). A deferred one read first and
  took the write lock at its first write; when another process had written in between, SQLite
  answered "database is locked" at once, with no busy wait, which parallel `task add`s hit even
  without `--serves`;
- an admitted follow-up is worked in its parent's stream: one filed in another stream waits for
  Promote, and one filed in none goes to the parent's. The stream is frozen with the other facts.

Amended after the sixth review (#317): the evidence identity still named the stream, so it could be
split by relabelling. Two streams could share one branch: with a second stream on the parent's
branch and the parent (not itself admitted) moved into it, `ci sync --stream <second>` recorded the
same red commit again under the new label, and it admitted a second task. And freezing the stream
broke Orchid's own reopen: a landed revert or a regression on main plans the task again with no
stream, after which `stream open --task` refused it as a move, and `orchid next` offered the same
task forever. So:

- the evidence is the red commit alone (evidence.ts `evidenceIdentity`), and the claim is
  `admission.evidence:<commit>`; `ci sync` records a red forge answer once per commit, under any
  task or stream, and says where it is already recorded. That the run's stream is the parent's
  stays the evidence rule's own check (`whyNotEvidence`);
- one branch belongs to one live stream (ledger.ts `addStream` and `updateStream`, in their own
  transactions): a stream on a branch another open stream holds is refused, so no work has two
  streams' labels. Nothing needed a shared branch; a merged or dropped stream's branch is free;
- the stream is frozen only while the task has one (record.ts `streamLock`): Orchid's own clears
  (landed.ts after a revert, verify.ts on a regression, not-now.ts) take it out, and the next
  stream it opens in is free, then frozen again. Every assignment of an existing task's stream
  goes through record.ts `assignStream` (`stream open --task`, and `orchid next`'s adoption, which
  skipped the check before); a guard test holds that every other `stream_id` write is one of
  those clears, to none;
- `fileTask` judges the evidence with git before it takes the write lock, keeping git's answers,
  then judges again and claims inside the transaction from them; a git question the first look did
  not ask is answered "cannot tell", so git never runs while the lock is held and a change in
  between only makes the task wait. `stream open` adds the stream and assigns its tasks in one
  transaction. `ledger.runsOnCommit` reads an index (migration `runs-commit-index`);
- the path rule is one: a `## Files` line counts as a bare path only if it is not prose shaped as
  a path (spec.ts `proseAsPath`, the rule a test command's path argument already used).

Amended after the seventh review (#317): `stream open --worktree` made the stream's clone before the
branch check, so a refused open left a clone on another stream's branch, and a retry under the same
place name reused it. Branch names were compared as typed (`refs/heads/x`, `X` and `x//y` slipped
past). A waiting stream freed by a merge was refused on a ledger that already shared a branch. So:

- every refusal of `stream open` is asked before anything is made on disk (the stream name, the
  branch, the tasks); the transaction asks again, and if it still refuses, the clone this call made
  is removed (admin.ts `removeFreshStreamWorktree`). An existing place is reused only when it has the
  requested branch checked out (git's own answer, admin.ts `checkedOutBranch`);
- branches compare by ledger.ts `branchKey` (no `refs/heads/`, `./` or extra slashes, case-folded);
- a branch is claimed when it changes or a merged or dropped stream comes back, never when a live
  stream moves between live states; `orchid doctor` lists live streams that share a branch;
- the hint for a red commit held by another stream names that stream's run, and says the owner's
  path is to promote the task (evidence.ts `recordedUnder`). A command to move a run to another
  stream was not added: a run's stream is part of the evidence rule, and promoting needs no proof;
- every `updateTask` patch is an object literal, or a patch typed without `stream_id` (the GitHub
  sync's `GithubTaskPatch`); a guard test holds both.

## Amended 2026-12-08: a goal is accepted with its listed tasks (#286 D1)

The owner reversed "there is no accept-all" for one case. A goal's question lists the task drafts
under it (up to ten), and Accept on the goal accepts exactly those listed tasks: each becomes
planned work serving the goal, as if accepted on its own. The list is frozen on the goal's piece
when the question is asked, and the card is never updated in place, so an Accept can only cover
what the owner saw (amended after review: the first version re-listed an open card, so an answer
given on an older view could add a task the owner never saw). A task drafted, retitled or moved to
another goal after the question was asked is not taken from the card but asked on its own once
the goal is accepted; each such listed task logs `piece.skipped` with the reason. Beyond ten, the
card says how many more drafts are asked on their own. After
Change, the goal is accepted in the owner's words and its tasks are asked one by one. Each task
can still be changed or dropped on its own afterwards. A first plan of three goals and fifteen
tasks then needs three goal answers instead of eighteen piece answers.

## Amended 2026-12-08: goal-less projects are not asked; a dropped goal frees its name (#211)

- A project with no release goal that setup or adopt never asked (an existing one from before
  #97) has open ROADMAP.md or TODO.md sections and no answer from the owner. The daemon does not
  ask it the intent questions. Under the owner-interaction principle the owner approved in #285
  (owner authority does not require constant owner involvement: no avoidable questions, nothing
  waits on the owner unless a boundary requires it), a fresh set of questions here would only
  restate what the roadmap the owner wrote already says. Instead those open sections stand for
  the owner's intent: the first-plan prompt tells the orchestrator so, to draft pieces from them
  keeping to what they say, and to ask and wait for nothing first. The piece questions (Accept,
  Change or Drop: one per goal, covering the tasks it lists, and one per task asked on its own)
  are the owner's check, so nothing becomes a goal or a
  task without the owner's yes. The prompt waits only for intent questions that are open: never
  for ones that were never asked or were cancelled. Setup and adopt still ask as before.
- A goal piece the owner accepted kept the goal's name after the owner dropped the goal with
  `goal drop`, so the goal could not be proposed again. An accepted piece whose goal is no longer
  set now lets go of its name: proposing it again starts a new draft, in a new place in the
  proposal order, asked like any other. No task can be proposed under it until it is accepted
  again.
