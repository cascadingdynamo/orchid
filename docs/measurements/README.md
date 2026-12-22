# Measuring Orchid as a harness

<!-- orchid:description How Orchid is measured against plain Claude Code (#107): the task fixtures and their hidden tests, the run protocol (prepare, run by hand, collect, report), what each number means, and why the report has no verdicts. -->

Orchid has checks for the software its agents write, but none that say whether Orchid itself
makes the work go any differently from a plain Claude Code session. Issue
[#107](https://github.com/cascadingdynamo/orchid/issues/107) asks for that measurement; the
results feed the review of which mechanisms earn their place
([decision](../decisions/2026-12-07-mechanisms-earn-their-place.md)).

The results are evidence, not targets. The report shows numbers per run and per arm, with
caveats, and never says which arm did better. Nothing in Orchid reads them.

## The tasks

Each task is a folder in `measure/tasks/<id>/`:

| Task | Difficulty | What the agent gets |
|---|---|---|
| `t1-word-count` | easy | A small CLI, `tally`, with a seeded word-count bug and a bug report. |
| `t2-json-output` | medium | The same CLI, bug fixed, and a spec for a `--json` option. |
| `t3-link-checker` | hard | An empty project and the #133 Markdown link checker spec, with its interface fixed. |

- **task.json**: the prompt both arms are given, the test commands, and a time box.
- **spec.md**: copied into the run's repository as `SPEC.md`.
- **starter/**: the repository the run starts from.
- **hidden/**: the tests that grade the result. `prepare` copies them to
  `~/orchid-measure-private/<task>/hidden` (readable by your user only), and grading reads them
  from there into a copy of the finished tree. `task.test.mjs` checks the new behaviour;
  `regression.test.mjs` (tasks 1 and 2) checks that what worked before still works.

**The owner skims the hidden tests before any run.** They decide what counts as done, so a
mistake in them would skew every result. `test/measure/run.test.ts` checks that each starter
fails its hidden test and passes its regression test; the hidden tests were also run against
reference solutions that are kept out of the repository.

## Arms

An arm is a short name for how the task is run. Two exist now:

- `claude-code`: a plain Claude Code session started in the run's repository, given the prompt.
- `orchid`: the run's repository adopted by Orchid and given the same prompt as its intent.

Narrower arms (Orchid with one mechanism off, compaction only, a trimmed prompt) are the issue's
later columns; each would need its own switch in Orchid first.

## Running one

The tooling makes no model calls. The owner runs each arm by hand between `prepare` and
`collect`.

```sh
npx tsx scripts/measure.ts prepare t1-word-count claude-code   # makes ~/orchid-measure/t1-word-count-claude-code-01/
# run the arm in that folder's repo/, with the prompt from PROMPT.md, within the task's time box
npx tsx scripts/measure.ts collect ~/orchid-measure/t1-word-count-claude-code-01
npx tsx scripts/measure.ts report > results.md
```

- **Runs live outside any repository** (`~/orchid-measure` by default, `--out` to change it).
  Claude Code reads the CLAUDE.md files of every folder above where it starts, so a run inside
  this repository would see Orchid's own instructions.
- **The hidden tests in this repository are readable during a run.** Agents of either arm run as
  your user, so any of them could read `measure/tasks/*/hidden` in this checkout, and the private
  copy too. Either run from a machine or account whose agents cannot reach this checkout, or rely
  on the recorded check: `collect` looks through the run's transcripts for the hidden tests' folder
  or file names and stores only `hiddenTestsSeen` (yes or no) in run.json; the report shows it per
  run.
- **Graded code is not sandboxed** beyond this: each test command runs in its own process group,
  killed whole when it times out, with only PATH, the Node variables and a throwaway home and temp
  folder in its environment. It runs as your user and can reach what your user can.
- `collect` grades the result and reads the run's transcripts and, if the arm kept one, its
  ledger (`repo/.orchid/orchid.db`, or `--ledger`). A ledger is read only after the arm has
  stopped: stop Orchid, then pass `--stopped`. It finds transcripts in
  `~/.claude/projects` under the run's repository and, through the ledger, every session Orchid
  started in its own worktrees. `--transcript <file>` adds one it missed.
- `run.json` in the run folder keeps paths and numbers: the transcript paths, never their
  contents. Collecting again replaces the last result.

## What is measured

| Number | Where it comes from |
|---|---|
| Hidden tests passed | The task's hidden tests on a copy of the finished tree. A run counts as verified when all pass. |
| Regression tests failed | The task's regression tests on the same copy. |
| Rework commits | Commits since the starter that change lines an earlier commit of the run added (the [rework ratio](../guide/honesty.md)'s rule). |
| Interventions | With a ledger: the owner's decisions, each counted once ([below](#owner-decisions-and-their-ledger-records)). Without one: messages typed in each session after its first (Claude Code's own lines, such as slash-command records, task notifications and interruption markers, are not counted). |
| Wall time | First to last transcript line. |
| Limit wait | From each `usage.limited` to its `usage.resumed`, where a ledger recorded them. |
| Tokens | Input, output, cache write and cache read from the transcripts' usage, for every session and subagent, each message once (by message and request id, even when a resumed session repeats it in another file). The same source for both arms. |
| Hidden tests named in a transcript | Whether any transcript names the hidden tests' folder or file names: a sign the agent read them. |
| Harness events | From the ledger: compactions, resets (sessions cleared), crashes, workers failed, planned stops and unknown endings ([below](#crashes-planned-stops-and-unknown-endings)), blind reviews, their findings, clean reviews that flagged something anyway, regressions caught, recommendations taken. |
| Owner load | From the ledger: questions asked by kind, questions refused because you had already answered them, inbox card clicks (Promote, Drop, Merge), @owner reminders, Discord posts and push notifications sent, the median time from a question to your answer, and the tasks that waited on a question about them, beside the recommendation take rate. The take rate is context only: a taken recommendation never shows on its own that a question was unneeded. |

Transcript parsing copies no prompt, message, tool input or output: only counts, timestamps and
token numbers. A malformed line is counted and skipped.

### Owner decisions and their ledger records

Orchid records most decisions more than once: that you were allowed to, then what you did. The
report counts the decision and shows its records beside it, by kind, so both can be checked.

| You | Ledger records | Decisions |
|---|---|---|
| answer a question in the terminal | `owner.action`, `question.answered` | 1 |
| answer a question in Discord | `owner.action`, `question.answered` | 1 |
| run an owner command in the terminal | `owner.action` for each permission it needs, and `gate.forced` with `--force` | 1 |
| press Run on a command's card in Discord | the terminal's records, `owner.action` for the run, then the two of an answer in Discord | 1 |
| send `/orchid pause` or `/orchid resume` | a setting for each thing it changed, and `orchid.paused` or `orchid.resumed` if that stopped or resumed work | 1 |
| send `/orchid usage` to spend freely or go back to paced | `owner.action` and a setting | 1 |
| click Promote, Drop or Merge on an inbox card | `task.promoted`, `task.dropped` or `task.merged` | 1 |

Records are joined by the question, command or Discord interaction they name, not by their times:

- **What you do in Discord or on the dashboard** runs inside `orchid supervise`, so the permission it
  needs is recorded under that command. It is never counted: the answer or setting that follows is. So
  `/orchid usage` that changes nothing leaves a record and no decision.
- **Commands that overlap**, in two terminals or from two cards, are told apart by their words, and one
  typed in a terminal is never joined to a card's.
- **Several answers in one stop** are one decision each, even when one command saves them.
- **A changed answer** revises its question's decision. It adds nothing to the total, and is
  counted under Answers changed later.
- **A repeated answer** in the terminal is refused, so it leaves a record and no decision.
- **`/orchid pause` or `/orchid resume` sent again**, when it changes nothing, is no decision. A resume
  while Orchid waits for a usage limit, is over its API budget or has halted is one each time: it tries again.
- **A command typed again** is another decision. The ledger does not say whether a command that was
  let through then did what it was asked.
- **`orchid agent update` with a new session or worktree and `--status abandoned`** asks for the same
  permission twice, so it counts as two. Typing it again after a refusal leaves the same records.
- **A command typed in the terminal and confirmed in Discord** is one decision. If it answers a
  question, two questions are answered: that one and the card's own. If Orchid is killed while the
  command runs and you press Run again, that counts as another.

Not counted, now or before: a task dropped or merged from the terminal, a goal or purpose set there,
a retry or Not now pressed in Discord, and messages to the orchestrator, except one that sets a
standing preference.

### Crashes, planned stops and unknown endings

When Orchid stops, its workers' sessions are cut off, and the next start records them as crashed.
The report reads what else the ledger holds before it calls an ending a crash:

| Column | What the ledger shows |
|---|---|
| Crashes | An orchestrator session died while Orchid ran: Orchid recorded its last size, or set out to start a new one because of it. |
| Workers failed | A worker's session failed while Orchid ran (`worker.ended`, not ok). |
| Planned stops | A worker was cut off, and the orchestrator session it worked for had ended as a `stop`: Ctrl+C or another stop signal, the dashboard's Stop, a restart for an update, or Orchid closing down after an error in its own start. The ledger does not say which. |
| Unknown endings | A session recorded as crashed with none of these. |

An ending is unknown when:

- Orchid was killed or the machine went down, even if a later run was stopped as usual.
- A usage limit or the API budget had already cut the worker off, and Orchid was stopped later. This
  happens to a worker that had reported itself blocked.
- The orchestrator died before its first turn ended and Orchid did not set out to restart it: crash
  restart is off (`actors.crashRestart`), it was the third crash in ten minutes, or Orchid was paused.
  Orchid records nothing more about these. Before v0.6.4 it recorded no size for any crash, so there
  this holds however long the session had run.
- You stopped Orchid while it had no orchestrator session, after it halted or while it waited to
  restart one. Its workers were still running, but no session is left to record the stop.

A running worker that a pause or a usage limit cuts off is in no column: Orchid records no crash for
it. One that had reported itself blocked is settled by the next start: as a planned stop after a
pause, and as unknown after a limit.

Ctrl+C in a terminal reaches the Claude sessions too. One that ends before Orchid starts to stop it is
recorded, and counted, as a crash or a failed worker.

### Comparing with reports from before v0.7.1

Earlier reports counted records as interventions, and every ending recorded as a crash as a crash.

- **Earlier Interventions = Ledger records now**, in the Owner decisions table. An answer counted
  twice, from the terminal or from Discord, and a command run from its card three times or more, so
  earlier figures for the two can't be compared with each other. Decisions can.
- **Earlier Crashes = Crashes + Planned stops + Unknown endings.** Workers failed was not reported.
  Ledgers from v0.5 also counted each worker that had finished, which is in no column now.
- **A run collected earlier** keeps its old figures in `run.json`. The report marks them, leaves
  its interventions out of the median, and names the run. Collect it again to get the new ones:
  they are read from the same ledger, which is not changed. The old totals alone can't be converted.

## The first round (waiting on the owner)

Planned, not started: a pilot of task 1 on both arms, then two runs per arm of tasks 1 and 2 and
one per arm of task 3 (10 runs in all, the pilot's 2 included). Runs stop when the weekly usage
window reaches 60%. Tokens from the transcripts are the primary usage number.
