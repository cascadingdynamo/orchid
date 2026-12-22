# Built, landed, verified

<!-- orchid:description How far work has got (built, landed, verified), proof-linked claims, the done self-check, issue verification by a fresh agent, the rework ratio (owner only) and the blind review of landed streams. -->

Orchid's first self-run called work done while it sat on unmerged branches, and closed an issue
with half of it undone. Everything on this page exists so that no surface says more than the
evidence shows. The decision is in
[docs/decisions/2026-12-05-built-landed-verified.md](../decisions/2026-12-05-built-landed-verified.md).

## Three states, no bare "done"

The ledger keeps its `done` status (the done gate's evidence is about the branch), but no
surface shows it as "done". One function, `workState` in `src/streams/work-state.ts`, decides:

- **built**: the done gate passed on the task's branch; the work is not on the default branch.
- **landed**: the work is on the default branch: its stream merged, its stream's PR merged on
  the forge (a squash merge counts; the forge's merge commit is recorded), or the issue sync saw
  one of the task's own commits there. The landing is recorded with its proof (the merged PR, or the
  commit), so reading the state never runs git.
- **verified**: landed, and a fresh verifier re-ran the proof on the default branch and checked
  every point of the task's issue (see below). A report with no proof line, or that checks no
  point, is not a verification, and every point of the checklist must be covered.

The board (built, landed and verified columns), STATE.md, the forum tags, the Discord board,
feed and stream lines, `orchid status`, `orchid stream list`, `orchid task show`, the generated
roadmap and the scheduled summary all show these. `orchid task done` prints `T1: built`. A new
done move clears an older landing, and a landed revert clears it too.

A run records whether its commit was on the default branch already. Those commits are not the
task's work: a stream fast-forwarded to a new main, then given a red run, has not landed.

## Claims carry their proof

Before the orchestrator's answer is posted to Discord, each sentence that says a known task,
issue (`#12`, `issue #12`) or PR (`PR #40`) is fixed, landed, done, merged, shipped, completed,
finished or resolved is checked (`src/streams/claims.ts`):

- landed work gets its proof added when the sentence has none: `T2 is done (PR #41).`
- built work gets a note: `Issue #12 is fixed (#12: built on \`orchid/parser\`, not landed yet).`
- work not built yet gets a note: `T3 is done (T3: running, not built yet).`

The orchestrator's words are never changed, only added to, at the end of the clause that makes
the claim: `I fixed #12 (#12: built, not landed yet), so you can try it.` A clause is a claim
when it names the task, issue or PR and a claim verb (also complete and closed); a hedge counts
only before that verb in the same clause, so "Done with #12 when CI went green" is a claim and
"Once PR #40 is merged, #12 closes" is not. "Done" followed by another verb ("done reading the
docs for #13"), questions, and references Orchid does not know are left alone. Each note is
logged as `claim.checked`.

## The done self-check

The last check at done (gate `selfcheck`) wants the worker's self-check,
recorded with `orchid task selfcheck <id> --file <file>`, or `--file -` to read it from stdin (an agent's file lies in its worktree:
Orchid reads agents' files only inside the project and its worktrees). `--template` fills in the
task's completion criteria and changed docs. Map each criterion to proof in the same section.

```
## Done when
- rows export as CSV => test/export.ts "exports rows"
- AC1: commas are quoted => test/export.ts "quotes commas"
## Failure modes
- <the likely ways the change fails, in proportion to it> => <the test that catches each>
- (or, for a trivial change: none credible: <why>)
## Doc promises
- docs/guide/x.md: <a promise it adds or changes> => <the test that pins it>
- (or: docs/guide/y.md: no promise changed: <why>)
```

Write at least one testable bullet under `## Done when` in each implementation plan. At ready,
Orchid saves those bullets and the bullets under `## Acceptance criteria`. It puts the plan
path and the saved lines in the implementer's system prompt so they remain available after
compaction. Editing the plan or repeating `task ready` leaves those lines in force. To change
them, you or the orchestrator move the task back to planned, revise the plan and mark it ready.

The self-check covers the saved lines and any additional completion lines in the plan or
linked issue. Keep each acceptance id in its claim. A paragraph, a table or an unclosed
comment in place of bullets raises a finding at ready. At done Orchid names unread sections
and requires proof for all the criteria it could read. With **no criteria**, the self-check
fails even if the worker wrote its own list. Re-plan the task or use the owner override.

Name at least one likely failure with a test, or write `none credible: <why>`. Pin each
promise in a changed guide or say `no promise changed: <why>`. Decision records, plugin
prompts and the changelog are exempt. When git can't list the files the branch changes, the gate and `orchid task selfcheck`
both say Orchid can't tell which docs changed, never that the self-check is complete.
`orchid task show` prints the self-check for the reviewer.

Orchid creates some work directly from an approved stream. A pre-merge correction has to
show that the recorded failure no longer reproduces. A task to finish a PR must address
the open findings Orchid admitted it to fix. Each of these tasks needs a self-check too.

A task Orchid makes to merge main into a stream (`<stream>-sync-…`; Orchid notes each one it makes,
and a task with such an id that Orchid did not make gets none of this) has no plan, so its Done when line is built in: "Main
is merged in and the checks pass on the merged commit". When that is its only Done when line and no
agent recorded a self-check, Orchid records the self-check itself, and the task reaches done with
nothing for the worker to write (#638), but only when all of these hold: the head is exactly git's
own clean merge of the main Orchid named into the head Orchid named (same tree), a passing run of
the project's test command (`release.checks`), exactly as configured with no arguments added, is on
it, and no other gate holds the task. Orchid writes the record only when the move to done happens,
and it stands for that one commit: a later commit needs a new judgment. A conflict resolved by hand,
an extra edit, or any other check run means the worker writes the self-check, as for any task; the
gate says which of these is missing, and the worker's brief names the built-in line and the
`orchid task selfcheck` step.

`selfcheck` and `close_verify` block by default, in every project: the first self-run went past
1,199 warn-mode warnings. An agent's `--reason` does not pass them. It goes to the owner as a
question about that exact commit, with Orchid's recommendation (no), and only the owner's yes
lets the task through. The commit is kept on the question as its own field and matched exactly, so
a reason that names another commit does not stretch the yes to it. A project can set either gate to `warn` or `off` in `gates`.

## Rework ratio

`orchid status` shows each stream's rework, for the owner only, once the stream has landed: how
many of its commits fix its own earlier commits, next to the outcomes it stands for, findings the
blind review reproduced after landing and whether the stream was reverted. It is context, never a
score (#103 rule 6): there is no "high" flag, and agents don't see it (`orchid stream list` and
their briefs leave it out). A non-merge commit counts when its subject starts with `fixup!`,
`squash!` or `amend!`, or when it changes lines an earlier commit of the same stream added (git
blame on its parent, over the lines its diff touches). A commit that says it fixes or addresses
review comments, feedback or findings never counts. It is measured at each done move and shown
from the landing on.

## Issue verification

A fresh agent, the `orchid:verifier` subagent (never the task's implementer), checks an issue
twice. `orchid next` says when.

- **Before planning.** A bug from an issue (labelled `bug`, in the fix lane, or serving a
  `bug:`) is not ready (gate `repro`) until the verifier reproduces it; a feature has nothing to
  reproduce and skips this. The verifier works in a worktree Orchid makes on the default branch
  (`orchid agent register --role worker --kind reviewer --reproduce <id>`) and records
  `orchid task repro <id> --command "..." --output "<what is wrong>" --test "<test>"`. Only that
  verifier, registered with `--reproduce` for the task, or you may record it (#433): the
  orchestrator cannot, and an agent that worked on the task cannot. If it
  cannot, `--cant "<why>"`: someone else's issue is labelled `orchid:cant-reproduce`, gets one
  comment, and is not worked; an issue the owner filed is never dropped, it becomes a question.
  An issue whose author Orchid cannot tell, or one Orchid filed itself, is not taken as the
  owner's: it is labelled the same way and its comment says the author is unknown.
- **Before closing.** The checklist covers the issue's bullets, numbered points and completion
  lines, plus the plan's Done when and Acceptance criteria lines. Work that serves your Discord message, with no
  issue, is checked at two levels (#620): each task checks its own plan and that it adds nothing
  the message excludes; the first task filed for it checks every line of the message on main, once
  all its tasks have landed. Lines about how to work ("work independently") are shown as context,
  not checked. Your answers to questions about a task (`--about task:<id>`) amend the request. `orchid task checklist <id>` prints it with the
  proof to re-run; the verifier checks each point on the default branch and records
  `orchid task verify <id> --file <report>` (`-` reads stdin). Only that verifier, registered with
  `--verify <id>`, or you may record it (#433). Verifiers and reproducers are registered under the
  same rule as blind reviewers: only you or the orchestrator registers one, and only you pass
  `--session`. Nobody who worked on the task (its owner, the
  agents registered for it other than its checkers, its stream's implementers, by agent or
  session) may reproduce or verify it,
  and a checked line must name its point: an empty claim, or one of a few letters, covers
  nothing. A task with no issue is checked the same way against its title and its plan's completion
  criteria, once its stream lands (#609). Until every point is checked, the issue stays open
  with one comment listing what is left (gate `close_verify`). When the verifier's report says
  a point does not hold, the owner is asked whether to close anyway (recommended: no), in one
  question per issue that is updated in place when the points left change; their yes
  closes it, and the closing comment names the points not verified. In `warn` it closes with that
  comment; `off` closes on landing alone. Each failed check
  plans the task again; the third asks you whether to close it anyway instead. Yes closes it as it
  is; no, with a note if you like, has it fixed again.
- **After.** The reproducing test stays in the suite. When CI on the default branch fails in it
  (read from the failed checks' annotations), the task is planned again and the issue reopens,
  citing the run.

## Blind review of landed streams

Every stream that lands is reviewed blind: the `orchid:blind-reviewer` subagent gets only
`orchid review brief <stream>`, the goal (its tasks and their issues' points) and the diff,
pinned when the stream merged. It never sees the stream's notes, plans or handoffs. It works in
a worktree of its own, which Orchid makes detached at the landed commit when the orchestrator
registers it (`orchid agent register --role worker --kind reviewer --review <stream>`; a verifier
gets one on the default branch with `--verify <task>`, or `--reproduce <task>` to reproduce an issue), beside the project in `<project>-checks/`.
It tries to break the change by running it, and asks whether the rule the diff changes is made
in one place. It reports only what it reproduced:
`orchid review finding <stream> --title ... --scenario ... --evidence ... --relevance ... --impact ... --cause ...`.
The brief quotes the owner's request the work serves, exclusions included, as the authority. Each
finding says how it relates to it (`--relevance`), its practical impact and its root cause, one
line each, and goes through the same admission as `orchid task add` (evidence, the parent's
follow-up cap, what it serves):

- **Before merge, a correction** (`request`: the owner's request is not met; `plan`: the accepted
  plan is broken; `security`: a security defect) is fixed in the stream under review without
  asking, and the PR waits for it. While you review the parent's follow-ups (the cap), it waits in
  the inbox.
- **Everything else**, and **every finding after landing**, waits in the inbox under Next release
  for you. A label alone never makes work after landing.
- A second party checks the label: the orchestrator, with your request in view, gives each such
  inbox item a recommendation (Promote for a correction), and a pre-merge PR waits until it has
  ("waits for the orchestrator's look"; its own to-do, never a finish task, so no worker builds
  the improvement into the PR).
  When a pre-merge finding the reviewer called an improvement is really a correction, the
  orchestrator marks it so (`orchid task update <id> --correction`): it is fixed in the stream and
  the PR waits for it. A finding outside your request is refused: that is new scope, yours to add.
- Findings that name the same root cause are one task, at the most serious relevance of them
  (security, then request, then plan, then the rest); each one's evidence is shown in
  `orchid task show`, its issue and its card.

An inbox card shows the item's relevance to your request, its practical impact, and the
orchestrator's recommendation (Promote, keep as a note, or Drop) with one reason, which it gives
with `orchid task update <id> --recommend promote|note|drop --why "..."`. A card without one says
"No recommendation from the orchestrator yet." `orchid task list` shows the same lines under each
inbox item. `orchid review done <stream>` ends the review; its verdict is `issues` only when a
finding is a correction. A review is recorded once: ending it again is refused and changes nothing.
The reviewer records its findings and verdict as soon as its checks finish and leaves its scratch
files, since Orchid remakes the review's worktree itself (a snapshot first). Nothing optional holds the
verdict: a delete it asks for doesn't wait, and a line that both needs your yes and records a result is
sent back to be split ([Command approvals](questions.md)).
A reviewer that noticed something it did not report as a finding says so with
`orchid review done <stream> --flagged "<note>"` (once per note). The review's record keeps the
notes, and a review that flagged something but had no findings is recorded as approved anyway
(`flagged_approved` on its `stream.reviewed` event), so how often reviewers wave through what they
noticed can be measured (#107).

## Review before merge for critical areas

Some areas are too costly to get wrong after the fact: permissions and authority
(`src/authority`, `src/hooks`, `src/supervisor/permissions.ts`), ledger migrations
(`src/ledger/schema.ts`, and `src/ledger/ledger.ts`, which runs them and backs the ledger up
first), release machinery (`src/release`, `.github/workflows`), the supervisor and daemon
(`src/supervisor`, `src/daemon.ts`, `src/daemon`), the models per role and the floor for critical
work (`src/models`, [Models per role](models.md)), and the merging code that enforces this
review (`src/streams/pre-merge.ts`, `land.ts`, `merge.ts`, `blind-review.ts`, `src/forge`,
`src/cli/honesty.ts`, `src/docs/docs-config.ts` and `src/authority/review-gate.ts`; these go beyond
the issue's list, so the gate can't be weakened without a review). Their areas in
`docs/doc-map.json` carry `"review": "before-merge"` (#110). When a stream's PR changes a file
in one of them, the landing check ([Landing streams on main](merging.md#the-flow)) holds it,
after every other check passes, until a fresh `orchid:blind-reviewer` passes the PR's diff at its
head. The hold applies to `orchid stream merge` run by you too.

Which code feeds a security or authority decision is listed once, with a reason per entry, in
`src/docs/review-coverage.ts` (the shell reader, the git safety code, the sandbox and backups,
private files, owner checks and the share check, besides the areas above), and any `src/` file
that uses a gate primitive listed there (an owner or caller check, the dashboard's access check,
the CI verdict, the sandbox plan) counts too. A test holds Orchid's own map to it: every such file
sits in a before-merge area, and every `src/` file sits in some area, so a new file or area can't
go unheld (#340).

- `orchid next` asks the orchestrator for the reviewer. It registers it with
  `--review <stream>`, which makes the reviewer's worktree at the PR's head, and the brief says
  the review comes before the merge. Only you or the orchestrator register a reviewer; a worker is
  refused, and a shell with no agent's variables while Orchid runs agents asks you in Discord. The
  reviewer is a fresh agent: an `--id` that is the caller's own session or already names another
  agent is refused. Only you pass `--session`: the orchestrator's reviewer gets its session from
  Claude Code's SubagentStart when it starts, so the orchestrator can't pick a session and then run
  under it.
- Each finding becomes a fix task in the stream itself (`PRE-<stream>-<n>`, with the scenario and
  evidence in `orchid task show`), not an inbox task or an issue. The stream works again, its new
  head goes up with `orchid stream pr`, and that head gets a fresh review.
- A fix task is done only when a test its branch adds or changes names it (`PRE-parser-2` in the
  test's name or a comment; gate `regression`, #339). That the test fails on the head the
  finding was made on is asked of the fixer and checked by review; the gate checks the name. One guard or table row for the whole class is better than a pile of
  narrow tests. A finding that can't be tested deterministically, such as a race, passes only
  on your yes for that exact commit: the worker's `--reason` asks you, and never passes the
  gate itself.
- A review with no findings passes the PR; the rest of the landing check goes on as before.
- A new head gets a fresh full review, with one exception (#339 P6): a head that only merges the
  base into the head a full review passed keeps that review when every file the base changed is
  a user guide (`docs/guide/**.md`, a regular file), and all of these hold. The merge is the clean
  merge (no file changed on both sides, and nothing else changed in the merge commit). The base
  changed none of the PR's files, nothing in a before-merge area (its code or its docs), and no
  doc of an area the PR's files are in, since a guide can add a promise about code the review
  never judged against it. No task in the stream is high-risk or
  strict. The kept review was a reviewer's full review, not your own record (your yes covers one
  commit) and not itself a kept one. Any other file on the base side means a full review: code,
  decision records, `docs/principles.md`, the doc map, README, ROADMAP, CHANGELOG, CLAUDE.md and
  `.orchid-rules/`, because Orchid's code or agents decide on them. So does any git read that
  fails. A kept review is recorded on the head with what was kept (event
  `stream.premerge_review_reused`, with why) and isn't a new round; when a passed review can't be
  kept, the request for the new review says why (`full_because`). Judging code changes by which
  files import which was tried and rejected: code also relies on what no import shows (an event
  name, a ledger key, an environment variable), so that could never be certain
  ([decision](../decisions/2026-12-09-reuse-a-review-only-across-guide-only-merges.md)).
- Only the reviewer registered for that stream records the review (`review finding` and
  `review done`), and only for the head it was registered for: a push while the review is
  pending needs a fresh reviewer. The stream's worker and the orchestrator are refused. The
  reviewer runs these from its own worktree under its own session: knowing its session or id from
  elsewhere is not enough. Both are frozen when the reviewer is bound, apart from its agent row,
  so editing the row later (`orchid agent update --session` or `--worktree`) can't turn another
  agent into the reviewer. Only you or the orchestrator change any agent's session or worktree, and
  a `--session` another agent already holds is refused, in `agent update` and `agent register`. The owner may record it themselves; it is kept as theirs (`by_owner` on
  the event). A finding needs a review that waits: once the review is done, it is refused.
- A branch that changes a `review` field of `docs/doc-map.json` (or a before-merge area's code
  globs) touches a critical area itself.
- It fails closed: when Orchid can't find the base branch, where the branch left it, or the
  files the branch changes (git fails to list them), or can't read or parse the base's doc map,
  the PR waits and the reason is said once, with what to do (run `git fsck` or fetch again, fetch
  the base, or fix the map); Orchid tries again on its own. Only a base with no
  doc map at all means no critical areas.
- From review round three on a stream, each finding's fix is a class round (#339): its
  `orchid task show` asks the fixer to write the plan's Class and foundation section if it has
  none, or correct it if the finding proves it wrong, and to name the structural option (stop
  patching, change the structure so the rule is made in one place). It asks for an analysis, not
  a rewrite: a point fix can still be right, with the reason in the stream's notes.
- Only corrections hold the PR; an improvement found before merge waits in the inbox. From round
  three the orchestrator reassesses with that rule: corrections stay until fixed (an unmet
  request, a correctness or a security defect is never set aside), and any further refinement must
  justify its value. You are told (in #alerts, and in the stream's landing line) while a
  correction found before merge (an unmet request, a broken plan, a security defect) is still open, with
  the class the stream's plan names, quoted as the plan's words (or that it names none yet).
- PRs that touch no such area are unchanged. Every stream, critical or not, still gets the
  blind review after it lands.

The areas are read from the doc map at the base's head as the forge has it, not a local ref an
agent could move, so neither a branch nor `git update-ref` can drop the field for its own PR.

How the reviewer's session is taken: SubagentStart's payload has no prompt, so it claims the
oldest queued spawn that fits the subagent's type. A reviewer registered with `--review` is
claimed only by an `orchid:blind-reviewer` start, and that type claims nothing else; Orchid's
other role types (`orchid:implementer`, `orchid:reviewer`, `orchid:verifier`) claim only their own
kind, so a reviewer and a worker spawned together each get their own row. The reviewer's session
is written once, in one locked transaction, so two starts at the same moment can't both take it.

The reviewer's session is whatever the SubagentStart hook is told, and `orchid hook
subagent-start` reads its payload from stdin, so who runs the hook decides. Orchid takes a
reviewer's session only from the orchestrator or, when no supervisor runs, from a shell with no
agent's variables (your own session). Who that is comes from the one authority check
([Who is calling](authority.md#who-is-calling)). While a supervisor runs, the hook must show the
key of the orchestrator session the supervisor recorded, which only that session's environment
holds. A made-up session, or the orchestrator's session id read from the ledger, names no one
([#309](https://github.com/cascadingdynamo/orchid/issues/309)). With no supervisor, a hook that
names the orchestrator but keeps a worker's session, or runs anywhere but the main checkout or the
orchestrator's place, is a worker. Workers in sessions of their own reach the daemon only through
their own socket, and the daemon refuses `orchid hook` there. Known limit: in restricted mode
(no OS sandbox) a worker can read the orchestrator's environment, key included, just as it can
write the ledger directly ([sandbox.md](sandbox.md)).
