# Building well

<!-- orchid:description Specs for features, spikes, file size tiers, mechanisms earn their place, the warn-mode standard, modularity and comment checks, and lean doc retrieval. -->

How Orchid turns feature requests into proper implementations, keeps the code easy to change,
and keeps agents' context lean. Every rule here is checked in code, except "Mechanisms earn their
place", which agents follow from their instructions; the gates are in [quality](quality.md).

## Specs for features

A request for a feature is a need, not a design. A task added with `--kind feature`, a
foundation, a high-risk task, or a plan that lists `intake.specFiles` (5) or more files carries
a spec in its plan file. `orchid spec template` prints the sections:

- **Problem**, **Extends** (what exists to build on; search first), **Non-goals**.
- **Acceptance criteria** have ids such as `- AC1: commas are quoted`. Orchid saves them at
  ready. At done, each outcome needs proof in the [self-check](honesty.md) and each id
  must appear in a test the branch adds or changes (gate `acceptance`).
- **Assumed reading**: how an ambiguous request was read. Ask the owner one question only
  when another reading would change the design.
- **Easier next time**: what would make this kind of change easier. A foundation worth doing
  first becomes its own task.
- **Class and foundation**, for a high-risk plan and for a plan whose Files fall in a
  `"review": "before-merge"` area of `docs/doc-map.json` (#339). Four short answers: the
  recurring bug class the change belongs to (or "new class: <name>"); the one function that will
  own the rule, and every other place that makes the same judgment today, found by search; what
  actually enforces the boundary (the OS sandbox, the real program, a ref permission), with any
  parsing allowed only to over-refuse; and where the reproduced cases will live as tests. A
  small plan in a before-merge area needs only this section, not a whole spec. Files are read
  the way streams read them: every path on a line counts, annotated or several to a line, and
  a broad path (`src/**`) that reaches a before-merge area counts too. Toward the spec's file
  count, Orchid counts the paths it finds or the Files lines, whichever is more. A
  high-risk plan you approved as written before the section existed is not asked for it until
  it changes. The blind reviewer checks the same thing from the code without reading the answer.

A high-risk plan is approved once, with its spec: where the spec gate holds the task (block or
strict), the spec is written before you are asked, and your Approve covers the plan and the spec
as they read then. A strict task's spec is asked separately only when it is not high risk, or
the plan changed after you approved it.

The spec gate runs at `orchid task ready`. A strict task also needs the owner to approve the
spec, asked once as a confirm question.

## Foundations

`orchid task kind <id> foundation` (or `--kind foundation`) marks structure that later work
leans on: an interface, a registry, a split. Its spec adds **Unblocks**. New-code budgets only
warn for it, and a worse number in existing code needs a one-line reason, not necessarily a fix. The roadmap shows each task's kind.
`orchid adopt` drafts foundation tasks for an existing codebase only where the signals together
justify one: a file over 3,000 lines, a large file (over 800) that also changes often and has no
tests, or logic copied between files. Size is described by its [tier](#file-size), and the Done
when of a split names responsibilities judged by review, never a line count. Characterization
tests come first where the code has none. A file counts as tested when a test imports it, directly or through a module
that re-exports it; a test named after the file is the fallback where imports can't be read. A roadmap section titled `Foundation: ...` becomes a foundation task.

A shared foundation is code most of the project builds on. It gets a doc-map area with
`"foundation": true`. Orchid's own are `src/ledger/ledger.ts`, `src/text/lines.ts` and
`src/config.ts`, the three modules that most of `src/` imports (measured by import fan-in). When a
foundation task goes ready, or a task whose plan Files fall in a foundation area, each open stream
whose plan Files or changed files fall in that area's code gets one line in its notes naming the
change. Only work on the foundation itself hears: streams that merely import it would be most of
them. A note that can't be written is reported in one line and never stops the task's move.
Sequencing beyond the note is `depends_on`, and integration pressure's overlap check. When a batch
needs a new shared foundation, the orchestrator lands it as its own small PR first, and the
batch depends on it. Batches also keep to one tier: high-risk work shares a stream only with
high-risk work of the same bug class, and low-risk work goes in a stream of its own, so it lands
in one round. An idle stream takes work by area only while it holds none, so tiers never mix that way.

## Spikes

A spike settles an open question before production work is committed: how a UI looks, whether a
library does what it claims, which of several designs fits, what an ambiguous request means. It
is not a gate. Plain work goes ahead as usual, and a spike must cost less than the uncertainty or
rework it resolves. A successful spike answers its question or helps you decide; its code is
thrown away.

- **A task of kind spike** (`--kind spike`, `orchid task kind <id> spike` or `orchid task spike
  <id>`), in a stream of its own: Orchid refuses to mix spikes and normal work in one stream.
  Its plan needs only `## Scope`: the question, and what the spike should teach.
- **Cheap or not.** A cheap spike is one task and one agent within `spikes.budget`
  (default 45 minutes and 60 tool calls). One that serves an existing goal, request or task is
  the orchestrator's call. A bigger one, or one that needs your feedback, asks you first: one
  choose question with Run it, Make it smaller (recommended) and Skip.
- **At the budget** the agent is told once to record its finding and stop, and the stream's
  thread says so once. Nothing is stopped or blocked.
- **Showing you.** `orchid share <file> --note "<what to evaluate>"` posts what the spike made
  (a self-contained HTML page, a zip, a diagram, a report, data) in the spike's thread, and a
  revision goes to the same thread. Refused: files that hold or look like secrets (by name, or a
  private-key header or token prefix in the content, inside zips, gzips and tars too, in a
  PDF's streams, strings and attachments, and in a PNG's compressed text and pixels), archives and
  PDFs Orchid cannot read with certainty, encrypted PDFs, and HTML that uses the common ways a page
  reaches other hosts (best effort, not a sandbox). The check fails closed: a PDF whose filter, decode
  parameters or type are defined twice differently, whose stream length fits no endstream, or that
  hides an object inside picture data or another stream, is refused. An incremental update (an
  object defined again, as editors and signers write) is read whole. A file is read as a
  PDF once it has an object header (`1 0 obj`); notes, code and logs that only name `stream`,
  `endstream` or `%PDF-` are shared, and inside a PDF a `stream` counts as a keyword only right
  after a dictionary's `>>`. The check has a budget: what a file unpacks and decodes to
  (about 60 MB unpacked) and the work of walking it (a picture of about 30 million pixels is the most), with
  sizes taken from the data rather than the headers; over it, the file is refused. It runs in a
  worker with its own memory and time limits (60 s), and a check that runs out of either refuses
  the file. Not detected: secrets
  written in UTF-16 or base64, text a PDF draws as glyph IDs (subset or CID fonts, where the
  letters come from the font's own tables), and a zip with more than 64 KB of bytes after its
  end record (#297). A zip made by streaming (`zip out.zip -`) is refused as zip64. Over Discord's upload
  limit it is gzipped once; if that still does
  not fit, it stays here, and the thread gets its path and size (and a preview, with
  `--preview`) while #alerts tells you.
- **Finishing.** No production tests, docs, reviews or self-check. `orchid task done <id>
  --finding "..."` records what it taught in the stream notes, and that finding is the done
  gate's evidence. Once all its tasks are done or dropped, the stream closes by itself
  (dropped, its branch archived here as `refs/archive/<branch>`) and its slot is free.
- **Never lands.** A spike stream gets no push, no PR and no merge, and it cannot be recorded as
  merged, even by you with `--force`.
- **A locked kind.** Once a task has started, or a spike has its finding or has finished, only
  you change its kind (`task kind`, `task spike`), and only you reopen a spike stream. Without
  this, a spike done with a finding could be turned back into normal work and land unchecked.
- **What follows** is your call: implement, explore further, or don't build. Nothing follows
  automatically; an approved direction becomes a normal task through the normal workflow.

See the [spikes decision](../decisions/2026-12-08-spikes-never-land-and-share-what-they-make.md) (#136).

## File size

The owner's tiers (#139), illustrative heuristics, not limits, gates, targets or automatic task
generators:

- Up to 400 lines: routine.
- 401–800: consider cohesion.
- 801–1,500: examine responsibility boundaries when modifying.
- 1,501–3,000: consider opportunities for incremental decomposition.
- Over 3,000: assess whether a dedicated foundation task is justified.

File size alone does not establish a defect, technical debt or priority. Weigh cohesion,
coupling, change frequency, regression history, testability, agent context consumption and the
project's current goals. A large, cohesive, stable file may stay large; a small, frequently
problematic file may need attention now. Improve incrementally during relevant work, never widen
a task's scope only to cut lines, and refactor when the expected benefit justifies the cost and
priority. The `fileLines` health metric and `orchid adopt` name the tier as a hint
([quality](quality.md#code-health-budgets-and-ratchets)).

## How we build here

`orchid setup` and `orchid adopt` offer a docs/principles.md: small modules, one entry file
per area, extension points with a decision note, reuse before copying, and comments that say
why. It is tagged `areas: all`, so a worker editing code gets one line pointing at it.

## Mechanisms earn their place

The rules against stacking guard on guard, and the owner's principle that metrics inform rather
than dictate, live in one place: the
[mechanisms decision](../decisions/2026-12-07-mechanisms-earn-their-place.md) (#103, #140). The
orchestrator prompt and the implementer brief carry the same lines.

## The done self-check

At done, the worker maps each "Done when" line to the test or command that proves it (always
required), names the likely ways the change fails with a test for each, as many as the change
warrants (`none credible: <why>` for a trivial one), and pins with a test each promise a changed
guide adds or changes (gate `selfcheck`; [details](honesty.md#the-done-self-check)). The
reviewer reads it in `orchid task show`.

## The warn-mode standard

Warn mode is there to make an agent think twice. Every warning:

- fires at the moment of action (the edit, the command), or at done for checks that need the
  whole branch;
- names the file, the line, the rule and the usual fix, and has an id such as `W1a2b3c`;
- needs a one-line reason to go past: `orchid warn ack <id> "<reason>"`, or `--reason` on
  the move. An agent's move stops at an unexplained warning; the owner's goes ahead with a note.
  A reason covers warnings only: at done every check runs first, and one that blocks still refuses.

A warning shows once per task, rule and spot, and comes back when that code changes. A fresh
agent on the same task sees the earlier reason instead. Once a reason is accepted for a finding
at a file and line (a comment, a modularity finding), the stream's later tasks are not warned
again for the same rule, file and text while that reason stands; a changed line, another file,
rule or stream is warned as new, and so is the finding once it was fixed or came back without
its reason. A move gate's warning, a bare test run, a whole-file doc read and a check that could
not read the branch are about that task alone, so each task is warned. `orchid warn report` shows which
rules get overridden most.

Warnings follow the code. Each time a check runs again (the done move on a new head commit,
or a move tried again), its warnings whose finding is gone are resolved and drop out of
`orchid warn list` and the done move's list; a finding that comes back is a new warning. A
gate's warning keeps one id across commits (commit hashes are left out of its spot). The done
move, the board, the status page and STATE.md show one line of counts per gate ("Warnings: 3
open (modularity 2, comments 1)"); `orchid warn list --task <id> --open` lists them in full.
The line counts only the open warnings of unfinished tasks, in one query, so it takes no longer
however many finished tasks and their warnings the ledger holds.

## Modularity checks

At done, on what the branch adds (gate `modularity`): runs of `modularity.window` (6) lines
copied from elsewhere, and a third copy of a pattern: consider extracting it; a reason is enough
if the copies may diverge (a run the
same file already had at the merge base, such as re-indented or moved code, is not a copy); imports of
another area's internal files when that area has an entry file; and new interfaces with
methods that no decision note names. Build output and generated files (the health exclude
defaults, such as `dist/`) are skipped, so Orchid's committed `dist/` does not mirror every finding.

## Comments

A comment says why, never what or when (gate `comments`). Flagged as they are written, and
again at done: change-log comments ("updated to fix", "previously", "added by Claude"),
commented-out code, and TODOs with no issue link. At done: a comment above a function whose
body changed while the comment did not (update it, delete it, or confirm it with a reason),
comment growth in an existing file ("comments grew: check each says why"), and new files over
`comments.maxRatio` (35%) comments.

## Lean docs

Agents should find what they need without loading whole explainers.

- Every doc under docs/ has a one-line description: frontmatter `description:`, or
  `<!-- orchid:description ... -->` where frontmatter would show on GitHub.
- `orchid docs find <topic>` returns only the matching sections, with file and lines.
- Reading a doc over `docs.readLines` (150) lines whole adds its section map to the warning
  (gate `doc_read`); block mode refuses the read and gives the map.
- Docs and decisions tagged `areas:` are offered as one line each to a worker editing that
  area's code.
- One decision per file in docs/decisions/; `orchid adr add` writes them that way. Their index
  is never committed: `orchid decisions list` derives it from the files, so two pull requests
  that each add a decision don't conflict (#329). Each has a `topic` and `status`, so duplicates and conflicts are
  found in code ([decisions as data](operations.md#decisions-as-data)). Topics compare in lower
  case, words only; `adr add` refuses a second open one on a topic, so changes go through
  `orchid adr amend` or `--supersedes`.
- `orchid docs check` fails on a missing description or several decisions in one file, and
  prints advice for a section over `docs.sectionLines` (80) lines with no subheading. There
  are no size caps.
