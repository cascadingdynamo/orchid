# orchid

Orchid supervises a long-running Claude Code orchestrator so it can be cleared and
reloaded at any time. The project state lives on disk in a SQLite ledger, a supervisor
owns the orchestrator's lifecycle, and you steer it from Discord.

See ROADMAP.md for the build phases and what still needs testing on a real machine, and
docs/decisions.md for the reasoning behind each choice.

## Install

```sh
npm install       # .npmrc skips install scripts, so no C compiler is needed
npm run build
npm link          # puts `orchid` on your PATH, which the hooks call
npm test
```

## Set up a project

In the repository the orchestrator will work on:

```sh
orchid init                     # or: orchid init --template node
```

This creates `orchid.config.json`, a `ROADMAP.md` if you have none, adds `.orchid/` to
`.gitignore`, and merges Orchid's hooks into `.claude/settings.json` (your own hooks are
kept). Point `rules` in `orchid.config.json` at your existing rules files.

From here a plain Claude Code session in that folder already works: on startup and after
every `/clear` the orchestrator gets its agents, tasks, open questions and last
checkpoint from the ledger.

## Discord

1. Create a private server with only you in it, and turn on Community mode (Server
   Settings, Enable Community) so forum channels work.
2. Create text channels `#inbox`, `#orchestrator`, `#alerts`, `#activity`, and a forum
   channel `tasks`, or let Orchid create them: `orchid supervise` creates any that are
   missing when it starts (and `orchid discord setup` does it on its own). Mute `#activity` and `tasks`.
3. In the Discord developer portal, create an application and a bot. Turn on the Message
   Content intent (needed to read `#orchestrator`). Invite it with the `bot` and
   `applications.commands` scopes and these permissions: View Channels, Read
   Message History, Manage Channels, Manage Threads, Manage Webhooks, Send Messages,
   Send Messages in Threads, Create Public Threads, Use Slash Commands, Add Reactions,
   Attach Files, Manage Events, Pin Messages. Manage Webhooks lets it post under each
   stream's name; without it, stream posts carry the name in bold instead. Without Manage
   Events there is no weekly review event, and without Pin Messages the board is not
   pinned; everything else still works. A bot invited before December 2026 needs the new
   link for these. If the bot can't see the server, Orchid prints an invite link with exactly
   these permissions.
4. Copy `.env.example` to `.env` and fill in the token, your user ID and the server ID
   (turn on Developer Mode in Discord to copy IDs). Optionally set `NTFY_URL` for a push
   fallback when Discord is down.

Phase 1 check: `set -a; . ./.env; set +a; npm run bot` posts to #inbox and echoes your
replies.

## Run the supervisor

```sh
set -a; . /path/to/orchid/.env; set +a
cd /path/to/your/project
orchid supervise                    # Discord + orchestrator
orchid supervise --no-discord       # terminal only
orchid supervise --dashboard 7420   # plus a read-only page on 127.0.0.1:7420
```

Run it on a machine that stays awake. The supervisor answers the orchestrator's permission
requests itself (see `orchestratorBash`, `workerBash` and `allowedTools` in
`orchid.config.json`), so the project folder does not need to be trusted first, and every
refusal shows up in #alerts. In Discord, every command is under `/orchid`, so
it never collides with another bot's: `/orchid status`, `agents`, `pause`, `resume`, `clear`,
`answer`, `next`, `streams`, `priority`. Talk to the orchestrator
in #orchestrator. Inbox items get Promote, Merge and Drop buttons in #inbox. Each stream gets
one thread in the `tasks` forum, and its agents post in #activity under the stream's name.

### How you answer questions

Agents choose only the kind of question; Orchid alone decides how it looks in #inbox, the
same way every time (the mapping is in `src/ledger/questions.ts`):

| Kind (`orchid question ask --type`) | Options | In #inbox | Answer |
|---|---|---|---|
| `confirm` (default without options) | none | Approve, Reject, Answer later buttons | Approved or Rejected |
| `choose` (default with options) | 1 to 4 | a button per option, and Answer later | the option |
| `choose` | 5 to 25 | a dropdown | the option |
| `text` | none | an Answer button that opens a form | what you type |
| `poll` (with `--default`, `--expires <hours>`, optional `--multi`) | 2 to 10 | a Discord poll | your vote; when it closes with no vote, the default |

`/orchid answer id:<n> text:...` answers any of them. A single-choice poll is settled by
your vote; a `--multi` one when it closes.

Reactions never answer questions. They are two fixed shortcuts on Orchid's own posts in
#orchestrator, where Orchid adds the emoji for you: ✅ on "waits to be merged" tells the
orchestrator to merge that stream, and 🔁 on "Blocked" or "Paused" puts the task back to
ready. Stream threads in the tasks forum are tagged in progress, needs you, blocked, ready
to merge or done. Each week, with the bug report, Orchid creates a "weekly review" server
event with the week's reports in it.

Agents cannot post to Discord themselves: Orchid refuses commands that call Discord's API
or a webhook, so every message, button and poll comes from Orchid.

When the Claude usage limit is reached, the supervisor pauses and resumes after the reset
by itself (it says when in #alerts); `/orchid resume` tries sooner.

Several projects in one process:

```json
[
  { "name": "app", "root": "~/code/app" },
  { "name": "site", "root": "../site", "supervise": false }
]
```

```sh
orchid supervise --projects projects.json
```

Each project then uses prefixed channels (`#app-inbox`, `app-tasks`, and so on) unless
its entry sets `channels`.

## GitHub as the record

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

## CLI

```sh
orchid status [--all] [--json] [--no-reconcile]
orchid reconcile
orchid agent register --role worker --task T1 --worktree ../wt-a --branch feat/a [--pid N]
orchid agent update <id> --status done --summary "merged"
orchid task add T1 "Build the parser" --ref "Phase 2" [--lane fix] [--severity critical] [--area src/parser]
orchid task promote T1     # owner: inbox -> planned (files a GitHub issue if github is set)
orchid task ready T1       # planned -> ready: checks .orchid/plans/T1.md
orchid task done T1        # verifying -> done: needs a passing orchid run on the head commit
orchid task drop|merge|priority ...
orchid run test --task T1 -- npm test    # through the machine-wide queue, recorded as evidence
orchid run --queue
orchid next                # what to work on: continue a stream, open one, or wait
orchid stream open parser --lane feature --task T1 --owns "src/parser/**" --branch feat/parser --worktree ../wt-parser
orchid stream list|update|note ...
orchid issues sync         # GitHub both ways: issues in, tasks, phases and progress out (also: orchid github sync)
orchid github doctor       # what the gh login may do, and which parts of the sync will run
orchid roadmap render --write   # ROADMAP.md as a view of the milestones and issues
orchid adr add "Use SQLite" --decision "..." --context "..." --task T1
orchid question ask "Merge?" --options yes,no
orchid question answer 1 yes
orchid checkpoint --note "..." --decision "..." --next "..."
orchid prompt          # what a fresh orchestrator would be told
orchid hook <name>     # called by Claude Code, reads the payload on stdin
orchid bug add|list|show|lesson|wontfix|report   # bugs by class, counted on recurrence
orchid catalog [--stream S] [--query words]     # what already exists, before writing your own
orchid reuse justify <file> --checked A,B --reason "..."
orchid check [--task T1] [--base main] [--presets]  # patterns, boundaries, copied code
```

Settings for the scheduling features live in `orchid.config.json`: `enforcement`
(`off`, `warn` or `block`; default `warn`), `maxStreams`, `lanes`, `usage`,
`compactionsAllowed`, `pools`, `jobKinds`, `retryBudget`, `stallMinutes`,
`followUpCap`, `github`, `bugs`, `reuse`, `checks` and `gates` (per-gate modes). See docs/decisions.md for what each does and why.

### Checks for a project like kinetic

Projects that already have their own architecture and lint commands run them as evidence;
Orchid adds the rules that were only written in prose. For example:

<!-- docs-check: ignore-next-block -->
```json
{
  "reuse": { "protected": ["apps/desktop/src/ui/look/", "apps/desktop/src/ui/kit/"] },
  "checks": {
    "patterns": ["raw-colour", "inline-svg"],
    "boundaries": [
      { "id": "kit-only", "from": ["apps/desktop/src/**"], "to": ["apps/desktop/src/ui/kit/*/"],
        "allow": ["apps/desktop/src/ui/kit/index.ts"], "message": "Import the kit from its index." }
    ],
    "requiredKinds": ["check", "arch", "lint"]
  },
  "jobKinds": {
    "arch": { "pool": "test", "patterns": ["npm run arch"], "maxWaitMinutes": 20 },
    "lint": { "pool": "test", "patterns": ["npm run lint"], "maxWaitMinutes": 20 }
  },
  "gates": { "reuse": "warn", "patterns": "warn", "duplicates": "warn", "boundaries": "warn" }
}
```

<!-- docs-check: ignore-next-line -->
With that, `orchid task done` needs a passing `orchid check`, `orchid run arch -- npm run arch` and `orchid run lint -- npm run lint` on the head commit, besides the tests. Move a gate to
`block` once `orchid gates report` shows it has stopped firing.

The ledger is `.orchid/orchid.db` under the main worktree, shared by every worktree, and
`.orchid/STATE.md` is regenerated on every write.
