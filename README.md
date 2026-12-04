# orchid

Orchid supervises a long-running Claude Code orchestrator so it can be cleared and
reloaded at any time. The project state lives on disk in a SQLite ledger, a supervisor
owns the orchestrator's lifecycle, and you steer it from Discord.

See ROADMAP.md for the build phases and docs/decisions.md for the reasoning.

## Setup

```sh
npm install
npm test
```

## Phase 1: hello bot

Copy `.env.example` to `.env` and fill in the values, then run:

```sh
set -a; . ./.env; set +a
npm run bot
```

The bot posts a hello to #inbox and echoes any reply you send there. It ignores everyone
except `DISCORD_OWNER_ID`.

## Phase 2: ledger CLI

```sh
npm run orchid -- status
npm run orchid -- agent register --role worker --task T1 --worktree ../wt-a --branch feat/a
npm run orchid -- agent update <id> --status done --summary "merged"
npm run orchid -- reconcile
```

The ledger is `.orchid/orchid.db` in the repo root, and `.orchid/STATE.md` is regenerated
on every write.
