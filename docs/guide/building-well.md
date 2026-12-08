# Building well

<!-- orchid:description Specs for features, file size tiers, mechanisms earn their place, the warn-mode standard, modularity and comment checks, and lean doc retrieval. -->

How Orchid turns feature requests into proper implementations, keeps the code easy to change,
and keeps agents' context lean. Every rule here is checked in code, except "Mechanisms earn their
place", which agents follow from their instructions; the gates are in [quality](quality.md).

## Specs for features

A request for a feature is a need, not a design. A task added with `--kind feature`, a
foundation, a high-risk task, or a plan that lists `intake.specFiles` (5) or more files carries
a spec in its plan file. `orchid spec template` prints the sections:

- **Problem**, **Extends** (what exists to build on; search first), **Non-goals**.
- **Acceptance criteria** with ids: `- AC1: ...`. At done, each id must appear in a test the
  branch adds or changes (gate `acceptance`).
- **Assumed reading**: how an ambiguous request was read. Ask the owner one question only
  when another reading would change the design.
- **Easier next time**: what would make this kind of change easier. A foundation worth doing
  first becomes its own task.

The spec gate runs at `orchid task ready`. A strict task also needs the owner to approve the
spec, asked once as a confirm question.

## Foundations

`orchid task kind <id> foundation` (or `--kind foundation`) marks structure that later work
leans on: an interface, a registry, a split. Its spec adds **Unblocks**. New-code budgets only
warn for it, but existing code must not get worse. The roadmap shows each task's kind.
`orchid adopt` drafts foundation tasks for an existing codebase only where the signals together
justify one: a file over 3,000 lines, a large file (over 800) that also changes often and has no
tests, or logic copied between files. Size is described by its [tier](#file-size), and the Done
when of a split names responsibilities judged by review, never a line count. Characterization
tests come first where the code has none. A file counts as tested when a test imports it, directly or through a module
that re-exports it; a test named after the file is the fallback where imports can't be read. A roadmap section titled `Foundation: ...` becomes a foundation task.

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

The orchestrator prompt and the implementer brief carry three rules against stacking guard on
guard ([decision](../decisions/2026-12-07-mechanisms-earn-their-place.md), #103): no new check,
warning, gate or guard without a reproduced failure that cost something or an owner request; a
fix to a mechanism added in the last 14 days asks the owner to simplify it, remove it, or keep
it and add the fix, with a recommended answer; and one enforced boundary (sandbox, ref
permissions, snapshots) beats several parsers, so a new mechanism names what it replaces. They
are instructions, not a gate: a check that refuses new checks would break the first rule.

## The done self-check

At done, the worker maps each "Done when" line to the test or command that proves it, names
the three likeliest ways the change fails with a test for each, and pins each changed guide's
promises with a test (gate `selfcheck`; [details](honesty.md#the-done-self-check)). The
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
agent on the same task sees the earlier reason instead. `orchid warn report` shows which
rules get overridden most.

Warnings follow the code. Each time a check runs again (the done move on a new head commit,
or a move tried again), its warnings whose finding is gone are resolved and drop out of
`orchid warn list` and the done move's list; a finding that comes back is a new warning. A
gate's warning keeps one id across commits (commit hashes are left out of its spot). The done
move, the board, the status page and STATE.md show one line of counts per gate ("Warnings: 3
open (modularity 2, comments 1)"); `orchid warn list --task <id> --open` lists them in full.

## Modularity checks

At done, on what the branch adds (gate `modularity`): runs of `modularity.window` (6) lines
copied from elsewhere, and a third copy of a pattern, which should be extracted (a run the
same file already had at the merge base, such as re-indented or moved code, is not a copy); imports of
another area's internal files when that area has an entry file; and new interfaces with
methods that no decision note names. Build output and generated files (the health exclude
defaults, such as `dist/`) are skipped, so Orchid's committed `dist/` does not mirror every finding.

## Comments

A comment says why, never what or when (gate `comments`). Flagged as they are written, and
again at done: change-log comments ("updated to fix", "previously", "added by Claude"),
commented-out code, and TODOs with no issue link. At done: a comment above a function whose
body changed while the comment did not (update it, delete it, or confirm it with a reason),
comment growth in an existing file, and new files over `comments.maxRatio` (35%) comments.

## Lean docs

Agents should find what they need without loading whole explainers.

- Every doc under docs/ has a one-line description: frontmatter `description:`, or
  `<!-- orchid:description ... -->` where frontmatter would show on GitHub.
- `orchid docs find <topic>` returns only the matching sections, with file and lines.
- Reading a doc over `docs.readLines` (150) lines whole adds its section map to the warning
  (gate `doc_read`); block mode refuses the read and gives the map.
- Docs and decisions tagged `areas:` are offered as one line each to a worker editing that
  area's code.
- One decision per file in docs/decisions/; `orchid adr add` writes them that way, and the
  index there is generated. Each has a `topic` and `status`, so duplicates and conflicts are
  found in code ([decisions as data](operations.md#decisions-as-data)). Topics compare in lower
  case, words only; `adr add` refuses a second open one on a topic, so changes go through
  `orchid adr amend` or `--supersedes`.
- `orchid docs check` flags a missing description, a section over `docs.sectionLines` (80)
  lines with no subheading, and several decisions in one file. There are no size caps.
