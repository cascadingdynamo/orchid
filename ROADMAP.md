# Orchid roadmap

Each phase is useful without the next. A phase is done when its done criterion is met and
covered by tests (or, where it needs real Discord or a real Claude session, listed under
"Test locally").

| # | Phase | Status |
|---|-------|--------|
| 1 | Hello from Discord | Built against a fake. Needs a local test with a real bot. |
| 2 | Ledger and CLI | Done, tested offline against real temporary git repos. |
| 3 | Hooks and `orchid init` | Built and tested with recorded payloads. Needs a local `/clear` test in real Claude Code. |
| 4 | Supervisor | Not started |
| 5 | Discord control | Not started |
| 6 | Polish | Not started |

## 1. Hello from Discord

The bot posts to #inbox and echoes your reply, locked to your user ID.

Done when a phone notification arrives and a reply round-trips.

## 2. Ledger and CLI

Schema, `orchid status`, `orchid agent register` and `orchid agent update`, reconcile
against `git worktree list`, and the `.orchid/STATE.md` snapshot.

Done when you can kill everything, run `orchid status`, and see every agent and worktree
correctly.

## 3. Hooks and `orchid init`

`SessionStart` injection, `PreCompact` checkpoint, `SubagentStop` updates, `PreToolUse`
guards, and `orchid init` to wire them.

Done when a plain `/clear` in Claude Code gives a fresh orchestrator that knows its agents
with no handoff note.

## 4. Supervisor

Launch the orchestrator through the Agent SDK, watch context use, and run checkpoint,
clear, and reload on the clear triggers (task boundary, second compaction coming, context
above a threshold that starts at 60 percent, manual `/clear`).

Done when a multi-hour run clears itself several times with no manual handoff.

## 5. Discord control

Questions with buttons in #inbox, slash commands (`/status /agents /pause /resume /clear
/answer`), the `tasks` forum with running, blocked, done tags, alerts, and an ntfy push
fallback.

Done when you can steer a whole session from your phone.

## 6. Polish

Project templates for `orchid init`, multi-project support, crash recovery, and an
optional dashboard over Tailscale.
