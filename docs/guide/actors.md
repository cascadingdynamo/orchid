# What acts on its own

<!-- orchid:description Every part of Orchid that acts without you or the orchestrator deciding, its switch and trace; and Idle, which stops development while the orchestrator keeps chatting. -->

## Actors and their switches

Some parts of Orchid act without the orchestrator or you deciding in the moment. Each one is
listed here, in one registry (`src/actors/registry.ts`), with a switch in `orchid.config.json`
(`"actors": {"autoLand": false}` turns one off; every actor is on by default, as before).
`orchid actors` shows each one's state now: on, off, or held by Idle.

Every run checks its switch and Idle, and leaves a trace line logged as the actor itself. Lines
from actors with no other notice go to #activity, batched: at most one post a minute, and
while that post is still the newest in the channel, later lines are added to it by an edit.
Actors whose result already has its notice (an alert, a question, the board) record the line
in the ledger only. An action you approved says so with the time of your yes ("approvals:
Archived docs/old.md to .archive/2026-12-05, on your yes to #7 at 02:14"); none is logged as
"owner".

Development actors stop in Idle; plumbing keeps running. The daemon and Discord read the
switches on each pass; the supervisor's (`supervisorTimer`, `usageLimit`, `crashRestart`,
`reconcile`) apply from the next start. `branches.cleanup: false` still turns off both branch
actors.

<!-- orchid:generated actors -->
- `actors.githubSync` (issue sync; plumbing; every github.syncMinutes (5)): Syncs forge issues, milestones and the Projects board with the ledger. Off: No sync; `orchid issues sync` still runs it by hand.
- `actors.autoLand` (auto-land; development; 5 minutes): Opens PRs for finished streams and merges them once checks are green and review is clean. Off: Finished streams wait; merge them with `orchid stream merge`.
- `actors.branchCleanup` (branch cleanup; plumbing; after each merge): Deletes a merged stream's branch, and its worktree if clean (undo: `orchid branch restore`). Off: Merged branches stay.
- `actors.branchTidy` (branch tidy; plumbing; daily): Deletes merged branches and archives unmerged ones idle for branches.archiveAfterDays. Off: No daily tidy; `orchid branch tidy` still runs it.
- `actors.releases` (releases; development; hourly; a release waiting on its PR, every 5 minutes): Asks whether to release a finished milestone, cuts the release once you say yes, and merges, tags and publishes a release that waits on its PR. Off: No release questions or releases, and a release PR waits; `orchid release` still works.
- `actors.updateOffer` (update offer; plumbing; hourly (checks at most daily)): Looks for a new Orchid release and asks whether to update. Off: No update questions; `orchid update` still works.
- `actors.updateRestart` (update restart; plumbing; 30 seconds): Restarts Orchid onto an approved update at a task boundary, and announces the result. Off: An approved update waits until you restart Orchid yourself.
- `actors.approvals` (approvals; plumbing; every minute): Carries out what you said yes to: archive moves, plugin disables, skill writes, decision merges, and the plan pieces you accepted; applies your answers about the purpose, the next release and what is out of scope. Off: Your yeses wait; `orchid archive apply`, `orchid skill apply` and `orchid decisions apply` carry them out, and `orchid plan apply` (yours only, in your own terminal with Orchid stopped) applies your answers about the plan.
- `actors.skillRetire` (skill retire; plumbing; daily): Asks once whether to keep each skill Orchid made with your approval, after no sign of use for skills.retireAfterDays; never plugins or your own skills. Off: No retire questions.
- `actors.schedules` (scheduled jobs; development; every minute): Runs your scheduled jobs when due (summaries also in Idle; sweeps and orchestrator jobs wait). Off: No scheduled job runs.
- `actors.healthSweep` (health sweep; development; hourly check, weekly run): Writes the weekly health report in #activity; only bugs that keep coming back become inbox tasks. Off: No weekly sweep; `orchid sweep` still runs it.
- `actors.accountClaims` (account claims; plumbing; 5 minutes): Keeps this project's claim on the account's shared stream slots fresh. Off: Other projects on the account may take this project's slots.
- `actors.supervisorTimer` (supervisor; plumbing; every minute): Marks stalled workers, hands failed work to fresh agents (not in Idle), relays answers, reminds you of questions, withdraws command requests nothing can use any more, reloads the plugin. Off: None of these: answers reach the orchestrator only when it asks or starts again.
- `actors.usageLimit` (usage limit; plumbing; when the limit is hit; then every minute): Pauses work at the usage limit and resumes it after the reset. Off: Work still pauses at the limit, but resumes only on /orchid resume.
- `actors.crashRestart` (crash restart; plumbing; after a crash): Restarts a crashed orchestrator with backoff, and clears it after repeated crashes. Off: A crash halts the orchestrator until /orchid resume.
- `actors.reconcile` (reconcile; plumbing; each orchestrator start): Marks agents whose sessions ended as abandoned or stalled, and reports orphans. Off: Agents keep the status they had.
- `actors.discordSync` (Discord sync; plumbing; 2 seconds): Mirrors the ledger to Discord: questions, polls, tags, archiving, Waiting on you, change windows. Off: Discord shows no new ledger changes; commands and chat still work.
- `actors.hooks` (hooks; plumbing; each tool call): Claude Code hooks: refusals and guards (landing, delete, skill writes, Discord, source edits), the sandbox rewrite of Bash, agent and task status. Always on: these are safety rules.
- `actors.usagePacing` (usage pacing; plumbing; 5 minutes): Lowers the stream cap when usage runs ahead of pace. Off: Streams use maxStreams until the hard limit.
- `actors.idleTrigger` (idle trigger; plumbing; 5 minutes; working hours every minute): Turns on Idle once the release in idle.after exists, and outside idle.hours; ends only the Idle the working hours began. Off: idle.after and idle.hours are ignored.
<!-- /orchid:generated -->

## Idle

Idle keeps the orchestrator on as a chatbot, with its context (no clear), and stops
development. Turn it on with `orchid idle`, `/orchid idle`, the dashboard's [state button](dashboard.md#the-state-button), or by setting `idle.after` to a
release tag (such as `"v0.1.0"`): Orchid goes idle once that tag exists, once per tag. Leave it
with `/orchid resume`, the **Resume work** button on the Idle notice, the state button, or `orchid idle off`. Discord and the dashboard share one code path for both (`src/actors/owner-state.ts`). Only
you turn it on or off; the state is kept in the ledger, so it survives a restart.

While idle, Orchid itself refuses new development, whatever the orchestrator tries:

- The supervisor refuses a new worker (the Agent tool), and so does the PreToolUse hook, in
  case the supervisor's callback is not in the path; the CLI refuses an agent's
  `stream open`, `agent register --role worker` and task starts (`--status running`).
  `orchid next` says Orchid is idle.
- Auto-land, releases, the health sweep and scheduled sweeps and orchestrator jobs are held;
  a held job runs once after Idle ends. Scheduled summaries still post. A failed or stalled
  worker gets no fresh agent; its task waits for resume.
- Anything an agent files with `orchid task add` goes to the inbox, so what you ask for while
  idle is kept for later.

Work already running finishes. Your own commands from a terminal still go through. Discord
shows one notice in #alerts when Idle begins, edited when it ends, and the bot's status line
says Idle (beside the Waiting on you count when something waits). Idle is not `/orchid pause`
(or `orchid pause` in your terminal), which stops all Claude use.

### Working hours

`idle.hours` sets when Orchid develops on its own (#415); outside those hours it is in this same
Idle, entered by the schedule, so it saves usage while the orchestrator stays on for chat:

```json
"idle": { "hours": ["weekdays 09:00-18:00", "sat 10:00-13:00", "fri 22:00-02:00"] }
```

- Each window is a set of days and a start-end time, read in `timeZone`. The days use the words
  scheduled jobs use: `daily`, `weekdays`, `weekends`, `mon` to `sun`, and lists such as `mon,wed`.
- An end at or before the start runs overnight: `fri 22:00-02:00` is Friday 22:00 to Saturday
  02:00, named by the day it starts. Overlapping or touching windows merge. Daylight-saving changes
  behave as they do for scheduled jobs.
- Without `hours`, Orchid works all day. A bad entry stops Orchid with an error naming it.
- The daemon checks the hours every minute, so a change takes effect within a minute. Going idle and
  starting again are quiet: no Discord notice, only the status line. If the start of working hours
  does not bring Orchid back, it says so once in #alerts.
- The schedule only ends the Idle it began. Your own Idle, `idle.after`, Maintenance and Pause stay
  until you end them; choosing Idle during the schedule's Idle makes it yours. Maintenance replaces
  the schedule's Idle, and the start of working hours never ends it.
- Your Resume outside working hours (`/orchid resume`, the dashboard's state button, `orchid idle
  off`) lasts until the next window starts; from then on the working hours apply again.
- The schedule's Idle holds what your Idle holds. To let already-approved work land meanwhile, write
  `"hours": { "windows": [...], "landing": true }`: only auto-land runs, with every review, check,
  approval and merge rule it always has.
- Working hours only decide when new work may start. Usage pacing, limits and the account's shared
  slots still decide every start inside them.

`orchid idle status`, the Discord status line, `/orchid status` and the dashboard's state button
show the reason and the next change, for example "Idle outside working hours; work starts again
Mon 09:00" or "Working; working hours end 18:00".

### Maintenance: when the roadmap is done

Orchid also goes idle by itself when the roadmap is done (#130), as the `roadmap done` variant of
the same Idle. Everywhere you see the state it is called **Maintenance**: the roadmap is done, so
Orchid keeps fixing reproduced bugs and security issues and starts no feature work nobody asked
for. The stored state and its settings keep their names (`idle.roadmapDone.fired`). It enters when the project has a ROADMAP file with at least one ROADMAP task, or,
with none, when the work you asked for on its own is done: the tasks that serve your request (a
Discord message, an issue, a task you added or promoted), with no setup answer or plan piece on its
way (setup questions you left open hold nothing) (#621). No roadmap and no request means nothing was
planned, not that it is done. It also needs `orchid next` to find nothing left ("the
roadmap may be done"), no stream or task open (findings in the inbox are yours to promote and do not
hold it back; the notice counts them), everything that landed has its blind review and
its verification, and the forge confirms every ROADMAP task's issue is closed (a task of a
roadmap phase or section; fix-lane tasks are not roadmap work). If the forge can't be reached, or
no forge is set up while a ROADMAP task has an issue, it does not enter and says so once. The
check runs in Orchid itself, at the end of each issue sync pass, or every minute where no issues
sync. `orchid next` only reads: agents run it, and no agent turns Idle on or off (#608). You get one Maintenance notice in #alerts, with the **Resume work** button, and the
terminal says it when it enters and at each start while it lasts. For a standalone objective the
notice names what you asked for. A new request goes to your inbox; promoting it, Resume, or
answering a setup question you had left starts development again. It does not enter while the
orchestrator is still answering a message of yours.

Following [what Orchid takes on after the roadmap](../decisions/2026-12-07-after-the-roadmap.md),
this variant still lets fixes through:

- Reproduced bug and security fixes run (#415), in two steps. For any bug or security fix (the
  fix lane, and critical tasks) a checking agent may start and reproduce it; a fix with no issue
  records its proof with `orchid task repro` too. Only you, or a checking agent registered with
  `orchid agent register --role worker --reproduce <task>`, may record that proof; the
  orchestrator cannot, and `--kind reviewer` alone does not make an agent a checker. The fix itself starts once it has a recorded
  reproduction or an evidenced bug (`--serves bug:<proof>`), or is a bug or security issue from the
  forge, whose verifier must reproduce it before work starts. `orchid next` offers
  them, and their streams, workers, task starts and fresh agents are allowed. A stream counts as
  a fix only when every task it names is one (its `--lane` does not decide), and a worker only
  when its `--task` is one. The same rule holds where the worker starts: `orchid agent start`
  starts one only when its task is fix work, and the hook lets an Agent spawn through only when the
  worker its `[orchid:<id>]` tag names has a fix task.
- Work that landed is still checked: a verifier or blind reviewer Orchid registered for it starts,
  a feature's too.
- Open PRs still land and finished releases go out (auto-land and releases run).
- The orchestrator keeps answering you.
- New features, planning from roadmap gaps and upkeep for its own sake (the health sweep,
  scheduled sweeps) are refused with the reason; a failing check with evidence is a bug.

It ends when work that is not a fix is queued: a new ROADMAP task, any task you add or promote out
of the inbox, or a roadmap section with no task. A section that any task ever covered, a long-finished one
included, is not a section with no task. A ROADMAP issue filed on the forge arrives through
the sync in the inbox, like any synced issue, and ends it once you queue it. The change is noticed
at Orchid's next check (a sync pass, or within a minute where no issues sync); you can also resume. After you resume, the same roadmap does not put it back;
it can enter again once new ROADMAP tasks exist and are done.

## Paused

`/orchid pause` or `orchid pause` closes the orchestrator's session and its workers, marks running
tasks paused, and holds every actor above but the safety hooks and the Discord sync, so nothing
runs on a timer: no landing, releases, sync, sweeps, scheduled jobs or healing. `orchid actors`
shows them as held (paused). `/orchid resume` or `orchid resume` lifts it, and the fresh
orchestrator picks the interrupted tasks up first.
