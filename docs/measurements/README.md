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
- **hidden/**: the tests that grade the result. No arm sees them: they are copied into a copy of
  the finished tree only when it is graded. `task.test.mjs` checks the new behaviour;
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
- **Agents must not reach `measure/`.** The hidden tests are in this repository. A plain session
  started in a run folder does not look here; for the `orchid` arm, check that the Orchid the run
  uses is an install whose agents cannot read this checkout (an npm-style install leaves
  `measure/` out: `package.json` lists only `dist`, `plugin` and a few files).
- `collect` grades the result and reads the run's transcripts and, if the arm kept one, its
  ledger (`repo/.orchid/orchid.db`, or `--ledger`). It finds transcripts in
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
| Interventions | With a ledger: owner answers, owner actions, forced gates, pauses and resumes, and settings applied from Discord. Without one: messages typed after the first prompt. |
| Wall time | First to last transcript line. |
| Limit wait | From each `usage.limited` to its `usage.resumed`, where a ledger recorded them. |
| Tokens | Input, output, cache write and cache read from the transcripts' usage, for every session and subagent, each message once. The same source for both arms. |
| Harness events | From the ledger: compactions, resets (sessions cleared), crashes, blind reviews, their findings, clean reviews that flagged something anyway, regressions caught, recommendations taken. |

Transcript parsing copies no prompt, message, tool input or output: only counts, timestamps and
token numbers. A malformed line is counted and skipped.

## The first round (waiting on the owner)

Planned, not started: a pilot of task 1 on both arms, then two runs per arm of tasks 1 and 2 and
one per arm of task 3 (10 runs in all, the pilot's 2 included). Runs stop when the weekly usage
window reaches 60%. Tokens from the transcripts are the primary usage number.
