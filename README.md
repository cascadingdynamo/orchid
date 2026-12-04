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
   channel `tasks`. Mute `#activity` and `tasks`.
3. In the Discord developer portal, create an application and a bot. Turn on the Message
   Content intent (needed to read `#orchestrator`). Invite it with the `bot` and
   `applications.commands` scopes and these permissions: View Channels, Read
   Message History, Manage Channels, Manage Threads, Send Messages, Send Messages in
   Threads, Create Public Threads, Use Slash Commands. If the bot can't see the server,
   Orchid prints an invite link with exactly these permissions.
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
refusal shows up in #alerts. In Discord: `/status`, `/agents`, `/pause`,
`/resume`, `/clear`, `/answer`. Talk to the orchestrator in #orchestrator.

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
orchid task add T1 "Build the parser" --ref "Phase 2"
orchid question ask "Merge?" --options yes,no
orchid question answer 1 yes
orchid checkpoint --note "..." --decision "..." --next "..."
orchid prompt          # what a fresh orchestrator would be told
orchid hook <name>     # called by Claude Code, reads the payload on stdin
```

The ledger is `.orchid/orchid.db` under the main worktree, shared by every worktree, and
`.orchid/STATE.md` is regenerated on every write.
