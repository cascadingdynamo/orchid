# Working on Orchid

Orchid is a supervisor for a long-running Claude Code orchestrator. Its design is in
ROADMAP.md, and the reasons behind its choices are in docs/decisions/ (one per file;
`orchid decisions list` lists them). Read the roadmap and the decisions your change touches before you change
behaviour: `orchid docs find <topic>` returns only the matching sections.

## Rules

- Disk is the memory. Every piece of state the orchestrator needs goes in the ledger
  (`.orchid/orchid.db`) and is never held only in a prompt or a process.
- Anything that talks to the outside world sits behind a small interface with a fake:
  Discord (`ChatClient`), Claude sessions (`SessionProbe`, `SessionRunner`),
  git (`WorktreeSource`), push (`PushNotifier`). Tests use the fakes or real temporary git repos. No test may
  need the network, a Discord token, or a Claude login.
- A merged stream's branch is deleted, with its worktree only if that is clean; an unmerged
  branch is never deleted, only archived as `refs/archive/<name>` after it sits idle. Each
  removal is recorded first and can be undone with `orchid branch restore`. Orphan worktrees are
  reported, not removed.
- The Discord bot obeys only `DISCORD_OWNER_ID`. Secrets come from the environment and
  never go in the repo.
- Keep dependencies small. Ask before adding a runtime dependency beyond discord.js, commander, and the
  Claude Agent SDK. SQLite is Node's built-in `node:sqlite`, opened only through
  `src/db/sqlite.ts`; never add a native module (installs must not need a compiler).
- Commits and pull requests carry no Co-Authored-By, generated-by, or other credit lines.

## Workflow

- `npm test` runs the suite (vitest). `npm run typecheck` runs tsc.
- ROADMAP.md is the work list. A task waits only for the work it depends on; independent tasks
  run in parallel. A task is done only when its Done when is met and tested, including its review. Before v1, releases
  follow verified progress on main; v1.0.0 needs the owner's OK.
- Record every design decision or deviation from the plan as its own file in docs/decisions/
  (`orchid adr add`, or by hand with a `description:` line), with the date and the reason.
- README.md and CLAUDE.md are hubs: new detail goes in a `docs/guide/` topic file linked from
  the README and mapped in `docs/doc-map.json`. `orchid docs check` must pass on correctness (a test runs it; its advice never fails);
  `orchid docs gen` refreshes the generated sections.
- Update ROADMAP.md when a phase's status changes. Commit after each working step.
- Claude Code hook names and payloads, and the Agent SDK API, change between releases.
  Check the current docs before relying on them, and note what you checked in
  the decision.

## Testing

- A test of a refusal sits beside a legitimate counterpart, both through every checker; an unjustified refusal is a bug.
- A test ends at what the owner, the agent or the repository sees, and never sets state another part owns.
- Mocks don't show that a real integration works.

## Layout

- `src/discord/` chat interface, discord.js adapter, in-memory fake, hello bot (phase 1),
  control bot (phase 5), ntfy push fallback.
- `src/ledger/` SQLite schema and migrations, ledger operations, reconcile, STATE.md and the
  bounded task view a fresh session gets (docs/guide/context.md).
- `src/git/` worktree listing.
- `src/hooks/` Claude Code hook handlers; `src/init.ts` and `src/templates.ts` for `orchid init`.
- `src/orchestrator/` the fresh-orchestrator prompt.
- `src/supervisor/` session runner interface, Agent SDK adapter, scripted fake, supervisor.
- `src/models/` the model per role: tiers, floors, the record per session (docs/guide/models.md).
- `src/daemon.ts` runs supervisors and bots for one or more projects; `src/dashboard.ts`
  the read-only status page.
- `src/cli/` the `orchid` command.
- `src/update/` live updates and the keeper; `src/plugin/` and `plugin/` Orchid's Claude Code
  plugin; `src/skills/` the skills list.
- `src/maintenance/` code health (budgets, ratchets), the weekly sweep, standard checks;
  `src/docs/` doc staleness and size; `src/setup/` `orchid setup`, `orchid doctor`, the
  secrets file; `src/release/` versions from commits, `orchid release` and milestone releases;
  `src/identity/` the asset catalog and the identity gate (search notes, look tests, screenshots).
- `src/schedule/` scheduled jobs (plain-English times, usage forecast); `src/sandbox/` opt-in
  Docker and SSH hosts for stream commands; `src/archive/` archive-not-delete; `src/recall/`
  `orchid recall`; `src/skills/manage.ts` skill proposals, usage and retiring;
  `src/docs/decisions.ts` decisions as data. Orchid never deletes a tracked file of the main
  checkout: it archives, with the owner's approval (docs/guide/operations.md).
- `src/authority/` who may do what, the OS sandbox settings, destructive-command checks and
  undo; `src/backup/` snapshots before agent commands; `src/daemon/` the socket agents act
  through (docs/guide/sandbox.md, docs/guide/authority.md).
- `src/text/` line endings: the one reader and line splitter for project text (CRLF checkouts).
- `src/process/` process lifecycle: the one way a process listens for stop signals.
- `test/` vitest suites, mirroring `src/`.
