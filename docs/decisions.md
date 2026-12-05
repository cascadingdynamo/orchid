# Decisions

Newest last. Each entry says what was decided and why.

## 2026-12-04: Stack and test strategy

- TypeScript on Node 20+, ESM. better-sqlite3 for the ledger, discord.js for the bot,
  commander for the CLI, vitest for tests, tsx to run TypeScript directly.
- Every outside dependency sits behind an interface with an in-memory fake, because the
  first build happens in a cloud session that cannot reach Discord or a local Claude
  Code install. Reconcile tests use real temporary git repositories, since git is
  available everywhere and faking its output would hide porcelain parsing bugs.

## 2026-12-04: Phase 1 owner lock

The hello bot drops every message whose author is not `DISCORD_OWNER_ID`, and every
message from a bot, before any other handling. The check lives in the shared bot code,
not in the discord.js adapter, so the fake exercises it too.

## 2026-12-04: Ledger details beyond the plan

- **`stalled` is a real agent status.** The plan lists queued, running, blocked, done,
  failed, abandoned, but reconcile marks dead running agents `stalled`, so the schema
  allows it. Done, failed and abandoned are terminal and reconcile never touches them.
- **`agents.pid` column added.** Reconcile needs some way to tell whether a session is
  live. Until the phase 4 supervisor can say which sessions it launched, an agent may
  record a pid, and `PidSessionProbe` checks it with `kill(pid, 0)`. Running agents
  without a pid are reported as "could not check" and left alone, rather than guessed at.
- **Queued agents are not abandoned for a missing worktree.** The plan requires a ledger
  entry before a worker is spawned, so an agent can legitimately exist before its
  worktree does. Only agents that have started (running, blocked, stalled) are marked
  abandoned when their worktree disappears.
- **A worktree git still lists but whose directory is gone** is shown as MISSING, not as
  an orphan. Orchid never runs `git worktree prune`.
- **One ledger per repository, shared by all worktrees.** The ledger lives under the main
  worktree (found with `git rev-parse --git-common-dir`), so a worker running
  `orchid agent update` from its own worktree writes to the same file. `ORCHID_ROOT`
  overrides this.
- **Event log stays quiet.** `orchid status` reconciles on every run, so reconcile only
  logs an event when it changes something, and logs each orphan once.
- **Tasks and questions got minimal CLI commands** (`task add/update`,
  `question ask/answer`) so STATE.md has something to show and phase 5 has a base.
- **STATE.md is written atomically** (temp file and rename) after every write command.
- `orchid init` (phase 3) must add `.orchid/` to the target repo's `.gitignore`.

## 2026-12-04: Hook and Agent SDK check (for phases 3 and 4)

Checked against code.claude.com/docs/en/hooks and the Agent SDK TypeScript, sessions and
hooks pages on 2026-12-04. Re-check before building phase 3, since these change often.

Where reality matches the plan:

- `SessionStart` has matchers `startup`, `resume`, `clear`, `compact`, `fork`, and can
  inject context through plain stdout or `hookSpecificOutput.additionalContext`.
- `SubagentStop` gets `agent_id`, `agent_type`, `agent_transcript_path` and
  `last_assistant_message`, which is enough to update the ledger entry.
- `PreToolUse` gets `tool_name` and `tool_input` and can deny with exit code 2 or
  `hookSpecificOutput.permissionDecision: "deny"`. Matchers like `Edit|Write` match
  exact tool names.
- Every hook gets `session_id`, `transcript_path` and `cwd`. Inside a subagent it also
  gets `agent_id`, which is how the edit guard can tell the orchestrator from a worker.
- The SDK (`@anthropic-ai/claude-agent-sdk`, `query()`) loads project settings, hooks
  and CLAUDE.md by default, and also accepts hooks as in-process callbacks.

Where reality differs from the plan, or adds to it:

- **PreCompact can block compaction** (exit 2 or `"decision": "block"`). For a proactive
  auto-compaction Claude Code skips it and carries on. But when compaction is a recovery
  from a context-limit error, blocking makes the current request fail. Plan: block only
  while the supervisor is ready to checkpoint and clear right away, and keep the
  threshold trigger (60 percent) well below the auto-compact window so that case is rare.
- **The subagent tool is called `Agent`, not `Task`.** The "require a ledger entry
  before spawning a worker" guard matches `Agent`.
- **`SubagentStart` exists** (it cannot block). It can register or mark running the
  ledger entry automatically, so the orchestrator does less bookkeeping.
- **The SDK reports context use directly.** `Query.getContextUsage()` returns
  `totalTokens`, `maxTokens`, `percentage` and `autoCompactThreshold`, and the stream
  emits a `compact_boundary` system message with `pre_tokens` after a compaction. The
  supervisor can drive the threshold and "second compaction" triggers from these.
- **The SDK has no clear call.** A supervisor "clear" means closing the current
  `query()` and starting a new one without `resume`. The new session's `SessionStart`
  source is then `startup`, not `clear`, so the supervisor should pass the fresh prompt
  itself (system prompt append or first message) and not rely on the hook alone. The
  `SessionStart` hook still covers a human typing `/clear` in a terminal session.
- `PostCompact` and `SessionEnd` also exist and may be useful for the `sessions` table.

Open question 2 in the plan (SDK or `claude -p --resume`) now leans to the SDK, because
`getContextUsage()` and the compaction message give the supervisor what it needs without
parsing transcripts.

## 2026-12-04: Phase 3 hooks

- **One entry point, `orchid hook <name>`,** for session-start, pre-compact,
  post-compact, subagent-start, subagent-stop and pre-tool-use. `orchid init` writes
  them into `.claude/settings.json`, keeps any hooks you already have, and replaces only
  its own entries, so it is safe to re-run. `--command` sets how hooks call Orchid
  (default `orchid`, which needs `npm link` or a global install).
- **Who is the orchestrator.** `ORCHID_ROLE` wins (the supervisor sets it). Otherwise a
  hook inside a subagent (payload has `agent_id`) is a worker, a session whose git
  top-level is the main worktree is the orchestrator, and a session in a linked worktree
  is a worker. Worker sessions get no prompt injection and no edit guard.
- **Linking a spawn to the ledger.** The orchestrator registers a worker, then puts
  `[orchid:<id>]` in the Agent tool's prompt. PreToolUse refuses the spawn unless that
  agent exists and is queued, and logs `agent.spawn_requested`. SubagentStart's payload
  has no prompt, so it claims the oldest requested spawn without a session and stores
  the subagent's `agent_id` as the agent's `session_id`. Two spawns in the same instant
  could be paired the wrong way round; the cost is two swapped summaries, which is
  acceptable for now. SubagentStop marks it done with its last message as the summary.
- **The edit guard covers Edit, Write, MultiEdit and NotebookEdit,** not Bash. A shell
  command can still write files; blocking that reliably would need parsing commands.
  The allowed paths come from `orchestratorEditable` in `orchid.config.json`.
- **PreCompact always saves an automatic checkpoint** (source `auto`, with the
  orchestrator's last message from the transcript). Under the supervisor
  (`ORCHID_SUPERVISED=1`) it blocks auto compaction with exit 2 and logs
  `clear.requested`; manual `/compact` is never blocked. Unsupervised, it lets
  compaction run and tells the summary to stay short because the ledger holds the state.
- **Checkpoints get their own table** (migration 2), plus a `kv` table for supervisor
  settings and `compactions`/`source` columns on `sessions`.
- **No SessionEnd hook.** `sessions.end_reason` only allows clear, compact and crash,
  and a normal exit is none of those. Sessions left open are closed as `crash` by the
  supervisor's crash recovery.

## 2026-12-04: Phase 4 supervisor

- **A session runner interface** (`SessionRunner`/`OrchestratorSession`) with two
  implementations: the Agent SDK adapter and a scripted fake. The supervisor is tested
  entirely against the fake, including a simulated long run with many clears.
- **The fresh prompt goes in as a system prompt append** on Claude Code's own preset,
  plus a short first user message. Under the supervisor (`ORCHID_SUPERVISED=1`) the
  SessionStart hook records the session but does not inject the prompt a second time.
- **The supervisor picks the session id** (`sessionId` option) and passes it as
  `ORCHID_SESSION_ID`, so hooks, checkpoints and the `sessions` table agree.
- **Trigger order** follows the plan: task boundary, then compaction, then the context
  threshold, with manual `/clear` first because you asked for it. Details:
  - Task boundary = some agent reached done, failed or abandoned during this session and
    nothing is queued, running or blocked. It is skipped while context use is under
    `boundaryMinFraction` (default 15 percent) so tiny rounds do not throw away a nearly
    empty session.
  - "Second compaction about to happen" is implemented as "a compaction has happened in
    this session, so clear at the next turn boundary". The supervisor also blocks auto
    compaction through the PreCompact hook and clears instead.
  - A fresh session already above the threshold would be cleared forever. The supervisor
    alerts once and does not clear on context for that session.
- **Checkpoint verification.** The supervisor asks for `orchid checkpoint`, waits for the
  turn (10 minutes by default), and checks for a new orchestrator-written checkpoint row.
  It asks twice. If there is still none: for a compaction or manual clear it writes an
  automatic checkpoint (with the last orchestrator message) and clears, with an alert;
  for a boundary or threshold clear it alerts and tries again after the next turn,
  forcing it on the second failure.
- **Human messages** from #orchestrator are queued during a turn and delivered at the
  next turn boundary, including after a clear.
- **Crash recovery.** An unexpected session exit is recorded as `crash`, alerted, and
  restarted with a doubling delay. After 3 crashes in 10 minutes the supervisor halts
  and waits for `/resume`. On start, sessions left open by a dead supervisor are marked
  crashed. `stop` was added to `end_reason` for a clean shutdown (migration 1 was edited
  rather than adding a migration, since no ledger has been created from it yet).
- **Pause persists** in the ledger's `kv` table, so a restarted daemon stays paused.

## 2026-12-04: Phase 5 Discord control

- **The bot mirrors the ledger** by polling its events (every 2 seconds) and remembers
  the last event it handled, so a restart does not repost history. Everything (CLI,
  hooks, buttons) writes to the ledger and the bot reacts, so there is one path.
- **Routing:** routine agent changes and checkpoints to #activity; blocked and stalled
  agents and questions to #inbox; failures, abandoned agents, orphan worktrees and
  context resets to #alerts; orchestrator chat to #orchestrator.
- **Questions** use their own options as buttons (up to 4) plus "Answer later", or
  Approve / Reject / Answer later when they have none. `/answer id text` covers free
  text. An answer from anywhere is passed to the orchestrator as a message.
- **Owner lock** on messages, buttons and commands. Others get a one-line refusal on
  buttons and commands (Discord shows an error otherwise) and nothing else.
- **ntfy fallback** fires only when a send to #inbox or #alerts fails, and once per
  question.
- **Forum:** one post per task, tags running/blocked/done created if missing, archived
  when done or dropped. Without a forum channel the bot alerts once and carries on.

## 2026-12-04: Phase 6 polish

- **`orchid init --template default|node|python`**; node and python add a worker rules
  file and list it in `rules`.
- **Multi-project:** `orchid supervise --projects projects.json` runs several projects in
  one process on one Discord client. Each project gets its own channels, prefixed with
  its name by default (`#app-inbox`, `app-tasks`), and answers only commands and buttons
  used in its own channels. A `supervise: false` entry (or `--watch-only`) mirrors the
  ledger without running an orchestrator.
- **Dashboard:** `--dashboard <port>` serves a read-only page and `/api/status` on
  127.0.0.1 only. Expose it with `tailscale serve`, never on a public interface; it has
  no login.

## 2026-12-04: Fixes from the first real-machine test

The first local run (report on PR 1) found the supervised orchestrator blocked on every
command, because Claude Code ignores a project's permission rules until the folder has
been trusted interactively, and an SDK session cannot show a prompt.

- **Orchid answers permission requests itself** through the SDK's `canUseTool`
  (`src/supervisor/permissions.ts`). The orchestrator may run Orchid and `git`; workers
  may run the programs in `workerBash` (git, npm, node, pytest and similar); both may
  read and edit (the PreToolUse hook still keeps the orchestrator out of source files);
  only the orchestrator may spawn subagents. A Bash command is allowed only when it is a
  single plain command: pipes, `&&`, `;`, redirects and substitution outside quotes are
  refused, so an allowed program cannot smuggle in another. `orchestratorBash`,
  `workerBash` and `allowedTools` in `orchid.config.json` widen this.
- **Every refusal is logged** (`permission.denied`, `guard.denied` events) and the first
  refusal of each kind per supervisor run is sent to #alerts, so a blocked orchestrator
  is visible instead of silently idle.
- **The configured command is used everywhere.** The prompt, the checkpoint request and
  the hook refusals say `hookCommand`, not a bare `orchid`. Supervised sessions also get
  `.orchid/bin/orchid`, a shim that runs `hookCommand`, at the front of PATH.
- **SessionEnd hook.** An unsupervised session that exits normally is recorded as
  `stop`, and one ended by `/clear` as `clear`, instead of being marked crashed later.
  Under the supervisor the hook does nothing, because the supervisor records its own
  sessions and the two would race.
- **`tokens_at_end` is recorded on stop** as well as on clear.
- **`.npmrc` sets `ignore-scripts=true`.** better-sqlite3 ships prebuilt binaries but npm
  still tried to compile it on a machine without a compiler. No dependency needs an
  install script (esbuild's is optional), and the suite passes with them skipped.
- **The node template creates a `package.json`** with `node --test`, so its worker rule
  "run npm test" works from the start.
- Fixed a race where the supervisor could deliver a message to a session that was stopped
  while it was checking context use.

## 2026-12-04: Runs on the Claude Code subscription, not the API

Marc asked that Orchid be a Claude Code tool on his subscription, not an API application.
Checked code.claude.com (agent-sdk/overview, headless, iam) on 2026-12-04:

- The Agent SDK is Claude Code packaged as a library: it starts the Claude Code CLI as a
  subprocess, and that CLI uses the same credentials as `claude` in a terminal. The
  documented order is: an `ANTHROPIC_API_KEY` in the environment wins in non-interactive
  use; otherwise the subscription login from `/login` is used, which is the default for
  Pro and Max users. `--bare` mode never uses the subscription; Orchid does not use it.
- The SDK overview says third-party developers may not offer claude.ai login or rate
  limits in products they make available to others without approval. Orchid is a
  personal tool that runs on your own machine with your own login, which is the same as
  running `claude` yourself; if it were ever shared as a product, that rule would apply.
- **Decision: keep the SDK, but pin it to the subscription.** Rewriting the supervisor to
  drive `claude -p --input-format stream-json` would run the same CLI with the same
  login, while losing `getContextUsage()` and the in-process permission callback. So:
  - The orchestrator's environment has `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`
    removed (the SDK's `env` replaces the subprocess environment, so they are really
    gone). `"allowApiBilling": true` in orchid.config.json turns this off.
  - The SDK runs the `claude` on your PATH (`pathToClaudeCodeExecutable`), the same CLI
    you log in with, instead of its bundled copy. `claudePath` in the config overrides it.
  - `orchid supervise` runs `claude auth status` first and refuses to start if Claude
    Code is not logged in, or is logged in with an API key or a cloud provider, unless
    `allowApiBilling` is set. It prints which login it is using.

## 2026-12-04: The supervisor alone labels its sessions

Marc's local re-run showed every supervised session recorded as `startup`, even those
launched after a clear. The supervisor starts each session as a new Claude Code process, so
the SessionStart hook always receives `source: startup` and was overwriting the
supervisor's `clear` or `crash` label. Under `ORCHID_SUPERVISED=1` the SessionStart hook now
leaves the sessions table to the supervisor, as SessionEnd already did. Orchid does start a
fresh process rather than sending `/clear`; that is by design (see "Supervisor triggers").

## 2026-12-04: Scheduling design, part 1: ledger migration 3 and the usage-limit pause

Source: the design doc "Orchid: work and test scheduling design". Built on the stacked branch
`claude/orchid-scheduling`, so PR 1 stays stable for Marc's local re-run.

**Migration 3.** Status checks move out of SQL and into code (`assertOneOf`), so adding a
status no longer needs a table rebuild. Tasks get the design's stages
(`inbox → planned → ready → running → verifying → done`, plus `blocked`, `paused`,
`dropped`); an old `todo` becomes `ready`. Tasks gain lane, severity, priority, parent,
plan_path, risk, size, stream_id, issue, milestone and seq (queue order, filled from the old
row order). Agents gain `paused`, stream_id and kind. Sessions gain cost_usd and the end
reason `limit`. New tables: `streams` and `runs`. Migration 1 now spells out the status lists
it was released with, so changing the constants can never change a released migration.
`orchid task add` defaults to `ready` for now; intake into `inbox` comes with part 5.

**Usage-limit pause.** Checked against @anthropic-ai/claude-agent-sdk 0.3.336's types:
`rate_limit_event` carries `rate_limit_info {status: allowed | allowed_warning | rejected,
resetsAt?, rateLimitType?, utilization?}`, and an assistant message can carry
`error: "rate_limit"`. The types do not say what unit `resetsAt` is in; the CLI copies the
API's reset header (seconds), so the adapter treats values under 10^12 as seconds and larger
ones as milliseconds. Utilization above 1 is read as a percentage.

When a turn ends rate-limited (or a `rejected` event arrives between turns, or the process
exits after one), the supervisor:
- marks running tasks and agents `paused`, writes an automatic checkpoint that names them,
  ends the session with reason `limit`, and logs `usage.limited`;
- saves the wait in kv `usage.limit`, so it survives an Orchid restart;
- sends one alert with the resume time as a Discord timestamp (each reader sees their own
  time zone) plus UTC;
- resumes at the reset time plus a 2-minute margin (`limitMarginMs`), or after 15, 30, then
  60 minutes when Claude Code gives no reset time;
- on resume, sets the paused tasks back to `ready`, marks the paused agents `abandoned`
  (their processes ended with the session), and starts a fresh orchestrator whose first
  message lists the interrupted tasks first and warns that their worktrees may hold
  uncommitted work.

`/resume` while waiting tries at once; if the limit still holds, the next turn pauses again.
For a weekly limit (`seven_day*`) Orchid also asks in #inbox: "Wait for the reset" or "Resume
now (uses extra usage if your plan has it)". It never offers switching to an API key: that
would break the subscription-only guarantee. The answer to this supervisor question is not
relayed to the orchestrator. `allowed_warning` gives one alert per window.

Deferred: the design's StopFailure hook for unsupervised sessions. Unsupervised orchestrators
are not the main path, and the hook's payload was not checked yet.

## 2026-12-04: Scheduling design, part 2: `orchid run`

`orchid run <kind> [--task T] -- <command>` waits for a slot, runs the command, and records
the run in the project ledger's `runs` table: task, kind, command, cwd, branch, head commit,
whether the tree was clean (`.orchid/` excluded), exit code, start, end, duration, and a log
under `.orchid/runs/<id>.log`. `Ledger.passingRun(task, commit)` is the evidence the done
gate will look for: exit 0, clean tree, exactly that commit.

- **Machine-wide queue.** The doc's recommended default. The queue is one SQLite file per
  machine (`ORCHID_JOBS_DB`, else `$XDG_STATE_HOME/orchid/jobs.db`, else
  `~/.local/state/orchid/jobs.db`; `%LOCALAPPDATA%\orchid\jobs.db` on Windows). A slot is
  taken in a `BEGIN IMMEDIATE` transaction, so two processes never share one. Each project
  ledger keeps its own results.
- **Pools and kinds** come from `orchid.config.json` and merge over the defaults:
  pools `{test: 2, heavy: 1}`; kinds `commit` and `test` (pool test) and `build` (pool heavy,
  2400 MB free-memory floor, as kinetic's lock had). When projects disagree on a pool's
  size, the largest count among the queued jobs wins.
- **Order:** critical tasks, then tasks in `verifying`, then higher priority, then the kind
  whose median of its last 20 runs is shorter, then arrival.
- **Waiting:** gives up after `maxWaitMinutes` (default 20) with exit 75, the same as
  kinetic. Agents are told to start `orchid run` with the Bash tool's background option,
  because a Bash call times out first.
- **Dead holders:** each row records the `orchid run` pid plus its start time (Linux
  `/proc/<pid>/stat`), so a reused pid is not mistaken for the holder. When the holder is gone,
  the command's process group is ended and the slot freed. SIGINT and SIGTERM are passed on to
  the command's process group.
- **Re-entrant:** inside an `orchid run` (`ORCHID_JOB_HELD=1`) or with `CI` set, the queue is
  skipped, but the run is still recorded.
- `orchid run --queue` lists holders and waiters. Refusing unwrapped test commands is part 3,
  with the enforcement modes; `enforcement` (default `warn`) is already in the config.

## 2026-12-04: Compactions are allowed before a clear (orchestrator 1, stream agents 2)

Marc: one or two compactions are usually fine, and one context window is not enough for real
progress. Until now the supervisor cleared after the first compaction and at 60 percent context.

- New setting `compactionsAllowed`, per role: `{ "orchestrator": 1, "stream": 2 }` by
  default; a single number sets both. The name matches the design doc. The orchestrator value
  applies now; the stream value applies when streams land (there, "clear" means hand the task
  to a fresh agent). The orchestrator gets 1 because research suggests 0 to 1 for a planner
  that must keep its decisions sharp; Marc approved that default the same day.
- While a session has compactions left, Claude Code's own auto compaction handles a full
  context: the supervised PreCompact hook lets it run (still saving an automatic checkpoint
  first), and the `contextThreshold` trigger is ignored.
- Once the session has used the allowance, the supervisor checkpoints and clears at the next
  turn boundary, before another compaction can happen. If one is attempted anyway, the
  PreCompact hook blocks it and asks for a clear, as before.
- The PreCompact recovery caveat (above, "PreCompact can block compaction") still holds:
  blocking a compaction that recovers from a context-limit error fails that request. The
  allowance makes this rarer, because the supervisor clears right after the last allowed
  compaction instead of waiting for the next one.
- Task-boundary clears and manual `/clear` are unchanged.
- `compactionsAllowed.orchestrator: 0` restores the old behaviour: clear after the first compaction and
  at `contextThreshold`.
- Under the supervisor, the PostCompact hook no longer counts compactions. The supervisor
  already counts them from the SDK's `compact_boundary` messages, so each was counted twice.

## 2026-12-04: Scheduling design, part 3: task gates (warn mode first)

- `enforcement` is `off`, `warn` (default) or `block`. Warn lets every move through, prints
  why block mode would refuse it, and logs `gate.would_block`; block refuses and logs
  `gate.blocked`. The owner (no `ORCHID_ROLE`) can pass `--force`, logged as `gate.forced`;
  agents cannot.
- The gates, in `src/ledger/gates.ts`:
  - inbox → planned: only `orchid task promote` (owner only). Tasks an agent adds now start
    in `inbox`; tasks you add start in `ready`. Marc's re-test saw the orchestrator add T7 on
    its own; that would now wait in the inbox.
  - planned → ready: `orchid task ready` parses `.orchid/plans/<id>.md` for Scope, Risk
    (low, medium or high), Test plan and Files, and stores the risk and plan path. Only high
    risk asks for approval (the doc's default): one ledger question with Approve and Reject.
  - ready → running: every `depends_on` task is done. Checked when the orchestrator spawns
    the task's worker (PreToolUse on Agent), which also marks the task running. Stream
    checks come with streams.
  - running → verifying: SubagentStop now moves the task to `verifying`, not `done`.
  - verifying → done: `orchid task done` needs a passing `orchid run` for the task on the
    head commit of the task's worktree (its owner's, else any of its agents', else its
    stream's, else the main one), from a clean tree.
  - Backward moves and blocked, paused, dropped are always allowed.
- **Plans are not committed.** The doc puts plans "in the repo under .orchid/plans/". `.orchid/`
  is gitignored and shared by every worktree (like the ledger), so a plan written by any
  agent is visible to all of them and survives a clear, without a plan commit landing on
  whichever branch wrote it. `orchid init` writes `.orchid/plans/TEMPLATE.md`.
- **Unwrapped test commands.** A Bash command that starts with a job kind's pattern (after
  any `VAR=value` prefixes) and is not `orchid run` is logged in warn mode and refused in
  block mode, with the exact command to use. This runs in the PreToolUse hook for every role,
  and in the supervisor's `canUseTool` in block mode in case the hooks are not installed.
- Deferred: the git pre-commit and pre-push hooks, and the Stop-hook version of the done gate.

## 2026-12-04: Fixes from Marc's second local test (report on PR 1)

- **The window was 400k tokens, not 200k,** so the 25 percent test threshold was never
  reached. New optional `contextThresholdTokens` and `boundaryMinTokens` override the
  fractions with absolute counts. At its first turn the supervisor says once what the
  settings mean for this window ("Context window: 400k tokens. The orchestrator may compact
  1 time(s), then is checkpointed and cleared, and at a task boundary once it uses 60k").
- **Sessions after a clear were labelled `startup`.** Fixed on PR 1: the SessionStart hook
  no longer writes the session row under the supervisor. That also explains the extra
  `session.started` events in the report.
- **The orchestrator could not run `npm test` to check master.** It can now run
  `orchid run test -- npm test`, which its Bash allow list already covers, and the prompt says
  tests go through `orchid run`. Adding `npm` to `orchestratorBash` is not needed.
- **The orchestrator added a task (T7) on its own.** Tasks added by an agent now start in the
  inbox, and only the owner promotes them (part 3).
- **An orchestrator waiting on a question went silently idle.** New
  `questionReminderMinutes` (default 30): once a question has been open that long while the
  orchestrator is idle, the supervisor alerts once for it. This works without Discord too.

## 2026-12-04: Scheduling design, part 4: streams, the cap, lanes and `orchid next`

- **Streams** live in the `streams` table: a short slug name (the doc's default), display
  name, lane, status (`waiting → open → review → merged | dropped`), branch, worktree, owned
  paths, depends_on, milestone. `orchid stream open|update|note|list`. A stream with unmerged
  dependencies opens as `waiting` and becomes `open` when they merge. Marking a stream merged
  queues "Merge main into <s>" as a ready task on every other open stream.
- **Area ownership** (Marc, 2026-12-04): a stream owns an area (`--owns web/**`), not a persona.
  `orchid task add --area <path>` routes a task to the stream that owns that path. Each
  stream has `.orchid/streams/<id>/NOTES.md`; every fresh agent is told to read it first and
  to add what it learns with `orchid stream note`. Owner review of cross-area changes comes
  with the verifying check (part 4b).
- **One editor per stream.** Agents carry `stream_id` (from their task by default) and `kind`
  (`implementer` edits, `reviewer` reads). PreToolUse on Agent refuses a second running
  implementer in a stream, or a spawn into a stream that is not open (warn mode logs it).
- **The cap.** `maxStreams` (default 4) is Marc's number; the usage budget can only lower it.
  Streams in `open` or `review` hold a slot; `waiting` ones do not. Streams waiting on Marc
  or on usage keep their slot (the doc's default).
- **Lanes:** `lanes: {fix: {min: 1}, feature: {min: 2}}` by default. A lane below its
  minimum can always open (under the cap). Otherwise a lane may borrow an idle slot, unless
  that slot is needed for another lane that is below its minimum and has ready work. Lane
  minimums may not add up to more than `maxStreams`.
- **Critical** tasks go to the fix lane and may open a fix stream over the cap when no fix
  stream is open (not while waiting for a usage reset).
- **Usage budget** from the latest rate-limit reading (`usage.last`): at `allowed_warning` or
  `usage.softLimit` (0.75) the cap halves and only the fix lane opens; at `rejected` or
  `usage.hardLimit` (0.9) nothing opens; while waiting for a reset, nothing opens. The SDK
  reports utilization reliably only with warnings, so between warnings the full cap applies.
  Pacing the 7-day window and the experimental usage query are not built yet.
- **`orchid next`** answers in this order: an open stream with no running editor continues
  with its best task (paused first, then critical, then priority with inheritance from the
  tasks that depend on it, then queue order); otherwise open a stream for the best ready
  task whose lane has a slot; otherwise wait, saying why (slots in use, editors at work,
  planned tasks without plans, inbox items for the owner). The orchestrator prompt now
  says to ask `orchid next` and never pick a task itself. Aging is not built (off by default
  in the doc).

## 2026-12-04: Part 4b: stream self-healing (approved by Marc)

A stream's state lives in Orchid (branch, worktree, tasks, notes, handoff, runs), so its
agent is disposable.

- **Heartbeat:** every tool call a subagent makes (PreToolUse with `agent_id`) stamps
  `heartbeat:<agent>` in kv. The supervisor checks every minute; a running worker with no
  tool call for `stallMinutes` (default 20) is marked `stalled`.
- **Respawn:** when a worker stalls or reports `failed`, its task goes to `paused` with no
  owner, which puts it first in `orchid next` for its stream, so a fresh agent picks it up in
  the same worktree. The supervisor tells the orchestrator (interrupting its turn first if the
  stalled worker is holding it), alerts once, and notes it in the stream's NOTES.md.
- **Retry budget:** `retryBudget` (default 2) fresh agents after the first failure. Usage-limit
  stops do not count. After that the task is `blocked` and a question asks "Try again",
  "Drop it" or "I'll look at it".
- **Per-stream checkpoint:** SubagentStop writes `.orchid/streams/<id>/HANDOFF.md` with the
  agent, task, worktree, branch and its last message. Fresh agents are pointed at it.
- **Stream agents' compaction allowance** (`compactionsAllowed.stream`, default 2): PreCompact
  with an `agent_id` is counted per agent. Past the allowance it logs `handoff.requested`
  and the orchestrator is told to start a fresh agent for the stream's next step. The
  compaction itself is not blocked, because blocking a recovery compaction fails the request.
  Not verified: whether Claude Code fires PreCompact inside subagents. If it does not, the
  stall check and the retry budget still apply.
- **Repeated failures:** when a task's last `repeatFailureLimit` (default 3) runs of a kind
  all failed with the same fingerprint (the last 30 log lines with numbers and hex ids
  blanked), `orchid run` blocks the task, asks the owner, and tells the agent to stop. Any
  failed run sends a task in `verifying` back to `running`.

## 2026-12-04: Scheduling design, part 5: intake inbox and GitHub issues

- **Inbox.** Agent-filed tasks land in `inbox` (part 3). New here: a likely duplicate (word
  overlap with an open task's title) is flagged on the command line and as an
  `inbox.duplicate` event, for the Discord card; `orchid task merge <id> --into <other>` and
  `orchid task drop <id>` for the owner.
- **Follow-up cap** (`followUpCap`, default 3, the doc's default). A task an agent files while
  working on task F (`ORCHID_TASK_ID`) records `parent = F`. When F has that many open
  children, F is blocked and a question asks the owner to review. The children still land in
  the inbox. Promotion rules (auto-promote, for example critical from CI) are not built; only
  the owner promotes.
- **GitHub issues** (`github: {repo, label: "orchid", syncMinutes: 5}`), off unless `repo` is
  set. Only issues with the label sync, which was the doc's recommended default. Behind an
  `IssueSource` interface with a `gh api` adapter (uses gh's login, so Orchid stores no
  token) and an in-memory fake.
  - An issue becomes an inbox task `GH-<n>`; labels `lane:*` and `severity:*` set lane and
    severity; the milestone is copied.
  - The `orchid:queued` label (added by you, or by `orchid task promote`) moves it to planned.
  - A closed issue finishes the task (`completed`, for example from a merged PR with
    "Closes #n") or drops it (`not_planned`). This bypasses the done gate, because the owner
    closed the issue.
  - Write-back: an `orchid:running` or `orchid:blocked` label and one comment per status
    change (running, verifying, blocked, done).
  - Promoting an agent-filed item files it as an issue, already labelled queued.
  - `orchid issues sync` runs one pass; the daemon runs one every `syncMinutes`.
- Not built yet: milestones and epics (`orchid plan sync`), lookahead planning streams.

## 2026-12-04: Scheduling design, part 6: stream feed and board

- **Posting as a stream:** `ChatClient.sendAs` posts through one "Orchid" webhook per channel
  with the stream's display name plus the agent's kind ("Parser · implementer") as the
  username. It needs the Manage Webhooks permission; without it, or if it fails, the bot
  posts as itself with the name in bold. Per-stream avatars are not set.
- **Forum:** one thread per stream instead of one post per task. Its tasks, handoffs
  (agent started, finished, stalled), `orchid run` results and status changes are lines in
  that thread, in order; it is archived when the stream merges or is dropped. Tasks outside
  any stream keep a post each, as before.
- **Inbox cards:** each inbox item gets a card in #inbox with Promote, Merge into <duplicate>
  (when one was flagged) and Drop. Only the owner's presses count.
- New slash commands `/next`, `/streams`, `/priority`.
- In warn mode, #activity gets a daily tally of what block mode would have refused.
- **Dashboard:** a board per project with one row per stream (lane, status, current editor)
  and a column per stage (ready, running, verifying, done), the slot count against the cap,
  what waits outside streams, and a panel with the machine's `orchid run` queue.
  `/api/status` includes the board.

## 2026-12-04: Roadmap tasks an agent adds start planned

- A task an agent (`ORCHID_ROLE` set) adds with `--ref "<roadmap section>"` starts as
  planned, because the roadmap is already approved by the owner. Anything else an agent adds
  still lands in the inbox and waits for the owner. Without this, every roadmap task the
  orchestrator copied into the ledger would have waited in the inbox and the run would stall.
## 2026-12-04: A clear message when the bot is not in the server

- Marc's step 5 hit `Unknown Guild` (10004) and got a raw discord.js stack trace. A guild
  lookup that fails with 10004 or Missing Access (50001) now ends in one line that names
  the server ID and gives an invite link built from the application ID, with exactly the
  permissions the bot needs (`src/discord/invite.ts`). `npm run bot` prints it and exits 1;
  `orchid supervise` prints it through the CLI's usual error line.
- View Channels and Read Message History are now in the listed permissions and the invite.
  A fresh server grants them to @everyone, but a private channel would not.

## 2026-12-04: Two fixes from the PR 2 test round

- **The soft limit is the owner's setting.** `usageBudget` throttled whenever Claude Code
  reported `allowed_warning`, whatever `usage.softLimit` said, so at 85% with a 90% soft
  limit Orchid ran one stream and fixes only. Now, when a reading has a utilization figure,
  only `softLimit` and `hardLimit` decide; `allowed_warning` throttles only when there is no
  figure, and `rejected` still stops new streams. A reading whose window has already reset
  (`resetsAt` in the past) no longer counts.
- **`orchid run` runs where the work is.** It used the folder the process started in, and
  `--stream` only labelled the run. Agents start in the main checkout and the guard refuses
  `cd`, so no stream could produce evidence for its own task. Now `--stream` runs in that
  stream's worktree (an error if the recorded worktree is missing). Without `--stream`, or
  for a stream with no worktree recorded, a run started from the main checkout for a task
  runs in the task's worktree, the same one the done gate checks (owner agent's, any
  agent's, then the stream's). A run started inside another folder stays there. Orchid says
  where it ran when that is not the starting folder. Worker rules now pass `--stream`.

## 2026-12-04: Usage paced against time left, not a fixed line

Marc: "90% with 1 day remaining is different than 80% with 4 days remaining." This
replaces the fixed soft limit in the design doc's usage section (part 4 above).

- **Pace.** For each window Claude Code reports (5-hour and 7-day), Orchid keeps the latest
  reading (`usage.window.<name>` in the ledger) and computes
  `pace = (1 − used) / (share of the window's time left)`. 1 is an even pace: the quota
  left would last exactly until the reset. Below 1 is ahead of pace.
- **Cap.** At pace 1 or more, or below `usage.pace.ignoreBelow` (0.5, per window) used, the full
  `maxStreams`. Ahead of pace, `cap = max(1, floor(maxStreams × pace^curve))` with `curve` 1
  (linear) by default, and below `fixOnlyBelow` (0.5) only the fix lane opens. Examples with
  4 streams: 89% used with 1 day of 7 left is pace 0.77, so 3 streams; 80% with 4 days left
  is pace 0.35, so 1 stream, fixes only; 40% with 3 days left is behind pace, so 4.
- **Use it or lose it.** `usage.pace.boostStreams` (default 0, off) adds streams over
  `maxStreams` within `boostWithinHours` (24) of a 7-day reset when pace is at least
  `boostAt` (1.5), and only if no other window is ahead of pace. Off by default because
  `maxStreams` is the owner's cap; turn it on to spend a light week's leftover quota.
- **Strictest window wins.** The 5-hour window is paced the same way (no boost), and the
  budget is the strictest of the windows.
- **Kept.** `usage.hardLimit` (0.9) still stops new streams in any window, and `rejected`
  or a usage-limit pause still opens nothing. `usage.softLimit` is now optional: in pace
  mode it is a floor that always throttles at or past it (half the cap, fix lane only);
  `usage.mode: "fixed"` restores the old behaviour, with softLimit defaulting to 0.75.
  Readings without a reset time or a known window length fall back to those lines, and a
  bare `allowed_warning` with no figure still halves the cap.
- `stream list`, `/streams` and the dashboard show the reason, such as "89% used with 1.0
  days left of the seven-day window, ahead of an even pace (77% of it): 3 streams".

## 2026-12-04: More fixes from the PR 2 test report

- **Answers reach the orchestrator without Discord.** Only the Discord bot relayed
  `question.answered`, so an answer given with `orchid question answer` (or with Discord
  off) never reached an idle orchestrator. The supervisor now relays answers itself from
  its event poll, whatever answered them; the bot no longer does, so nothing is sent twice.
  The poll starts at the newest event when a supervisor first runs on a ledger, so old
  answers and stalls are not replayed.
- **No "turn failed" alert for Orchid's own interrupts.** Interrupting a turn to deliver a
  stall message (or to pause or clear) ends it with `error_during_execution`; that is now
  expected and not alerted.
- **The usage notice follows the budget.** "Usage is close to the … limit" now appears only
  when the pace budget actually slows Orchid, and says why.
- **Plain times in the terminal.** With Discord off, `<t:…>` timestamps print as UTC times.
- **The plan template the gate names exists.** A refusal for a missing plan re-creates
  `.orchid/plans/TEMPLATE.md` if it was deleted.
- Tests that run commands keep `PATH`, so they pass where node lives under nvm.

- 2026-12-04, Marc: "Pace shouldn't matter sub a certain percent usage." `usage.pace.ignoreBelow`
  now defaults to 0.5: below half of a window used, every stream runs whatever the pace.
  It applies to each window on its own. The boost stays off (no answer yet).

## 2026-12-04: `orchid discord setup`

- Marc's step 5 stopped on a server with no `#inbox`. `orchid discord setup` now creates
  whichever of `#inbox`, `#orchestrator`, `#alerts`, `#activity` and the `tasks` forum are
  missing, using the bot's Manage Channels permission, and says which it could not create
  (a forum needs Community mode). It never renames or deletes a channel.
  `ChatClient.createChannel` is optional, with a fake.

## 2026-12-04: Bugs by class (PR 3, part 1)

Marc: "same issue coming up multiple times". Built on a new branch, `claude/orchid-quality`
(PR 3, stacked on PR 2), so PR 2 stays stable for his round 3 test.

- **Fingerprint.** `bugFingerprint` keeps the lines that say what went wrong (error,
  assertion, FAIL, ✗ and so on) and the top three stack frames, with paths reduced to file
  names, line and column numbers, hex ids and numbers blanked, and run summaries (Tests,
  Duration) dropped. So the same failure on another machine, path or line is one bug.
- **Storage.** Migration 4 adds `bugs` (one row per fingerprint) and `bug_hits` (one per
  sighting, with task, stream, run, commit, and whether it was flaky).
- **Sources.** Every failed `orchid run` is recorded. Agents report errors and stack
  traces with `orchid bug add` (text, `--file` or stdin); worker rules say so.
- **Recurrence and root cause.** Repeats inside one task are one case (that is normal work
  in progress). When a bug shows up in `bugs.rootCauseAt` (2) distinct tasks or streams,
  Orchid files one inbox item, `BUG-<n>`, lane fix, listing every case: the cross-stream
  merge from research round 2. Later sightings update its list. The owner promotes it, as
  with every agent-found item.
- **Regression test required.** The done gate for a `BUG-<n>` task also needs a test file
  (`bugs.testPattern`) changed on its branch since it left main. Gate name `regression`.
- **Fixed, then reopened.** Done marks the bug fixed at the task's commit. If the same
  fingerprint shows up again, the bug reopens, its task goes back to the inbox, and the
  message names the commit whose fix did not hold.
- **Lessons.** `orchid bug lesson <id> "<line>"` stores the lesson and appends it to the
  owning stream's NOTES.md, which every fresh agent there reads. Done on a bug task asks
  for one. A later sighting of a bug with a lesson prints it.
- **Report.** `orchid bug report` (and #activity every `bugs.reportDays`, 7): recurring
  classes, hits by stream, fixes that did not hold, flaky tests.
- **Flaky tests.** A run is flaky when the same command on the same commit has both passed
  and failed on a clean tree. Its failures are marked flaky, are not counted as cases,
  do not trigger the repeated-failure escalation, and a worker that failed on one is not
  charged a retry. `orchid run --repeat N` reruns to tell flaky from real.
- Gate refusals now name their gate (promote, plan, approval, order, deps, evidence,
  regression), for per-gate enforcement later in this PR.
## 2026-12-04: PreToolUse runs for every tool

- `orchid init` registered PreToolUse only for edit and spawn tools, so in a real session
  the hook never saw Bash (the `orchid run` rule for unwrapped tests) or Read and Grep (the
  stall heartbeat, which a reading or test-running agent needs most). The matcher is now
  `*`. Each tool call starts one short `orchid hook` process. Run `orchid init` again in an
  existing project to update its settings; Orchid's own hook entries are replaced.

## 2026-12-04: Reuse catalog and search before create (PR 3, part 2)

Marc: AI "tends to make its own solution a lot", such as a new icon or its own styling.

- **Catalog.** `orchid catalog` lists what the code exports under `reuse.catalog` globs
  (default src, lib, app, apps, packages; tests left out): components (PascalCase exports
  in .tsx/.jsx), icons (`*Icon` components, files named icons, and .svg files), design
  tokens (CSS custom properties, with their trailing comment), functions, constants,
  classes and types, each with file, line and the first doc-comment line. `--stream`
  shows the stream's own area first plus the shared tokens, icons and components;
  `--query` ranks by shared name words. It is cached in `.orchid/catalog.json` for an hour.
- **Parser.** The classic TypeScript compiler API is used when the project's own
  `typescript` has it (TypeScript 5 and 6). TypeScript 7, which kinetic and Orchid use, is
  the native compiler and has no stable JavaScript API yet, so with it Orchid scans export
  lines instead. The language server answers "where is X used" once an agent asks; the
  catalog's job is to show that X exists before it writes its own.
- **Language server.** `orchid init` enables `typescript-lsp@claude-plugins-official` in
  the project's `.claude/settings.json` for JavaScript and TypeScript projects (`--no-lsp`
  to skip) and says to install `typescript-language-server`. Checked against
  code.claude.com/docs/en/plugins/code-intelligence on 2026-12-04.
- **Search before create.** A `Write` of a new file under `reuse.protected` (default none;
  for kinetic, `apps/desktop/src/ui/look/` and the kit) is the `reuse` gate. Warn mode lets
  it through and adds the similar catalog entries to the agent's context
  (`additionalContext`, documented for PreToolUse); block mode refuses until
  `orchid reuse justify <file> --checked <names> --reason <why>` records what was checked.
  At least one checked name must be a catalog entry or a file, so the note reflects a real
  look.
- **Per-gate modes.** `gates: { "<gate>": "off" | "warn" | "block" }` overrides
  `enforcement` for one gate.
- Worker rules tell agents to check the catalog before writing a component, icon, style,
  token or helper.

## 2026-12-04: Checks on what a branch adds (PR 3, part 3)

Kinetic already enforces much of its look and module rules with code: dependency-cruiser
(`npm run arch`: no deep imports, extensions only through the public API), Biome, and its
look-guard tests (tokens only, SVG only in icons.tsx, no raw controls outside the kit,
opt-outs with reasons that only shrink). Orchid does not repeat those. It runs them as
evidence (`checks.requiredKinds`) and adds what is still prose or needs the ledger.

- **`orchid check`** looks only at lines the branch adds since its merge base with main
  (or `--base`), so old code doesn't drown new findings. Three gates, each with its own
  mode under `gates`, so each can go from warn to block on its own:
  - `patterns`: regular expressions on added lines, with `paths`, `exclude` and opt-outs.
    `checks.patterns` takes a preset name (`raw-colour`, `inline-svg`, `inline-style`,
    modelled on kinetic's look guards) or a full rule. Opt-outs are keyed by
    `"<file>: <trimmed line>"` with a reason; one whose line is gone from a touched file is
    reported, so the list only shrinks (kinetic's rule).
  - `boundaries`: config rules (`from` globs, `to` globs or package names, `allow` for a
    public entry) plus, when `streamBoundaries` is on, a relative import from one open
    stream's area into another's. That ties module boundaries to stream areas without a
    separate declaration.
  - `duplicates`: windows of `duplicateMinLines` (default 8) normalised lines (indentation,
    comments, brace-only and import lines dropped) that already exist elsewhere in the
    catalog's files. Hashing windows is cheap and needs no dependency; it catches copy and
    paste, not rewrites, which is the case that matters most for "the agent wrote its own".
- Each run is recorded as a `check` run on the commit (exit 1 when a block-mode gate has
  findings), and every finding is logged as `gate.would_block` or `gate.blocked`, which
  the gates report (part 4) counts.
- **Done gate.** `checks.requiredKinds` lists run kinds the done move needs on the head
  commit besides the usual passing run, such as `["check", "arch", "lint"]`. A `check` run
  never counts as the test evidence by itself, since it doesn't run the code.
- **At edit time.** The PreToolUse hook applies the pattern rules to the text of a Write,
  Edit or MultiEdit: in warn mode the agent sees the finding next to the result
  (`additionalContext`), in block mode the edit is refused with the reason. Catching a raw
  colour as it is written is cheaper than at the end of the task. Boundaries and
  duplicates stay in `orchid check`, since they need the whole diff.
- `checks.ts` imports `gateMode` from config, and config needs the defaults, so the rule
  types and defaults live in `checks/rules.ts` to keep the import graph acyclic.

## 2026-12-04: Round 3 fixes: plans, slots, and a readable #orchestrator

From Marc's round 3 run.

- **Plans are drafted, not left to the model.** Roadmap tasks start planned and need
  `.orchid/plans/<id>.md`, but nothing wrote it, and `orchid next` only offered ready tasks,
  so it said "wait" while nine tasks sat at planned. (Warn mode did not block anything:
  `task ready` was simply never called.) Now `task add` of a planned task and `task
  promote` draft the plan from the task's roadmap section (the heading that contains the
  `--ref` text): the section as Scope, a "medium" risk guess, done-criterion and test lines
  as the Test plan, backticked paths as Files. `orchid next` gains a `plan` action: when no
  stream can continue or open, it names the best planned task whose dependencies are done
  and its plan, drafting it if missing. The draft starts with a `<!-- draft: -->` line; the
  plan gate treats that as unchecked, so block mode wants a human or the orchestrator to
  read it first, while warn mode lets it through and logs `gate.would_block`.
- **Finished streams give their slot back.** An open or in-review stream holds a slot only
  while it has an unfinished task or an editor at work (or no tasks yet). A stream whose
  tasks are all done shows as "done, waiting to merge" and no longer blocks new streams.
  Orchid still does not merge or close branches itself (the no-automatic-deletion rule);
  #orchestrator says when a stream is ready to merge.
- **#orchestrator is written by Orchid, not the model.** The orchestrator's text from every
  step (narration, hashes, plans) no longer goes to Discord; it stays in the session log
  and the terminal. What #orchestrator gets:
  - the orchestrator's answer to a message the owner typed there: only the last text of
    that turn, with a note on the message asking for at most three short sentences that
    name tasks by title;
  - one line per task event, formatted from the ledger: "Started **Add sum.js** (M1) in
    math.", "Done: …", "Blocked: …", "Paused: …", and "Stream X has finished all its tasks
    and waits to be merged";
  - one board message, edited in place on each change and pinned when the bot may (best
    effort: pinning needs the Pin Messages permission): slots in use, each stream with what
    it is doing and how many tasks are done, what is up next by name, and counts of
    planned, inbox and open questions. Questions stay in #inbox with buttons.
  Details (registrations, runs, checkpoints) stay in #activity and the stream threads.

## 2026-12-04: CI evidence and per-gate promotion (PR 3, part 4)

- **Every gate is named, and each has its own mode.** Gate events now carry `gate`, and
  every check reads `gateMode(config, gate)`: task moves (promote, plan, approval, order,
  deps, evidence, regression), `unwrapped_run` (tests outside `orchid run`), `editor` (one
  editing agent per stream), `slots` (the stream cap), and the code gates (reuse, patterns,
  duplicates, boundaries). Older events without the field are mapped by their shape.
- **`orchid gates report [--days 7]`.** Per gate: how often block mode would have refused,
  how often it did and was forced, the most common reasons (task ids and hashes masked, so
  the same reason groups), and advice. A warn-mode gate with nothing in the window is
  "ready for block", with the exact config line; one that still fires says how often.
  Promotion stays a human decision: the report suggests, it never changes the config. The
  daily warn-mode tally in #activity now groups by gate and points at the report.
- **CI as evidence.** `orchid ci sync [--task] [--stream] [--sha]` reads the GitHub check runs
  on the task's head commit (`gh api repos/<repo>/commits/<sha>/check-runs`, behind the
  `CiSource` interface with a fake for tests) and records a `ci` run on that commit: exit
  0 when every check completed as success, neutral or skipped, 1 when any failed. Pending
  or absent checks record nothing. A changed verdict adds a row; the same verdict does not.
  `checks.requiredKinds: ["ci"]` makes the done gate wait for green CI. A ci run also
  counts as the test evidence, since CI runs the tests on that exact commit.
- **Repeated failures across streams** were already merged by part 1: a bug's fingerprint
  is the same whichever stream hits it, so hits from different streams count toward one
  bug, and the root-cause task is one inbox item.

## 2026-12-04: Fixes from the round 3 report

Marc's report (PR 2 comment) was from commit 1b24552, before the plan, slot and feed fixes
above. Its other findings:

- **Roadmap never read.** With only the pre-seeded drill task in the ledger, `next` said
  "Nothing is ready. The roadmap may be done." and the orchestrator believed it. `next` now
  compares ROADMAP.md's leaf sections (headings of level 2 or deeper with no sub-heading)
  with the tasks' `--ref`s. Sections no task refers to, unless marked done (✅, `[x]`,
  `(done)` or a first line "Status: done"), give a `roadmap` action that lists them and says
  how to add them. It comes after continue, open and plan, before "wait". The first-run
  prompt now says to add every roadmap section as a task first, even when the ledger already
  has tasks.
- **Idle stream, waiting tasks in its area.** An open stream with no unfinished task and no
  editor is offered a ready, unstreamed task whose plan's `## Files` names a path the stream
  owns. `orchid next` moves the task into the stream and says so. This comes before opening
  a new stream, so related work stays on one branch.
- **Crash on stop.** `ControlBot.stop()` now sets a stopping flag and waits for a sync that
  is under way, so the daemon closes the ledger only after it. A timer that fires after
  stop does nothing.
- **`/status` clashed with another app's.** Every command is now a subcommand of one
  `/orchid` command (`/orchid status`, `/orchid next` and so on), registered per guild.
  Registering replaces the old bare commands. Messages and the README say `/orchid …`.
- **Duplicate questions.** `orchid question ask` returns the open question from the same
  asker that shares most of its words (Jaccard 0.6 or more), instead of filing another.
- **Stalled agent after its task was done.** When a task moves to done, agents on it still
  marked stalled are set to done ("finished by another agent").

## 2026-12-04: Agents can share pictures in Discord

Marc: "make it possible for an agent to pass a picture to discord". `orchid image <file>
[--caption] [--task] [--stream] [--question]`:

- Only PNG, JPEG, GIF and WebP, checked by the file's first bytes (not only the name, and
  the name must match), up to 8 MB (under Discord's upload limit for bots). Only files inside
  the project root or a known worktree (streams', agents', the task's), after resolving
  symlinks, so an agent cannot post an arbitrary file from the machine.
- The file is copied to `.orchid/images/<n>-<name>` and logged as `image.posted`, so the
  upload survives a removed worktree and a bot that was offline; the bot uploads it on its
  next sync, like every other ledger event.
- Where it goes follows the feed design: with `--question`, #inbox (next to the card);
  otherwise the stream's forum thread (from `--stream` or the task's stream); otherwise
  #orchestrator. Orchid writes the caption: "Picture from <stream> · <agent> on **<task
  title>** (<id>): <the agent's one line>". A failed upload goes to #alerts with the local
  path.
- `ChatClient` gains optional `sendFile` and `postFileInThread`, with the fake recording
  file names. Worker rules and the orchestrator prompt say how and when to use it.

## 2026-12-04: Question types, and one control per type

Marc wanted polls, dropdowns, forms, reaction shortcuts, forum tags and a weekly review
event (not voice notes), "clearly defined so agents aren't using different ways for me to
respond to every question".

- **The asker picks a type, Orchid picks the control.** `orchid question ask --type`
  confirm, choose, text or poll (migration 5 adds `kind`, `default_answer`, `expires_at` and
  `multi`). `src/ledger/questions.ts` holds the only mapping: confirm → Approve/Reject
  buttons; choose with 1 to 4 options → buttons; choose with 5 to 25 → a dropdown; text →
  an Answer button that opens a one-field form; poll (2 to 10 options, a required
  `--default`, `--expires` 1 to 168 hours, optional `--multi`) → a Discord poll. Bad
  combinations are refused at ask time. Without `--type`, questions with options are
  choose and without are confirm, so existing callers keep their buttons. `/orchid answer`
  works for all.
- **Polls.** A single-choice poll is settled by the owner's vote. A multi-choice poll,
  or one nobody votes in, is closed at its deadline on the next sync: the most-voted
  option(s), else the default. `question.poll_closed` records the counts.
- **Reactions are not answers.** They are two fixed shortcuts on Orchid's own
  #orchestrator posts, where the bot adds the emoji: ✅ on "waits to be merged" logs
  `stream.merge_approved`, which the supervisor relays to the orchestrator as "merge it";
  🔁 on "Blocked"/"Paused" puts the task back to ready and tells the orchestrator. Owner
  only, the matching emoji only, one use per post.
- **Forum tags for streams:** in progress, needs you (an open question from one of its
  agents or a plan approval, or a paused task), blocked, ready to merge, done. Recomputed
  on each sync and set only when they change.
- **Weekly review event.** With the weekly bug report, the bot creates an external
  server event an hour later, "Orchid weekly review", whose description holds the bug
  report, the usage line and the gates ready for block.
- **Agents cannot post to Discord themselves.** The PreToolUse hook refuses Bash and
  WebFetch calls that reach Discord's API or webhooks or use the Discord token variables,
  pointing at `question ask` and `orchid image`.
- The invite asks for Add Reactions, Attach Files, Manage Events and Pin Messages too, and
  the client adds the poll and reaction intents (not privileged) with partials for posts
  from before a restart. Each is best effort: without a permission that feature is skipped.
- Checked against the discord.js 14.28 API in node_modules: `poll` in `send`,
  `Poll.end()`, `Events.MessagePollVoteAdd`, `ModalBuilder`, `StringSelectMenuBuilder`,
  `guild.scheduledEvents.create` with an External entity.

## 2026-12-04: GitHub as the record

Marc: "I honestly just want to encourage proper documentation, and to not just rely on md
documents. What about roadmaps?"

- **Two passes, one sync.** The intake from PR 2 (`syncIssues`) stays and runs first; a new
  record pass (`src/github/record.ts`, `syncGitHub`) pushes the ledger out. The daemon and
  `orchid issues sync` both run the pair, so there is still one sync to reason about.
- **Who wins.** GitHub wins on scope and priority: title, milestone and `priority:<n>`
  edits on an issue update the task (`task.edited_on_github`). The ledger wins on status,
  because status needs evidence (passing runs) that GitHub does not have. A close on GitHub
  still finishes or drops the task, except an issue Orchid closed itself
  (kv `github.closed:<task>`), which is reopened if the task comes back instead.
- **Phases are milestones; epics are issues with sub-issues.** A task's phase is the `##`
  heading above its roadmap reference (`roadmapPhase`). Sub-issues use the REST endpoint
  `POST /repos/{o}/{r}/issues/{n}/sub_issues` with the child's numeric `id`, not its number
  (checked against GitHub's REST docs for sub-issues, 2026-12-04).
- **Projects v2 only through GraphQL** (`addProjectV2ItemById`,
  `updateProjectV2ItemFieldValue`), so the board is optional, needs the `project` scope, and
  is matched by field name. It is behind `ProjectBoard` with a fake, like every other
  outside system.
- **Degrade, don't fail.** Access (login, scopes, push permission, issues enabled) is
  checked once a day and kept in kv `github.access`. No write access: intake only. No
  `project` scope: no board. Any one step that throws is skipped and reported; the rest
  runs. The daemon logs a repeated skip once.
- **ROADMAP.md becomes a view.** `orchid roadmap render` writes it from the ledger with
  the generated marker, keeping each section's text so draft plans still find it. It is
  opt-in (`--write`): the hand-written roadmap stays the starting point until the phases
  exist on GitHub. A generated roadmap is not read for gaps, since the issues are the
  source then.
- **Decisions as ADR issues** (`orchid adr add`, label `adr`). This file stays as the log
  for Orchid's own repo; projects get issues they can link from PRs. Without GitHub, an ADR
  falls back to docs/decisions.md.
- **`pr_links` gate.** A stream's PR must link its tasks' issues. Warn by default; block
  holds `stream update --status merged` unless `--force`. The PR template asks for the
  issue, plan and decision.
- The "done" write-back comment moved from the intake to the record pass, so the close
  comment can name the PR.

## 2026-12-04: Fixes from the round 4 report

Round 4 tested 0b894d3, one commit before the round 3 fixes (395f516). So "the roadmap may
be done" (finding 3) and the missing `/orchid` group were already fixed, and are not changed
again here.

- **No sync tasks for finished streams.** Marking a stream merged adds "Merge main into X"
  only for open streams that still have work (`holdsSlot` and not `awaitingMerge`). A
  finished stream gets main when it merges. Round 4 had 12 sync workers for 11 real tasks,
  and the sync tasks gave finished streams their slots back.
- **Streams keep their area without --owns.** `streamArea` is the owned paths, or else the
  folders its tasks' plans named. An idle stream takes a ready task in that area before a new
  one opens. New streams are named from the plan's folder (`src/math/sum.js` gives `math`),
  then the roadmap section, then the title.
- **Bug fingerprints** match `\w*(Error|Exception)` (TypeError, AssertionError and RangeError
  recorded no bug before). The title is the error line itself when there is one, not the
  source excerpt above it.
- **Flaky message** once per command and commit, and never inside `--repeat`, which prints
  its own tally. `bug list` counts flaky hits separately.
- **Task posts in the forum** are archived with a pointer when the task joins a stream, so
  one thread per piece of work stays live.
- **"Discord bot ready as <name>"** is logged at startup.
- **Backticks in double quotes stay refused.** Bash runs them there, so this was not a false
  positive: the agent's note would have run `name(args)`. The denial and the prompt now say
  to use single quotes.
- Small ones: `gates report` masks every task id (BUG-1, QE) and issue number, so alike
  reasons group; inbox to running is refused under `promote`, not `order`; `check --stream`
  records its run against the stream's task at hand; a finished agent's heartbeat key is
  deleted.
- **Roadmap seeding does not wait on the orchestrator.** Every orchestrator prompt now lists
  the roadmap sections with no task, by name, until each has one. `next` already asks for them
  (395f516); this covers the start, before the first `next`.
- **Stream threads post under the stream's name.** The forum post and the lines in it go
  through the forum's "Orchid" webhook with the stream's display name, like #activity. Without
  Manage Webhooks it falls back to the bot (and stops trying until a restart). The opening
  line is plain text, not bold.
- **Fixes stay on PR 3** rather than being rebased into PR 2: the stack merges in order, and
  rewriting shared branches would break Marc's local checkouts.

## 2026-12-04: Fitting a repository that already has issues and plans (kinetic)

Marc asked how to move kinetic onto Orchid. Kinetic's roadmap is a hand-written ROADMAP.md
with its own CI rule, its work lives in plan files (`### Task N: ... (#113)`, with Risk,
Files and stream lines), and its issues are already linked from those plans.

- **`roadmapTasks`** (a regular expression) picks the headings that are units of work, so a
  plan file can be Orchid's roadmap without its prose sections ("How this plan runs") being
  reported as missing tasks.
- **Existing issues are linked, not duplicated.** A task whose roadmap heading or title names
  `(#N)` gets issue N. An issue several tasks share closes with the last of them; the others
  leave a comment.
- **`github.dryRun`** and `issues sync --dry-run` preview every write against a copy of the
  ledger, so the first sync on an existing repository can be read before it touches GitHub.

## 2026-12-04: Fixes from setting up kinetic

- **No "tests passed" without a run.** The sync closed a done task's issue with "its tests
  passed on the final commit", even for tasks imported as done that Orchid never ran (11 in
  kinetic's preview). Now an issue closes only when the task has a passing `orchid run` from a
  clean tree (not a diff check), and the comment names the command, the commit and the run.
  Without one the issue stays open and the sync lists it. Epics follow the same rule.
- **Headings compare as plain text** (`plainHeading`): backticks, emphasis and repeated spaces
  are ignored on both sides, so "Task 9: Kit look page, then `InlineNumber` upgrade" matches
  its reference with or without the backticks.
- **Every part of a compound command is checked** for unwrapped tests: `cd x && npm run
  check:fast`, `a; b`, pipes and subshells. Quoted text is not split. A project whose
  pre-commit hook runs its checks can add `git commit` to a job kind's patterns; `orchid run
  commit -- git commit ...` then records the run against the commit it made.
- **`orchid --version`** prints the package version and, in a git checkout, the commit.
- **Channels are created by `orchid supervise`** at startup, with the environment the owner
  started it with. An agent cannot run `orchid discord setup` because it needs the token, and
  a safety rule rightly stops an agent from sourcing `.env`; the owner no longer has to run it
  either.

## 2026-12-04: Safe live updates

Design doc, "Live updates". Checked against Agent SDK 0.3.336 (`reloadPlugins` with
`refuseIfBusy` and `holdOnCacheImpact`, `settingSources`, `plugins`, the init message's
`claude_code_version`) and the Claude Code docs on plugins and settings (settings and hooks are
reloaded when their files change; plugin changes need `/reload-plugins` or a new session;
`claude --version` prints "2.1.211 (Claude Code)").

The doc left six questions open. The defaults chosen, each configurable:

- **When to restart: at a task boundary**, meaning no orchestrator turn running and no worker
  queued, running or blocked. Workers are subagents of the orchestrator's session, so a
  restart any sooner kills them mid-task. The daemon checks every 30 seconds and says once in
  #alerts what it is waiting for.
- **How it restarts: a keeper.** `orchid supervise` now runs the daemon as a child process.
  When an update is due, the daemon checkpoints the orchestrator (an automatic checkpoint if
  it does not write one), stops, and exits with code 75. The keeper then fast-forwards the
  checkout, runs `npm install` and `npm run build`, smoke tests `orchid --version`, and starts
  the new version. `--no-keeper` runs the old single-process way.
- **Rollback: automatic.** A failed build or smoke test resets the checkout to the old commit
  (`git reset --keep`) and rebuilds. A new version that exits with an error within 2 minutes
  of starting is rolled back in the same way. Ledgers it migrated meanwhile are restored from
  their backups.
- **Schema changes wait for the owner.** An update that touches `src/ledger/schema.ts` needs
  `orchid update --allow-migration`. Every migration of an existing ledger now backs it up
  first to `.orchid/backups/orchid-v<old>-<time>.db`, because a migration cannot be undone in
  place.
- **How Orchid learns of an update: the owner runs `orchid update`.** It fetches, says what
  would change (`--check`), and then applies the update now, or hands it to the running
  supervisor. Nothing polls git on a timer, because an unattended update is not what this is
  for.
- **Plugin updates reload when idle.** An update that changes only `plugin/` or docs needs
  no build and no restart. Each supervised session loads Orchid's plugin from the checkout,
  and the supervisor reloads it once the session is idle (`refuseIfBusy`). A reload that
  would change the tool list, and so cost the prompt cache, is held until the next clear
  (`updates.pluginReload`: `idle`, `idle-force` or `next-session`).
- **Claude Code CLI updates roll forward.** Each session logs the version it runs on, and
  #alerts says when it changes. New sessions use whatever `claude` is installed, and running
  ones keep theirs. `claudeCode.minVersion` or `claudeCode.pinVersion` stops the supervisor
  before it starts a session on another version.

Supervised sessions now pass `settingSources: ["user", "project", "local"]` explicitly. The SDK
loads all three when the option is omitted today, but saying so keeps the user's and the
project's skills, plugins, MCP servers and CLAUDE.md loading if that default changes. The
permission handler allows the Skill tool (and ToolSearch and MCP resource reads). While a
session is using a skill, `skillBash` adds the programs skills commonly run, and a refusal
inside a skill names the skill in #alerts and the ledger.

## 2026-12-04: Orchid as a Claude Code plugin, and skills

Checked against the Claude Code plugin docs (plugins reference, marketplaces, settings) on
2026-12-04: `.claude-plugin/plugin.json` needs only `name`; `hooks/hooks.json`, `skills/<name>/SKILL.md`
and `agents/*.md` sit at the plugin root; `${CLAUDE_PLUGIN_ROOT}` is the plugin's folder; a
marketplace lists plugins with relative sources; a project enables one with
`extraKnownMarketplaces` and `enabledPlugins` ("name@marketplace"), and each person still runs
`claude plugin install` once.

- **The plugin lives in this repository** (`plugin/`), and the repository is its marketplace
  (`.claude-plugin/marketplace.json`). It carries the hooks, five skills (plan, handoff,
  stream notes, bug by class, redo-better candidates) and three role subagents (implementer,
  reviewer with depth by risk, diagnoser).
- **Supervised sessions load it from the Orchid checkout** through the SDK's `plugins` option,
  so they always match the installed Orchid, and a plugin-only update reloads without a
  restart. Plain `claude` sessions get it from the marketplace once installed.
- **Hooks are not run twice.** Each plugin hook passes `--via plugin`, and stands down when the
  project's settings already run the same Orchid hook, or when the supervisor loaded its own
  copy of the plugin and this call comes from another copy. `orchid init` keeps writing hooks
  into settings.json by default, because a hook only in the plugin does nothing until each
  person installs the plugin, and kinetic decided to commit its hooks file. `--hooks plugin`
  moves them into the plugin only.
- **Plugin source.** `orchid init` registers the marketplace from GitHub
  (cascadingdynamo/orchid) in the committed settings. `--plugin-source local` registers this
  checkout instead, in settings.local.json, because an absolute path is one machine's.
- **Required plugins** (`requiredPlugins`, as "name@marketplace") are enabled by init, and
  `orchid skills` flags any that are not installed or not enabled. The TypeScript language
  server stays on for JavaScript and TypeScript projects.
- **Permissions for plugins' commands.** The doc suggested init allow the commands of plugins
  named in the config. Instead, `skillBash` covers what skills run, for every skill, because a
  plugin's commands cannot be read from its manifest.
- **`orchid skills` and `/orchid skills`** list every skill by source (Orchid, project, user,
  enabled plugins) with its description, and the plugins with their state. The list is read
  from disk (SKILL.md frontmatter, `~/.claude/plugins/installed_plugins.json`, the three
  settings files), so it is a close view of what a session loads, not Claude Code's own list.
  On Discord it is a compact embed, one field per source, paged when long.

## 2026-12-04: Gate modes per stream and per task

Marc asked for gate modes per stream, set by the orchestrator, and settled on this shape.

- **Layers.** Project default and per-gate modes, then the stream's, then the task's. Each
  layer can only tighten what is below it, except a stream loosened with the owner's yes.
- **Levels.** The project and its streams are off, warn or block. **Strict** exists only for
  one task. It means block, plus no ratchet exceptions, a clean adversarial review of the
  final commit (`orchid task review <id> --adversarial --verdict clean`), and evidence re-run
  on that commit (which the done gate already demands).
- **Risk tiers tighten.** Low follows the stream, medium is at least block, and high is
  strict. The orchestrator or the owner can also make one task strict
  (`orchid gates set all strict --task <id>`). A task never loosens.
- **Loosening needs the owner.** `orchid gates set <gate|all> <mode> --stream <s>` tightens at
  once. Loosening run by an agent becomes a confirm question, applied when the owner says yes
  and dropped on a no. Run by the owner directly, it applies at once. Every change is a
  `gates.changed` event.
- **Shown where work is watched.** The board (dashboard and `/orchid streams`) shows each
  stream's modes and each open task's effective mode when it is block or strict.
  `orchid gates show` lists them all. `orchid gates report` adds a per-stream section: a
  stream still in warn whose tasks finished with nothing that would have been refused is
  "ready for block".
- **A project's "off" stays off.** A high-risk task does not switch on a gate the project
  disabled.
- Modes are stored in the ledger's settings table (`gates.stream:<id>`, `gates.task:<id>`), so
  this needed no schema change.

## 2026-12-04: Maintenance: budgets plus ratchets, the sweep and the share

From the design doc's "Maintenance" section, with Marc's answers on how ratchets should work
and his list of ways ratchets harm development.

- **Budgets plus ratchets.** A pure ratchet starts at zero on a fresh project, so each metric
  has an absolute budget (`health.metrics.<m>.budget`). New code and new areas are judged
  against the budget. Only where existing code is already outside its budget does a bar hold
  it: it cannot get worse, and each improvement tightens the bar until it reaches the budget,
  when the bar is removed. Kinetic's current numbers become bars for what is over budget.
- **Where bars live.** In a committed `orchid.health.json`, not in the ledger, so a bar
  travels with the branch that changed it and merges with it. The first `orchid health` (or
  `orchid health baseline`) measures the main checkout and writes bars for what is over
  budget, so nothing is flagged retroactively. `--write` tightens improved bars and keeps
  granted exceptions; committing the file is how "the baseline updates when a merged change
  improves a metric".
- **Metrics.** Per file: `fileLines`, `complexity` (from a command's output and a pattern).
  Per area (a stream's owned paths, else the folder): `duplication`, `coverage` (from
  istanbul's json-summary, judged once an area has `minLines`, 200), `lintErrors`,
  `lintWarnings`, `typeErrors`. Each is on or off per project. **All are off by default**,
  because measuring runs project commands; the node and python templates turn on `fileLines`
  with a 400-line budget.
- **Mitigations** (Marc's list):
  1. Judged only at the done gate and the stream merge, never per commit. A **spike** task
     (`orchid task spike <id>`) skips the ratchets, but its stream cannot be marked merged
     until its health check is clean.
  2. **Behavioural** metrics (type and lint errors) can block. **Vanity** metrics (coverage,
     file size, complexity, duplication, lint warnings) warn even in block streams unless the
     project sets `health.blockVanity`. Risk tiers do not tighten them.
  3. A plan can declare **planned regressions** ("## Planned regressions": metric, scope,
     limit, end date, reason). The owner approves them at planning time (a confirm question at
     planned → ready). Once one lands, `--write` sets the bar to the new value. Coverage in an
     area where the change only deleted files is not judged.
  4. Ratchet refusals count toward the task's retry budget (`retryBudget`, 2), then the task
     is blocked and the owner gets a choice (re-plan, exception, spike, drop). The refusal
     says to rethink rather than retry. A missing health check is not a failure.
  5. The reviewer looks for gaming (meaningless assertions, arbitrary file splits, silenced
     rules) and records `--verdict gaming`, which counts as a failure.
  6. Ratchets complement review: risk tiers and review depth are unchanged.
- **Exceptions.** `orchid ratchet allow <metric> <scope> --task <id> --reason ...` from an
  agent becomes a yes/no question for the owner; the owner's own applies at once. Granted
  ones are kept in the baseline with their reason. Strict tasks get none.
- **Redo-better candidates** are a section of every plan (the ready gate's `redo_better`) and
  of every handoff (a `gate.would_block` from the SubagentStop hook). Both warn by default,
  even when the project's enforcement is block (`WARN_BY_DEFAULT`).
- **Scout rule** is a nudge in `orchid health`'s output, never a gate: it is easy to fake.
- **The weekly sweep** (`orchid sweep`, and the daemon every `maintenance.sweepDays`) files
  candidates in the inbox, lane `maintenance`, routed to the owning stream, each with cost and
  benefit: the five largest files over budget, hotspots (changed 5+ times in 90 days and at
  least half the budget long), duplicated code, areas with code and no tests, and bugs seen
  more than `bugs.rootCauseAt` times. It uses built-in measures only and never runs project
  commands. It then posts a poll (at most 10 candidates, 48 hours, default the oldest) and
  promotes the `maintenance.pollWinners` (2) most-voted to planned on the next sweep.
- **The 20% share** (`maintenance.share`) is measured in stream-hours over `windowDays`. While
  the week is below it, `orchid next` opens a ready maintenance task before other lanes'.
  Maintenance may also open in fix-only usage mode. It is a preference, not a reserved slot,
  so it never leaves a slot idle.
- **Standard checks as presets** (`standards`): `conventional-commits` (the branch's
  commits; `orchid standards commit-msg` for a hook), `docs-check` (links in tracked .md files
  resolve, and backticked paths in the rules files and roadmap exist), `contract-kits`
  (`contracts`: every file in a registry has its kit's tests), and `risk-review`, which is
  review depth by risk. `orchid standards` runs them; wrap it to count as evidence.

## 2026-12-04: Docs that stay true, kinetic's way

Marc: kinetic did doc staleness well and kept docs from getting too long, but "length budget
was something that it didn't do plainly". What kinetic does (scripts/docs and its decision
0003, "structure over limits", read on 2026-12-04):

- `docs/doc-map.json` maps code areas to docs; a PR that changes an area's code needs one of
  its docs to change, or a `Docs: unaffected — <reason>` trailer.
- `docs:check` fails on paths, `npm run` scripts, links, anchors and CLI commands that do not
  exist (history folders exempt, `<!-- docs-check: ignore-next-line -->` for examples), on
  orphans (not linked from a hub, or not mapped), on map globs matching nothing, and on
  generated docs that differ from their generators.
- Length has no limit. Hubs (README, CLAUDE.md, docs/README.md) only link out, and growth
  means a new topic file. `docs:size` is posted on every PR and flags the largest doc, docs
  that grew more than 25% against main, and docs with 10+ commits to their code since they
  changed. It never blocks. Shipped plans move to `docs/archive/<version>/`.

Orchid's `orchid docs` carries this over, for any project:

- **Areas** come from `docs.map`, kinetic's `docs/doc-map.json` (read as is), or an
  `<!-- orchid:covers globs -->` line in the doc itself.
- **Staleness** counts commits to the area's code since the doc last changed, or since its
  `<!-- orchid:verified YYYY-MM-DD -->` marker (`orchid docs verify`), which kinetic lacks.
  At `docs.staleAfterCommits` (10, kinetic's number) the doc is stale and becomes a
  maintenance candidate.
- **References** add `orchid` commands, config keys, and `name()` symbols checked against the
  reuse catalog when it was built with the TypeScript parser (the "LSP catalog"). Bare file
  names are not checked, since Orchid's docs name files in the reader's project;
  `docs.external` lists paths that live there (`.orchid/`, `.claude/`).
  `ignore-next-block` skips a fenced example of another project's setup.
- **Generated sections** live inside any doc (`<!-- orchid:generated commands|config|skills -->`)
  rather than in a generated folder, so a guide can hold both prose and the generated list.
- **Size** follows kinetic, not fixed budgets: hubs that grew get "move it to a topic file",
  other docs that grew by more than a quarter (and 20 lines) get "split, summarise into an
  index, or archive", orphans are flagged, and `orchid docs size` is the report. Fixed caps
  are opt-in (`docs.maxLines`). The stream-notes skill's "about 150 lines" stays guidance, not
  a check, for the same reason.
- **Where it applies.** The done gate's `docs` gate warns by default (WARN_BY_DEFAULT) when the
  branch changed covered code without its doc. Workers get one nudge per area before editing
  covered code. `orchid docs check` warns and exits 0 unless `--strict`. The `docs-check`
  standard now runs these reference and orphan checks.
- **Orchid's own docs.** The README is now a hub with a quickstart; the rest moved into
  `docs/guide/` topic files, mapped in `docs/doc-map.json`. A test runs `orchid docs check
  --strict` on this repository. The check found one real stale line on its first run
  (ROADMAP.md named an `orchid plan sync` that was never built).

## 2026-12-04: Quick setup, and ready to go public

Marc may make the repository public to share it with a friend, and wants setup short.

- **Install.** `npm install -g github:cascadingdynamo/orchid`. `prepare` builds it, so
  `.npmrc` no longer sets `ignore-scripts`. That setting was there because npm compiled
  better-sqlite3; version 13 ships prebuilt binaries and declares `"gypfile": false`, and the
  only remaining install script (esbuild's, a dev dependency) is harmless. Checked with
  `npm pack` and a global install of the tarball. A git install could not be tested
  end to end here, because the repository is private.
- **`orchid setup`** runs the doctor's machine checks, stopping on Node, git, Claude Code or a
  non-subscription login. It detects the preset, runs init, installs the plugin with
  `claude plugin marketplace add` and `claude plugin install --scope project`, and optionally
  walks through Discord: application ID, invite link, server and user IDs, then the token
  read without echo. `--yes` takes the defaults (no Discord).
- **Secrets file.** The token goes in `~/.config/orchid/.env` (`ORCHID_ENV_FILE` overrides),
  mode 0600, outside every repository. `orchid supervise`, `orchid discord setup` and
  `orchid doctor` read it for variables the environment lacks. `SECRET_VARS` (the bot token,
  webhook and ntfy URLs) are now removed from every agent session's environment; until now
  a token exported in the supervisor's shell reached the orchestrator.
- **`orchid doctor`** reports Node, git, `orchid` on PATH, Claude Code and its version, the
  login, gh, Discord settings (set or missing, never the values), and for a project the
  config, `.gitignore`, hooks and plugins, each with a fix.
- **Public-release audit** (all branches, 63 commits, PR bodies and comments): no tokens,
  keys, Discord user or server IDs, or personal emails. No history rewrite is needed. The
  plugin's author is now the GitHub account instead of a first name. LICENSE is a
  placeholder until Marc picks one, with `"license": "UNLICENSED"` in package.json.
- **License** (2026-12-05): Marc chose MIT, copyright held by the GitHub account
  (cascadingdynamo). LICENSE and package.json now say MIT.

## 2026-12-05: Versions from commits, configurable per project

Marc approved versioning enforcement and asked that it be customizable ("Versions through
orchid need to be customizable"). It is modelled on kinetic's decision 0002 and its
`test:versioning` check, which uses git-cliff with a pre-1.0 rule. Orchid computes versions in
its own code (src/release/), so it adds no dependency.

- **Schemes are templates.** "semver" is `{major}.{minor}.{patch}`, "calver" is
  `{YYYY}.{0M}.{micro}`, and any template of those tokens works. A template that cannot give two
  releases different versions is refused, for example one with date tokens but no `{micro}`, or
  one that mixes date and semver tokens. A bump to a token the scheme lacks raises the lowest one
  it has.
- **Presets plus overrides**: semver (the default), semver-strict, tags-only (kinetic's rules)
  and calver. The bump per commit type, the breaking bump, the 0.x rule (`zeroMajor`), the tag
  prefix, prerelease suffix and channels, version files, the changelog's file, format, heading
  and sections, the branch, the gates and milestone proposals can all be overridden.
- **Unlike kinetic**, the default keeps package.json in step with the tag, because Orchid's own
  package.json carries its version and `orchid --version` prints it. That takes a release
  commit (`chore(release): vX`, which releases nothing). `tags-only` keeps kinetic's
  no-commit behaviour.
- **The first release** takes the version the files already hold (when it fits and is not
  0.0.0), so Orchid's own first tag would be v0.1.0, matching package.json.
- **Consistency**: the version files must equal the nearest release tag, and the changelog's
  newest entry the latest final release. `orchid release` refuses while they disagree, and
  the `versioning` standard reports it.
- **Gates**: `release.checks` commands and fresh docs (stale, broken references and generated
  sections; size and orphans do not block). Only the owner can cut a release, and agents
  (ORCHID_ROLE set) are refused.
- **Milestones** only ask, with a confirm question. An approved question runs the same release,
  with the same gates, from the daemon's hourly pass. Nothing is released without that approval.
- **Root options are now positional** (`enablePositionalOptions`), so `orchid release --version
  X` reaches the release command instead of printing Orchid's own version.
- GitHub releases go through a `ReleasePublisher` interface (gh REST), with a fake in tests.
  Tests use real temporary repos and a bare remote.

## 2026-12-05: Discord channels by id, in a category

Marc asked whether Orchid uses channel ids and wanted its channels in a category. Until now the
bot looked each channel up by name at every start and kept the ids only in memory, so renaming a
channel broke the next start.

- **Ids are saved** in the ledger (`discord.channels`), one set per project: the category, the
  four text channels and the tasks forum. Names are used only the first time, or by a chat
  client that cannot look ids up. The bot now does the find-or-create itself at start, so the
  daemon no longer calls `setupChannels` separately.
- **A deleted channel** (Discord's Unknown Channel error, 10003) is made again, and `#alerts`
  says so. Any other error is raised, not treated as a deletion, so a network blip never
  duplicates a channel. The board message id is reset, because it lived in the old channel.
- **The category** is `Orchid`, or `Orchid · <project>` when several projects share a
  server (the same rule as the prefixed channel names). A projects-file entry can set
  `category`, including `false`. Channels found by name and new ones go in. A channel the owner
  moves elsewhere stays there, unless `orchid discord setup` runs, which moves everything.
- discord.js calls used: `guild.channels.create({ parent })`, `channels.fetch(id)` and
  `setParent(id, { lockPermissions: false })` (v14). With `lockPermissions` false, a channel's
  own permission settings survive the move.

## 2026-12-05: One account across projects

Marc approved multi-project hardening. Phase 6 already ran several projects in one process, with
one bot and one machine-wide job queue (the heavy-job lock included). What was missing:

- **The usage budget was per project.** Each project paced only by readings from its own
  session, and each could use its full `maxStreams`, so two projects on one login could
  together use twice the cap. Now `orchid supervise` sets `ORCHID_ACCOUNT_DB`
  (`~/.local/state/orchid/account.db`, next to jobs.db), and sessions inherit it. The supervisor
  writes readings and a reached limit there. `usageBudget` takes the newest reading per window
  from any project, and treats the account's limit as its own.
- **Slots across projects.** Each project saves a claim: open streams, waiting work, share,
  priority and maxStreams. The daemon refreshes it every 5 minutes, and a claim older than 15
  minutes is ignored, so a stopped project does not hold slots. `canOpen` asks the account
  after the project's own checks. Free slots are ranked by how far a waiting project is below
  its weighted fair share, then by priority, and a project opens only when fewer projects are
  ahead of it than there are free slots. We considered a strict-priority rule, but it can starve
  a low-priority project; weighted shares guarantee each one a part, and priority settles ties.
  Borrowed slots are never taken back: streams are not preempted.
- **Hermetic tests.** Without `ORCHID_ACCOUNT_DB`, which no test sets except the account tests,
  a project paces alone as before.
- **`/orchid status`** gained a `project` option and a line per project. A command used in a
  channel no project owns is answered once, by the bot that registered the commands.

## 2026-12-05: Visual identity: the project owns it, Orchid keeps it consistent

Marc confirmed the split. Kinetic keeps its image library, design tokens, icons and look-guard
tests, and Orchid provides the mechanism for any project. He asked for icons to be included.

- **Catalog.** `reuse.assets` and `reuse.icons` list image, icon and font files, with sizes
  read from file headers (PNG, GIF, SVG; others show only their type). This needs no image
  library, so no dependency. `orchid catalog --preview` writes a static HTML page, which avoids
  rendering thumbnails.
- **Search before create** now also covers files made outside the editor and new design tokens.
  The editor hook only sees Write and Edit calls, so the check also runs at the done gate on the
  branch's diff against main: added files in protected folders, and `--token:` definitions
  added to protected stylesheets that existed before. One note format, `file` or
  `file#--token`, serves both.
- **Look tests** are an evidence kind (`look`, a default job kind). A project lists its commands
  in `identity.lookTests`, and UI work needs a passing run on its commit. Orchid never ships look
  rules of its own.
- **Screenshots** reuse `orchid image`: captions starting "before" and "after" count.
  They are required on strict UI tasks by default, `always` or `off` by config. Whether a task is
  UI work comes from its diff (`identity.ui`), not a label, so it cannot be skipped by naming.
- The gate is `identity`, which warns by default (WARN_BY_DEFAULT), like docs.

## 2026-12-05: Git required, setup offers git init

Marc: encourage git at a minimum; GitHub optional. Orchid needs git for branches, worktrees
and evidence, so `orchid setup` offers `git init -b main` and a first commit in a folder that
is not a repository (`--yes` accepts). It never writes git identity (that would touch global
git config): without user.name and user.email, it stops after `git init` and prints the
commands. `orchid doctor` links the git installer per platform. Without GitHub, the issue sync
and PR links are off.

## 2026-12-05: Updates follow release tags, offered on Discord

Approved by Marc: a daily check for a new release, a Discord notice with an Update button,
never automatic, and npm installs supported.

- **Tags, not main.** `orchid update` defaults to the newest `v*` tag on the remote
  (`git ls-remote --tags --refs`), falling back to origin/main when there are none. Following
  main would ship unreleased work to every user.
- **Two install kinds.** A git checkout fetches the tag and fast-forwards as before. An npm
  install (no `.git` in Orchid's root) reinstalls with `npm install -g github:…#<tag>`,
  smoke-tests the new version, and reinstalls the previous version on failure.
- **The check** runs hourly but hits the network at most once a day (a cache file next to the
  job queue). It is on only under `orchid supervise` (`checkUpdates`), so no test reaches the
  network. The offer is a confirm question tagged with the tag, so each release is asked once;
  pressing Update writes a requested update that the keeper applies at a task boundary.

## 2026-12-05: `orchid adopt` for projects that already exist

Kinetic needed hand-written conversion prompts. `orchid adopt` reads the project (README,
layout, docs, tests, CI, tags, version files, GitHub milestones) and drafts a config, a roadmap
and a doc map into `.orchid/adopt/` with a PLAN.md explaining each choice. Approved by Marc
as proposed: the owner reviews before anything takes effect.

- **Warn mode, sync on dry run, 2 streams.** A new project should see what the gates would
  say before they refuse anything, and preview issue changes before they are made.
- **Never overwrite.** `--apply` copies a draft only where no file exists and lists what it
  kept. Agents cannot apply.
- **Release preset from tags.** Semver tags map to `semver`, or `tags-only` when no file
  carries the version; calendar tags to `calver`; an unusual prefix is kept. Unrecognized tags
  fall back to semver, with the reason in the plan.
- **Milestones only.** Reading every issue needs a label filter the source doesn't have, so
  open-issue counts are shown only when issues are passed in. gh errors are ignored: the
  layout and README still give a draft.

## 2026-12-05: A forge interface: GitHub, GitLab, Gitea and Forgejo

Marc asked about GitLab and "other git sites", approved a forge interface with GitHub first
and GitLab after adopt, then approved Gitea/Forgejo (Codeberg) as the third. Bitbucket and
other hosts are later-version items in the roadmap.

- **The host's own CLI, never a stored token.** gh, glab and tea each keep their login, as gh
  always did. glab and tea both have an `api` passthrough, so each adapter is a thin mapping
  of REST calls, the same shape as the gh code. Checked on 2026-12-05: `glab api` (docs.gitlab.com/cli/api)
  takes `-X`, `-f`/`-F`, `--hostname`, and sends fields on GET as query parameters. `tea api`
  (tea v0.15.0, cmd/api.go) prefixes /api/v1/, sends `-f`/`-F` as a JSON body for every method
  (so GET parameters go in the endpoint's query string), and picks the login from tea's shared
  `--login` flag, which Orchid passes only when `forge.login` is set.
- **Detection.** `forge.kind` wins; else the origin remote's host (github, gitlab, codeberg,
  gitea, forgejo in the name). A repository with no remote stays on GitHub, as before. An
  unknown host turns the sync off with a message naming the setting, rather than guessing.
- **`github.repo` keeps its name.** Renaming the section would break every config for a
  cosmetic gain; the docs say it names the repository on any host. The regex now allows
  GitLab subgroups.
- **Missing features turn off, they don't fail.** The Projects board is GitHub-only. GitLab
  child items need GraphQL, so epics use related-issue links; Gitea has neither, so the epic
  gets a comment per task. Gitea labels are set by id, so names are looked up and missing
  labels made. GitLab releases have no prerelease flag, so the name carries it. Release notes
  use each host's compare link.
- **Tests** drive each adapter through a fake CLI runner and check the exact arguments, so no
  test needs glab, tea or the network.

## 2026-12-05: Versioning starts off for adopted projects

Marc: "Versioning from adopting probably should be off. New projects are fine for on by
default." An existing project already has its own way of releasing, and Orchid cutting tags
and changelog entries beside it would clash. `release.enabled` (default true) turns versioning
off: `orchid release` refuses, milestones don't propose releases, and the versioning standard
is skipped. `release next` and `release check` still answer, so the owner can preview before
switching it on. `orchid adopt` drafts `enabled: false` with the preset it would have picked,
and leaves `versioning` out of the standards.
