# What the work serves

<!-- orchid:description The purpose and release goals (owner only), orchid roadmap, what each task serves, Next release, the evidence rule, Why this why now, Not now, and the precision badge. -->

Orchid works only on what you asked for. In its first self-run it filled its queue with work it
gave itself: hardening for its own sake, "split handlers.ts" from file-size sweeps, follow-ups
of follow-ups ([the decision](../decisions/2026-12-05-work-serves-an-owner-goal.md)). So every
task names what it serves, and work that serves nothing waits for you.

## The purpose

The purpose is the long-term goal: one sentence, such as "Make a video editor app anyone can
script", and an optional short test for whether work belongs. Release goals are the short-term
goals that serve it ([the decision](../decisions/2026-12-05-a-purpose-above-release-goals.md)).

- `orchid purpose set "<sentence>" [--test "<text>"]` sets or changes it; `orchid purpose`
  shows it. Only you set it: an agent's attempt becomes a question with a **Set the purpose**
  button. The ledger keeps who set it, and Orchid writes it in a marked section at the top of
  ROADMAP.md, so it lives in the repo. Commit that change.
- `orchid adopt` and `orchid setup` ask you for it (see [The first plan](#the-first-plan)). A
  purpose the repo already states (a "Purpose" heading or a `Purpose:` line in ROADMAP.md,
  README.md or docs/) is the recommended answer. They never set it on their own.

## Standing preferences

Tell Orchid once how you want it to communicate or handle routine work. Send one sentence in
`#orchestrator` or a stream thread. With Orchid stopped, use your own terminal.

```sh
orchid preference "Always report roadmap progress as X of Y."
orchid preference "For workers, always read the plan before editing."
orchid preference "Across all projects, always use bullets for handoffs."
```

By default your preference applies to both roles in this project. Add “For the orchestrator”
or “For workers” for just one role. Add “Across all projects” to share it with your other
projects on this machine. A project choice wins over a shared one. Within either scope, the
role's own choice wins. Say “Going forward, show roadmap progress as a percentage” to replace
the first example. The next session gets just the new format. No confirmation is needed.
For example, “Always use prose for each weekly report” replaces “Always use bullets for weekly
reports” while leaving daily reports alone.

Use a clear cue such as “Always”, “From now on” or “I prefer”. Orchid recognizes ordinary
formats, reply styles, report contents and simple steps such as reading a plan before editing.
It reports unclear scope and unsupported wording on an explicit request. It never treats a
preference as permission to change a safety rule, a verification requirement or a protected
setting. It saves only your direct words. A task, attachment, issue, agent suggestion or replay
of an earlier message cannot set a preference.

Project preferences live with your answers in the ledger. Shared ones live in `preferences.json`
in [Orchid's private folder](authority.md#what-is-enforced), outside every checkout. Run `orchid prompt` to see the
[orchestrator's current preferences](context.md#owner-preferences).

## The first plan

A project's first plan comes from you, not from what Orchid finds in the repo
([the decision](../decisions/2026-12-08-plan-from-the-owners-intent.md)). `orchid adopt`,
`orchid setup` and `orchid init` ask three questions. See them with `orchid question list` or in Discord’s inbox.

- what the project is for, in one sentence (it becomes the purpose);
- what the next release should do (the open milestones and the ROADMAP.md and TODO.md sections
  are listed in the question as input, and the first is recommended);
- what is out of scope (Orchid writes it under the purpose in ROADMAP.md and plans no work for it).

**Have a written brief?** With Orchid stopped, run `orchid plan brief path/to/brief.md` from
your terminal. Use plain text or Markdown headings such as `Purpose`, `Requirements` and
`Out of scope`. Unlabelled prose stays together as the release draft. Orchid offers the
first sentence as the purpose and asks you for any missing answer. Review each suggestion,
type **y** to accept, **e** to replace it or press Enter to skip. Ctrl+C cancels the review
without saving. Once you finish, only the answers you chose are recorded. Keep secrets out
of the brief. Orchid shares your answers with Claude and writes the purpose and exclusions
into your roadmap when you run `orchid plan apply` or start supervision.

When your own message already says what a question asks (a detailed request names the purpose,
what to build or what to leave out), the orchestrator drafts that answer from your words
(`orchid plan draft-answer`, once per question): **⭐ Use this answer** takes it in one press, and
**Answer** opens the form with it filled in. Nothing waits on these questions: the work you asked
for goes ahead, and completing it puts Orchid in Maintenance ([actors](actors.md)) (#621).

**Your request is the authority** (#620). A task filed for your Discord message keeps it, word for
word, as you sent or last edited it: `orchid next` quotes it when the task is planned, `orchid task
show` shows it, and the whole message is checked on main once all its tasks have landed. A plan is derived from it: one that
drops something you asked for, or adds something you excluded, is corrected by the orchestrator,
and if it still lands that way the check fails and the task is planned again. You are asked only
for real ambiguity, infeasibility or a material trade-off, once; your answer amends the request.

A project that already has release goals is not asked. Nor is a project with no release goal
that setup or adopt never asked: Orchid does not ask on its own. Its open ROADMAP.md or TODO.md
sections stand for your intent, the orchestrator drafts from them, and each piece question below
is your check. From your answers the orchestrator
drafts the plan as pieces: release goals first, then the tasks under each
(`orchid plan propose-goal` and `orchid plan propose-task`). Each piece is one question with
three buttons, ⭐ **Accept**, **Change** and **Drop**, and a line saying why it recommends
Accept:

- **Accept** on a goal makes it a release goal and adds the tasks its question lists as planned
  work that serves it. The question lists the tasks drafted under the goal (up to ten, and says
  how many more are asked on their own), fixed when it is asked: it never changes while you read
  it, so Accept covers exactly what the card shows. A task drafted, retitled or moved to another
  goal after the question was asked is not added; it is asked on its own once the goal is
  accepted. Each task can still be changed or dropped on its own afterwards. A task's title is
  one line of at most 100 characters, so the card shows every title in full. Accept on a task
  adds it as planned work that serves its goal.
- **Change** asks how it should read, with the draft as the recommended answer; your wording is
  accepted as it stands. Write a goal as "name: what it is for". After Change on a goal, its
  tasks are asked one by one.
- **Drop** discards it. A dropped goal takes its drafted tasks with it and never becomes a
  milestone.

Typing yes, y or ok counts as Accept. Any other answer that is not a button is asked again,
quoting what you wrote.

One answer accepts a goal with its listed tasks, and nothing else. At most five piece questions are open at once, goals first; a task not
listed is asked only once you accepted its goal. Only the orchestrator drafts pieces (workers are
refused), at most 30 waiting at once. A piece whose wording would ask you to run a command is
refused when it is proposed; one whose question still can't be asked shows as failed in
`orchid plan`, with the reason, and the others are asked. Unanswered pieces stay drafts, and nothing starts work on
them. `orchid plan` shows each piece and where it stands; the daemon applies your answers every
minute. With Orchid stopped, `orchid plan apply` in your own terminal does it now; from an agent,
or from a terminal while Orchid runs agents, it applies nothing (only Orchid's own pass or your
own terminal turns your answers into decisions).

An accepted task goes to the fix lane when the orchestrator drafted it with `--lane fix`, or when
its own wording reads as a bug report ("Bug: ...", "fix the crash on export"), so a bug you asked
to fix starts even when usage pacing opens only the fix lane. Neither its goal nor your answer
about the next release decides the lane, since either can ask for a fix and features:
when it is a bug report, the orchestrator is told to pass `--lane fix` on the fix task only. Once
you accept a task, its lane is fixed: the orchestrator cannot move it, and a fix you accepted in
the feature lane waits behind usage pacing (#310 is about letting you move it). `--lane` takes fix,
feature, maintenance, or a lane in orchid.config.json's `lanes`. Orchid's own setup checks are never a task in front of your
request ([Bug reports go to the fix lane](../decisions/2026-12-08-bug-reports-go-to-the-fix-lane.md)).

## The roadmap view

`orchid roadmap` prints the direction: the purpose, each release goal with how it serves the
purpose and its progress in the same built, landed and verified counts as everywhere else
([Built, landed, verified](honesty.md)), then what
waits in Next release for you to promote. `orchid roadmap render` still writes ROADMAP.md from
the ledger and keeps the purpose and [release commitments](releases.md#release-commitments)
at the top. Use one current roadmap and record past decisions in ADRs.

## Release goals

A goal is a milestone or roadmap phase you have said the work is for.

- `orchid goal set <name> [--text "..."] --serves-purpose "<one line>"` sets or changes one;
  once a purpose is set, every goal says how it serves it. `orchid goal list` shows them under
  the purpose, with who set each and when. `orchid goal drop <name>` drops one.
- Only you set goals. When an agent runs `orchid goal set`, it becomes an action question in
  #inbox with one button, **Set goal &lt;name&gt;**: pressing it sets the goal as you. Every
  change is in the ledger with who made it. This is also how Orchid proposes the next release
  goal: a question with its recommendation and one button.
- Roadmap work an agent adds (`--ref`) starts planned only when its phase is a goal. With no
  goal at all, roadmap sections are input to the first plan's pieces, not tasks.

## Every task names what it serves

`orchid task add ... --serves <what>`, one of:

- `goal:<name>`: a release goal;
- `request:<link>`: your request, linked to your Discord message or issue (`#12` works);
- `bug:<proof>`: an evidenced bug (see below).

A task you add yourself is your request, so it needs nothing more. A task from an issue serves
that issue. An agent's `request:` must point at something you wrote: an issue the sync saw you
file (not one Orchid filed, and not one whose author it does not know), or a Discord message you
sent Orchid. A link it cannot confirm sends the task to the inbox, never to ready. An agent never
picks a new task's status (`--status` other than `inbox` is refused): roadmap work for a release
goal starts planned, everything else in the inbox. An agent's task that serves nothing valid, a
follow-up (with one exception below), and every task the sweep or the bug tracker files itself
go to the inbox under **Next release**, and nothing starts them until you promote them (Promote
in #inbox, or `orchid task promote`).

The exception: a follow-up that fixes a proven failure in its parent's own work goes straight to
planned work for the parent's goal. It must serve a recorded failure, `bug:run:<id>` (a run that
failed) or `bug:bug#<n>` (a bug class with a hit from such a run), from the parent task or its
stream. The run must be red CI Orchid read from the forge itself (`orchid ci sync`, which
asks the forge about a full commit and records the commit the forge reports), recorded under the
parent's stream, on a commit in that stream's branch and not already on the default branch, and
not flaky (the same checks on that commit did not also pass). A run in an agent's own shell never
counts, not even your configured `npm test`: the agent controls that shell (its environment, its
ignored files, which commit is checked out, and the exit code it reports back), so it could make
the run fail. Such a follow-up waits in the inbox and you decide. A failure Orchid reproduces
itself, in a checkout and environment it controls, would count too; that waits for the verifier
to reproduce failures. One rule decides all of this, for admission and for bug proof alike
(`src/direction/evidence.ts`). The
parent must serve a release goal you accepted, and must not be done unless its stream is still
open. You approved the goal and the parent's work, so fixing what failed in it is inside that
approval. #inbox gets a notice that needs no answer, naming the failure ("`npm test` failed on
1a2b3c4 (run #42)"), with a Drop button that
works until work on it starts. Naming a parent, or calling a task a fix (`--lane fix`), is not
enough: a follow-up without that proof, for another goal, a new feature, unrelated upkeep or
anything that widens the scope still waits for Promote. One red commit of a stream admits one
follow-up, however many runs, tasks or streams recorded it: a second task citing it waits, with
"the failure on <commit> already admitted <task>". One branch belongs to one open stream. An
admitted follow-up is worked in its parent's stream; one filed in another stream waits. Nothing is admitted while you are reviewing a
parent's follow-ups. The follow-up cap still pauses a parent that gathers too many. Admission and
everything it records happen in one transaction, so it is all or nothing. Once admitted, a task's
kind, milestone, roadmap section and stream are yours alone to change; when Orchid plans it again
after a revert or a regression, it leaves its stream and may start in a new one.

## The evidence rule

A problem Orchid finds (an agent, the sweep, a gate, a review) becomes a task only with a
recorded failure attached: `bug:run:<id>` (a run that failed), `bug:bug#<n>` (a bug class with
real hits from runs or CI, not an agent's own `orchid bug` reports), or a typed `--repro
"<command>" --observed "<the wrong result>"`. Without any of these it is recorded as a note: it
shows in the weekly report and nowhere else. Only real red CI on the stream's own work proves
the bug, by the same rule as above: CI Orchid read from the forge, on the stream's own commits. Anything else, a typed command and output or a run in an agent's shell, is a claim: the
task waits in the inbox under Next release and you decide.

## Why this, why now, and Not now

Each stream's forum post opens with one line: **Why this, why now:** and the chain from its tasks to what they serve, and on to the purpose:
"Parser → release goal M3 → purpose: Make a video editor app anyone can script". Under the post, a **Not now** button:

- moves the stream's open tasks back to the inbox under Next release;
- stops the stream (the orchestrator is told to stop its worker);
- keeps its branch and archives it as `refs/archive/<branch>`, here and on the remote. It is
  never deleted; [branch upkeep](branches.md) treats it as any idle branch later.

The button turns into a badge saying what moved. `orchid stream not-now <name>` does the same.

## Precision

Of the tasks Orchid found itself, the share that were fixed (their work landed on main) rather
than dropped. It shows as a
badge on the board in #orchestrator, on the status page and in `orchid goal list`: 🎯 70% (7
fixed, 3 dropped). A falling number means Orchid is finding the wrong things.
