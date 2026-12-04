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
   channel `tasks`, or let `orchid discord setup` create them once the bot is in the server
   (step 4). Mute `#activity` and `tasks`.
3. In the Discord developer portal, create an application and a bot. Turn on the Message
   Content intent (needed to read `#orchestrator`). Invite it with the `bot` and
   `applications.commands` scopes and these permissions: View Channels, Read
   Message History, Manage Channels, Manage Threads, Manage Webhooks, Send Messages,
   Send Messages in Threads, Create Public Threads, Use Slash Commands. Manage Webhooks
   lets it post under each stream's name; without it, stream posts carry the name in bold
   instead. If the bot can't see the server, Orchid prints an invite link with exactly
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
orchid issues sync         # GitHub issues labelled "orchid" -> inbox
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

With that, `orchid task done` needs a passing `orchid check`, `orchid run arch -- npm run arch`
and `orchid run lint -- npm run lint` on the head commit, besides the tests. Move a gate to
`block` once `orchid gates report` shows it has stopped firing.

The ledger is `.orchid/orchid.db` under the main worktree, shared by every worktree, and
`.orchid/STATE.md` is regenerated on every write.
