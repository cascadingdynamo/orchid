---
description: Orchid is measured against plain Claude Code on fixed tasks graded by hidden tests; tokens come from Claude Code transcripts for both arms, interventions from the ledger when there is one; the tooling makes no model calls and the report has numbers and caveats, never verdicts (#107, part A).
topic: measurement harness evaluation hidden tests transcripts tokens interventions report
status: active
areas: src/measure, measure, scripts/measure.ts
---
# 2026-12-08: Measure Orchid as a harness

Issue #107: Orchid tests that its gates work, but not whether they make agents more effective.
Part A builds the measurement tooling and the tasks; part B, the runs, waits for the owner.
The protocol is in [docs/measurements/README.md](../measurements/README.md).

Decisions:

- **Tokens from the transcripts, for both arms.** `sessions.cost_usd` is never written, and the
  ledger's token totals cover the orchestrator only; a plain session has no ledger at all. Claude
  Code's transcripts carry each message's usage for every session and subagent, so both arms are
  counted the same way. A message written over several lines is counted once.
- **Interventions from the ledger when the arm kept one.** In an Orchid session the later user
  turns are the supervisor's messages, not the owner's. Without a ledger, the messages typed after
  the first prompt are the interventions.
- **Contents never leave the transcript.** The parser returns counts, timestamps and token
  numbers; run.json stores transcript paths. A run's results can be published as they are.
- **A run's ledger is read from a copy.** Opening a ledger runs its migrations; the copy keeps the
  run's own file as it was.
- **One grader for every arm.** The finished tree is copied, the task's hidden tests are added to
  the copy, and the hidden and regression tests run there with Node's own test runner (no
  dependencies to install). The run's repository is never changed.
- **Hidden tests are graded from a private copy, and their reading is recorded.** Agents run as
  the owner's user and could read `measure/tasks/*/hidden`; `prepare` copies them to
  `~/orchid-measure-private` (0700) for grading, and `collect` records only whether a transcript
  names them. Graded code runs in its own process group with a trimmed environment, killed whole on
  timeout; it is not sandboxed beyond that.
- **Runs live outside this repository** (`~/orchid-measure`): Claude Code reads the CLAUDE.md files
  above where it starts.
- **A script, not an `orchid` command.** `scripts/measure.ts` is for measuring Orchid, not part of
  using it, so it adds nothing to the command set agents see.
- **Numbers, not verdicts.** The report has a row per run, a median row per arm and a fixed
  caveats block; a test keeps verdict and target words out of it. This follows
  [mechanisms earn their place](2026-12-07-mechanisms-earn-their-place.md): metrics inform, they
  don't dictate.

Not built: switches for narrower arms (one mechanism off, compaction only, a trimmed prompt).
Each needs a switch in Orchid first, and none is worth adding before the first round shows
whether the two-arm comparison says anything.
