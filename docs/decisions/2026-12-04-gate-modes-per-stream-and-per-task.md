---
description: Gate modes per stream and per task, what high risk means, and one owner approval per high-risk plan (#286). Marc asked for gate modes per stream, set by the orchestrator, and settled on this shape.
topic: gate modes per stream per
status: active
---
# 2026-12-04: Gate modes per stream and per task

Marc asked for gate modes per stream, set by the orchestrator, and settled on this shape.

- **Layers.** Project default and per-gate modes, then the stream's, then the task's. Each
  layer can only tighten what is below it, except a stream loosened with the owner's yes.
- **Levels.** The project and its streams are off, warn or block. **Strict** exists only for
  one task. It means block, plus no ratchet exceptions, a clean adversarial review of the
  final commit (`orchid task review <id> --adversarial --verdict clean`), and evidence re-run
  on that commit (which the done gate already demands).
- **Risk tiers tighten.** Low follows the stream, medium is at least block, and high is
  strict. The orchestrator or the owner can also make one task strict
  (`orchid gates set all strict --task <id>`). A task never loosens.
- **Loosening needs the owner.** `orchid gates set <gate|all> <mode> --stream <s>` tightens at
  once. Loosening run by an agent becomes a confirm question, applied when the owner says yes
  and dropped on a no. Run by the owner directly, it applies at once. Every change is a
  `gates.changed` event.
- **Shown where work is watched.** The board (dashboard and `/orchid streams`) shows each
  stream's modes and each open task's effective mode when it is block or strict.
  `orchid gates show` lists them all. `orchid gates report` adds a per-stream section: a
  stream still in warn whose tasks finished with nothing that would have been refused is
  "ready for block".
- **A project's "off" stays off.** A high-risk task does not switch on a gate the project
  disabled.
- Modes are stored in the ledger's settings table (`gates.stream:<id>`, `gates.task:<id>`), so
  this needed no schema change.

## Amended 2026-12-08: one approval per high-risk plan (#286 D3)

The owner approves a high-risk plan once. Where the spec gate holds the task (block or strict),
the spec is written before the plan approval is asked, and that yes approves the spec as well,
since both are the same file: the spec question is skipped while the plan reads as it did when
the owner was asked. Landing then needs no new yes: the plan approval covers it until the work
departs materially from the plan, risk or authority. That means the plan reads differently from
when the owner was asked, a gate on the task was forced past after the yes, or no approval is on
record. What counts as the plan (`planDigest` in src/ledger/spec.ts) is read so that only a
material change departs from it. The template's own comments are left out, exactly as Orchid
writes them (the draft line and the high-risk definition, `templateComments` in
src/ledger/plans.ts), so deleting them asks nothing; any other comment, or a reworded one, is plan
text, so nothing can hide in a comment. Each section counts as its heading and
its text with whitespace collapsed across the section, so re-wrapping a paragraph is the same
plan; sections are compared as a set, so moving one is too, while renaming, adding or removing one
(a `### Test plan` inside Scope, say) is not. Under ## Files a line that only names a path is left
out, so adding or removing a file to touch is not a departure on its own; prose there counts.
Under ## Test plan a line may be added without a departure only when it adds one of the
project's configured test commands (`isConfiguredTestLine`): a `release.checks` entry or a
pattern of the test job kind (the default patterns, such as `npm test` and `pytest`, count),
exactly, or followed by the runner's own subcommand words from one table (`vitest run`, `watch`
or `related`; `cargo test` or `nextest run`; `go test`; `dotnet test`; `npm test` or `run test...`;
jest none), then arguments that each start with `-` or contain `/` or `.`, none of them a shell
word such as `rm`, `curl` or `and`, a flag of more than three dash-joined words, or a path of
nothing but plain words (`also/rewrite/the/session/store`); or `orchid run test|check -- <such a command>`;
backticked or not; plain ASCII, with no shell operator (`&&`, `||`, `;`, `|`, `&`, `>`, `<`, `$(`,
a backtick) and no `$` anywhere. Anything else departs, a command the project never configured
included. Removing or editing an approved
line, command or prose, departs. (Amended after review, three times: the first version left Files
and Test plan out entirely, so scope written there slipped past the approval; the second counted
every Test plan line and every re-wrapped line, so adding a test or reflowing a paragraph asked
the owner again; the third let any backticked lowercase command through, `` `npm test && curl
... | sh` `` and `` `CI=1 ...` `` included, and dropped every HTML comment, so scope could hide
in one; the fourth took any words after a configured command as its arguments, so
`npm test and also rewrite the session store` or `npm test -- --exec rm -rf src` passed. Prose
behind a command is now refused wholesale rather than modelled, #317 class 1; the fifth read
`npx vitest run` as prose, since `run` is a bare word, and let prose through shaped as a flag or a
path, hence the subcommand table and the two shape checks. They over-refuse on purpose: a false
departure only asks the owner again.)
Only then does landing ask, once per head commit, naming what departed. The adversarial review,
the evidence on the final commit, the protected-file question and the release question are
unchanged.

## Amended 2026-12-08: what high risk means (#286 D4)

The owner defined high risk proportionately. Work is high risk when it touches security,
permissions or sandboxing; spending; publishing; the owner's config or protected files; when it
can lose data; or when it is a consequential architecture change that is hard to reverse, or a
compatibility break or data migration that is hard to undo for users or their data. "Where
justified" is part of the definition: a compatibility change or migration that is easy to undo
is not high risk on that account. Ordinary engineering work, such as refactors, internal changes
and tests, is not high risk. The definition lives in one constant
(`HIGH_RISK_MEANS` in src/ledger/gates.ts). The plan template and drafted plans carry it as a
comment in ## Risk, so it never sets the tier itself, and the approval gate's message repeats it.

