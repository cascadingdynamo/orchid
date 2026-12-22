# GitHub as the record

<!-- orchid:description GitHub, GitLab, Gitea or Forgejo as the record: issue sync, milestones, epics, PR links, CI and ADRs. -->

With `github.repo` set, GitHub holds the durable record and markdown files are views of it.
Orchid uses the `gh` login on your machine, or a narrow token for the one repository when you
give it one ([A narrow GitHub token](#a-narrow-github-token)). Every
`syncMinutes` (default 5) the daemon, or `orchid issues sync` by hand, does one pass:

Anyone, agents included, reads one issue or pull request with `orchid issues show <n>` or
`orchid pr show <n>` (title, state, labels, body and the last comments; `--comments <n>`). It
goes through the same forge layer, so agents never run gh, glab or tea themselves.

- **In.** Issues labelled `orchid` join the inbox; `orchid:queued` promotes them. Edits on
  GitHub win: a new title, a milestone added, changed or removed, a `priority:<n>` label, `lane:`/`severity:`
  labels. With no `lane:` label, an issue labelled `bug` (or `type: bug`, `type/bug`, `type::bug`, `kind/bug`, `kind:bug`,
  `kind::bug`, `bugfix`, `hotfix`, `defect`, `crash`, `regression`, `security`), or titled as a bug report ("Bug: ...",
  "Fix the crash when ..."), joins the fix lane, which runs even when usage pacing holds features
  back ([Bug reports go to the fix lane](../decisions/2026-12-08-bug-reports-go-to-the-fix-lane.md)). Closing an issue finishes (completed) or drops (not planned) its task. Issues
  labelled `adr`, `epic` or `orchid:epic` are records, not work: they never become tasks
  (one imported before this rule is dropped, and its issue left open).
- **While a task runs.** Each sync checks its linked issue for changed completion criteria,
  checklist points and material comments, even without the intake label. Orchid compares
  the latest 20 comments, ignoring its own status notes and simple acknowledgements.
  It tells the orchestrator once per change, with a command to read the thread. If the
  brief changed, the orchestrator stops the worker, updates the plan and starts a fresh
  worker. A comment never grants approval.
- **Out.** Every roadmap task and inbox item gets an issue, labelled `lane:<lane>`,
  `severity:<s>`, `bug` for root-cause bugs, and its release goal as the milestone. Inbox items
  are filed without `orchid:queued`, so promoting stays your call (`fileInbox: false`
  keeps them off GitHub). Progress is a label and one comment per change.
- **Roadmap.** Each release goal you set (a `##` phase of ROADMAP.md, or a goal you accepted
  in [the first plan](direction.md#the-first-plan)) is a milestone with an
  `Epic: <goal>` tracking issue whose sub-issues are its tasks. A phase or milestone that is
  not a goal, and Next release, never becomes one. On a project that has no release goals
  yet, the next sync after updating stops making milestones for its roadmap phases and for
  Next release; milestones and epics already on the forge are left as they are. The epic closes when they
  are all done and reopens if one comes back. `roadmap: false` turns this off.
- **Done.** A finished task's issue is closed only once its work is on main: its stream is
  merged, its stream's PR is merged, or one of its commits is on `origin/main`. Until then
  the issue stays open with the label `orchid:waiting-to-land` and one comment naming the
  branch and PR; it closes with the PR linked when the work lands. A dropped task's issue is
  closed as not planned. A bug that comes back gets a comment and its issue reopens.
- **PRs.** A stream's PR must say `Closes #n` for the issue of each task whose work it
  carries: done or being verified, with a commit on the branch. A planned or ready task that
  was only routed to the stream is not named, so merging the PR cannot close it undone. The
  `pr_links` gate warns (or, in block mode, refuses `stream update --status merged`
  <!-- docs-check: ignore-next-line -->
  without `--force`). `orchid init` writes `.github/pull_request_template.md` asking for
  the issues, the plan and the decision record. Where streams land through PRs,
  `orchid stream pr` opens the PR with those lines written, and the gate reads the PR's body
  on the forge (also its `Plan:` and `Decision:` lines); see
  [Landing streams on main](merging.md).
- **Projects board (optional).** Set `github.project` to `{"owner": "you", "number": 3}`
  and give the board fields named Status, Lane, Stream, Target and Priority (single
  select or text; missing ones are skipped). Needs `gh auth refresh -s project`.
- **Decisions.** `orchid adr add` files an issue labelled `adr` (Context, Decision,
  Consequences); link it from the PR as `Decision: #n`. Without GitHub it is written to its own file in
  docs/decisions/. One record per decision: while an ADR is open for the same task or topic,
  `adr add` refuses and names it. Change it with `orchid adr amend <n> --text "..."` (a comment
  on the issue, or a dated line under Amendments in the file), or replace it with
  `adr add ... --supersedes <n>`, which closes the old issue or marks the old file superseded.
- **ROADMAP.md.** `orchid roadmap render --write` regenerates it from the ledger: phases,
  epics, each task's status and issue, and each section's text kept. Once generated, edit
  the issues and milestones for those tasks. `next` no longer reads it for gaps.
  The roadmap keeps your [release commitments](releases.md#release-commitments) across renders.
- **Stream threads** in Discord get a line with the PR and issue links when they change.
  Every issue or PR number Orchid posts is a link to its page on your forge, and every
  Discord message about a task, PR or issue links to its page there.

### When an issue closes

A finished task closes its issue only when a passing `orchid run` is recorded for it, and the
closing comment names that run. A task marked done without one (imported as done, or moved
past the gate) leaves its issue open, and the sync says which. Landed is not enough either: a
fresh verifier checks every point of the issue on the default branch first, and until then the
issue stays open with one comment listing what is left. An issue the verifier could not reproduce
is labelled `orchid:cant-reproduce`, and one whose reproducing test fails in CI on the default
branch reopens. The sync keeps each issue's author and labels: a `bug` label makes its task one
the verifier reproduces first, and only an issue you filed counts as yours (one Orchid filed with
your login, or with an author it does not know, does not). A stream whose PR was squash-merged
lands its tasks with the forge's merge commit. See [built, landed, verified](honesty.md#issue-verification).

A roadmap section that names its issue, such as `### Task 1: Seam (#113)`, links the task to
#113 instead of filing a new issue; tasks that share an issue close it with the last of them to land.
For a plan-shaped roadmap with prose sections, set `"roadmapTasks": "^Task \\d+:"` so only
those headings count as work.

On a repository that already has issues, start with `"dryRun": true` in `github` (or
`orchid issues sync --dry-run`): the sync prints every issue, milestone, label and comment
it would write and changes nothing, and the daemon does not sync. It works on a copy of the
ledger in Orchid's scratch folder, never the temp folder. Then `--apply` once, or
set `dryRun` to false.

It degrades step by step. Without write access only the intake runs, and without the
`project` scope the board is skipped; each is reported once, and `orchid github doctor`
says what to fix. A step that fails (a 403 on milestones, say) is skipped and the rest
carries on.

```json
"github": { "repo": "you/app", "fileInbox": true, "roadmap": true, "project": { "owner": "you", "number": 3 } }
```

### A narrow GitHub token

Your `gh` login can usually do anything you can: change the repository's settings, or delete
it. Orchid needs much less, so give it a token for this one repository:

1. On GitHub, open Settings → Developer settings → Personal access tokens → Fine-grained
   tokens → Generate new token.
2. Under Repository access, choose Only select repositories and pick the project's repository.
3. Under Repository permissions, set Contents, Pull requests and Issues to Read and write.
   Metadata is Read-only, which GitHub sets for you. Leave everything else at No access.
4. Add the token to Orchid's secrets file (`~/.config/orchid/.env`, or `%APPDATA%\orchid\.env`
   on Windows) as a line `ORCHID_GITHUB_TOKEN=<the token>`, with Orchid stopped: an editor that
   saves by replacing the file leaves the new one readable to agents' sandboxes already running
   ([sandbox.md](sandbox.md)). To remove it later, run `orchid setup --clear ORCHID_GITHUB_TOKEN`
   (safe while Orchid runs); never delete the file.

Orchid reads the token from that file each time it uses GitHub, so it needs no restart. Every
`gh` call Orchid makes gets it as `GH_TOKEN`, in place of your `gh` login, and Orchid's `git push`
and `git fetch` to a remote at `https://github.com` use it through a credential helper that
reads it from git's environment (an ssh remote keeps your ssh key). It never goes on a command line or into a log, and agents never get it: their
sessions start without `ORCHID_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`. Without the token,
Orchid uses your `gh` login as before. Git gets the token only for the remote it will use, read as
git reads the command's options, and never when the command names `--repo`, `--upload-pack` or
`--receive-pack`.

Agents' own shells have no `gh` login and no token. An agent acts on GitHub through Orchid's
commands (`orchid stream pr`, `orchid pr show`, `orchid issues show` and the rest), which run with Orchid's login.

`orchid doctor` asks GitHub what the login in use may do in the repository. If it is an admin,
doctor warns that the login can change repo settings and delete the repo, and names the file to
put the token in. Without a token, it recommends one in one line. A fine-grained token may not
reach a Projects board owned by your user account; then the sync skips the board
(`github.project`) and says so once.

## GitLab, Gitea and Forgejo

The same record works on other hosts. Orchid reads the host from the `origin` remote and
talks to it through that host's own CLI, which keeps the login, so Orchid stores no token:

| Host | CLI | Log in |
|------|-----|--------|
| GitHub | `gh` | `gh auth login` |
| GitLab (gitlab.com or self-hosted) | `glab` | `glab auth login` (`--hostname` for your server) |
| Gitea, Forgejo, Codeberg | `tea` | `tea login add --url https://your.host` |

`github.repo` names the repository on any host (`group/subgroup/name` works on GitLab). For a
self-hosted server whose name doesn't say what it runs, set `"forge": {"kind": "gitlab"}`
(or `github`, `gitea`); `forge.host` overrides the host, and `forge.login` picks one of
several tea logins. For GitHub Enterprise, log in with `gh auth login --hostname` and set
`GH_HOST`. Off GitHub, name the forge in orchid.config.json (`forge.kind` and `forge.host`):
Orchid reads where main really is only from a forge the config names, never from one the remote
URL chose ([Where main really is](authority.md#where-main-really-is)).

What a host lacks is turned off, and `orchid github doctor` says so:

- **Board.** The Projects board is GitHub's only.
- **Epics.** GitHub uses sub-issues, GitLab links the tasks as related issues, and Gitea
  and Forgejo get a comment on the epic for each task.
- **Pull requests.** GitLab's merge requests count as pull requests for the PR links gate.
  On GitLab the review check before a merge reads each reviewer's state, the merge status,
  and the threads the project requires resolved.
- **CI.** GitLab pipeline statuses (every page; the latest-created result per job counts; allowed failures pass) and Gitea or
  Forgejo commit statuses become `ci` runs. Every host gets the `orchid: not ready to land` label
  on a PR whose head went back for fixes; GitHub and GitLab also cancel that head's runs, and
  Gitea and Forgejo, which have no API for it, let them finish
  ([Costly checks wait for a landing candidate](merging.md#costly-checks-wait-for-a-landing-candidate)).
  On GitHub, a cancelled required job that no step and no runner ever touched is runner capacity:
  when nothing else holds CI, Orchid reruns exactly that job once per commit
  (`actions/jobs/<id>/rerun`), then reports an infrastructure blocker. Other hosts give no step
  data, so a cancelled job there stays a failure.
- **Releases.** Published on each host, with its own compare link. GitLab has no prerelease
  flag, so a prerelease says so in its name.
