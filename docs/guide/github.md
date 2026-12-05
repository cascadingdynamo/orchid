# GitHub as the record

With `github.repo` set, GitHub holds the durable record and markdown files are views of it.
Orchid uses the `gh` login on your machine and stores no GitHub token. Every
`syncMinutes` (default 5) the daemon, or `orchid issues sync` by hand, does one pass:

- **In.** Issues labelled `orchid` join the inbox; `orchid:queued` promotes them. Edits on
  GitHub win: a new title, a new milestone, a `priority:<n>` label, `lane:`/`severity:`
  labels. Closing an issue finishes (completed) or drops (not planned) its task.
- **Out.** Every roadmap task and inbox item gets an issue, labelled `lane:<lane>`,
  `severity:<s>`, `bug` for root-cause bugs, and its phase as the milestone. Inbox items
  are filed without `orchid:queued`, so promoting stays your call (`fileInbox: false`
  keeps them off GitHub). Progress is a label and one comment per change.
- **Roadmap.** Each phase (a `##` heading of ROADMAP.md) is a milestone with an
  `Epic: <phase>` tracking issue whose sub-issues are its tasks. The epic closes when they
  are all done and reopens if one comes back. `roadmap: false` turns this off.
- **Done.** A finished task's issue is closed with its stream's PR linked; a dropped one
  is closed as not planned. A bug that comes back gets a comment and its issue reopens.
- **PRs.** A stream's PR must say `Closes #n` for each of its tasks' issues. The
  `pr_links` gate warns (or, in block mode, refuses `stream update --status merged`
  <!-- docs-check: ignore-next-line -->
  without `--force`). `orchid init` writes `.github/pull_request_template.md` asking for
  the issues, the plan and the decision record.
- **Projects board (optional).** Set `github.project` to `{"owner": "you", "number": 3}`
  and give the board fields named Status, Lane, Stream, Target and Priority (single
  select or text; missing ones are skipped). Needs `gh auth refresh -s project`.
- **Decisions.** `orchid adr add` files an issue labelled `adr` (Context, Decision,
  Consequences); link it from the PR as `Decision: #n`. Without GitHub it goes to
  docs/decisions.md.
- **ROADMAP.md.** `orchid roadmap render --write` regenerates it from the ledger: phases,
  epics, each task's status and issue, and each section's text kept. Once generated, edit
  the issues and milestones instead; `next` no longer reads it for gaps.
- **Stream threads** in Discord get a line with the PR and issue links when they change.

A finished task closes its issue only when a passing `orchid run` is recorded for it, and the
closing comment names that run. A task marked done without one (imported as done, or moved
past the gate) leaves its issue open, and the sync says which.

A roadmap section that names its issue, such as `### Task 1: Seam (#113)`, links the task to
#113 instead of filing a new issue; tasks that share an issue close it with the last of them.
For a plan-shaped roadmap with prose sections, set `"roadmapTasks": "^Task \\d+:"` so only
those headings count as work.

On a repository that already has issues, start with `"dryRun": true` in `github` (or
`orchid issues sync --dry-run`): the sync prints every issue, milestone, label and comment
it would write and changes nothing, and the daemon does not sync. Then `--apply` once, or
set `dryRun` to false.

It degrades step by step. Without write access only the intake runs, and without the
`project` scope the board is skipped; each is reported once, and `orchid github doctor`
says what to fix. A step that fails (a 403 on milestones, say) is skipped and the rest
carries on.

```json
"github": { "repo": "you/app", "fileInbox": true, "roadmap": true, "project": { "owner": "you", "number": 3 } }
```
