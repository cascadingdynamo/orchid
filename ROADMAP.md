# Orchid roadmap

Each phase is useful without the next. A phase is done when its done criterion is met and
covered by tests (or, where it needs real Discord or a real Claude session, listed under
"Test locally").

| # | Phase | Status |
|---|-------|--------|
| 1 | Hello from Discord | Built against a fake. Needs a local test with a real bot. |
| 2 | Ledger and CLI | Done, tested offline against real temporary git repos. |
| 3 | Hooks and `orchid init` | Built and tested with recorded payloads. Needs a local `/clear` test in real Claude Code. |
| 4 | Supervisor | Built and tested with a scripted fake session. Needs a real multi-hour run. |
| 5 | Discord control | Built and tested with a fake Discord client. Needs a real server. |
| 6 | Polish | Templates, multi-project, crash recovery and a read-only dashboard built and tested. |
| 7 | Scheduling design | Built and tested offline (PR 2): usage-limit pause, `orchid run`, task gates (warn mode), streams with self-healing, intake and GitHub issues, stream feed and board. Needs a local test. |
| 8 | GitHub as the record | Built and tested with fakes (PR 4): tasks and inbox filed as issues, phases as milestones with epic issues, optional Projects board, ADR issues, PR links gate, generated ROADMAP.md. Needs a run against a real repository with `orchid github doctor`. |
| 9 | Live updates, plugin, maintenance | Built and tested offline (PR 6): `orchid update` with a keeper and rollback, Orchid as a Claude Code plugin, skills in sessions, gate modes per stream and task, budgets and ratchets, the weekly sweep and poll, doc staleness and size checks, `orchid setup` and `orchid doctor`. Needs a local test. |
| 10 | Releases, projects, identity, other hosts | Built and tested offline (PR 8): versions from commits with presets and `orchid release`, Discord channels by id in a category, one account across projects, the visual identity gate, `git init` in setup, release-tag updates offered on Discord, `orchid adopt`, and GitLab (glab) and Gitea/Forgejo (tea) beside GitHub. Needs a run against a real GitLab and Codeberg repository. |
| 11 | Building well and running day to day | Built and tested offline (PR 8): specs and acceptance gates, the warn-mode standard, modularity and comment checks, lean docs, adopt foundations; scheduled jobs with a usage forecast, sandboxed streams, skill management, archive-not-delete, `orchid recall`, decisions as data. Needs a local test (below). |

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

## 7. Scheduling design

From the design doc "Orchid: work and test scheduling design". Done when the orchestrator
works through a roadmap in streams via `orchid next`, every task reaches done only with a
passing `orchid run`, a usage limit pauses and resumes it, and a stalled worker is replaced
without help. Milestones and epics came later, through GitHub (phase 8). Not built yet: aging,
7-day pacing, git pre-commit and pre-push hooks.

## Later versions

- **More forges.** Bitbucket (no official CLI with an API passthrough; it would need its own
  login handling), Azure DevOps (`az repos`, `az boards`), SourceHut, and Gerrit-style review
  hosts. Each would be another adapter behind the forge interface.
- **ChatGPT and Codex as a backend.** Deprioritized; the session runner interface stays clean
  for it.
- **Telegram and other chat apps.** An alternative to Discord for some owners, in the same
  bucket as ChatGPT for now; the chat interface (`ChatClient`) stays clean for it.

## Test locally

Everything runs offline against fakes. What needs the real thing, per phase, and the known
gaps: [docs/guide/test-locally.md](docs/guide/test-locally.md).
