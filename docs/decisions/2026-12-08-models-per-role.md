---
description: Each session's model comes from its role's tier in config (tiers map to model names in one place), raised to a floor for critical work and never on the optional top tier unless it is on; the choice and a one-line reason are recorded per session and shown per stream; unset keeps the one model of before (#256, stage A of #242).
topic: models model selection tiers roles floor critical fable fallback opus sonnet haiku
status: active
areas: src/models, src/supervisor, src/config.ts, src/dashboard-view.ts, src/dashboard-page.ts, src/discord, src/cli, src/ledger
---
# 2026-12-08: Models per role

Issue #256, stage A of #242. Today one model runs everything: `config.model` or Claude Code's
default, and workers inherit it. The owner approved building stage A and made all of #242 v1.
Stage B (#257: choosing by complexity and risk, escalation, usage routing) is not part of this.

## Decisions

- **Tiers, not model names.** Config names models by capability tier: `small`, `standard`,
  `strong`, and an optional `top`. `models.tiers` maps each tier to a model name, defaulting to
  Claude Code's aliases (haiku, sonnet, opus, fable), which follow each family's newest model. A
  new lineup or changed limits are a config change.
- **A `models` section turns it on; unset is exactly today.** Without `models`, `pickModel` returns
  `config.model` (or nothing, Claude Code's default), reads nothing about the work, and nothing
  else changes. With it, every role starts on the owner's guideline table (#242): orchestrator,
  diagnoser and blind reviewer on `strong`; implementer, reviewer and verifier on `standard`.
  `models.roles` overrides a role. `model` and `models` together are refused, since both would pick
  the orchestrator's model.
- **Floors hold whatever the config says.** Critical work starts no lower than `models.floor`
  (default `strong`): blind reviews, tasks with risk `high` or severity `critical`, and work in the
  doc map's before-merge areas (#110) or in `models.criticalAreas`, judged by the files the plan
  names and the files the stream's branch already changed. The floor can't be `top`, because the
  top tier can decline work and the floor must still hold after a fallback. The branch check reads
  local refs, so it is best effort; the plan and the risk tier are the main signals, and none of
  this is a merge gate. It fails closed: when the stream's branch exists but git can't read its
  base, where it left the base, or the diff, or when the doc map doesn't parse, the work counts as
  critical ("critical areas unknown"); a branch that doesn't exist yet is not critical. Any error
  while judging counts as critical too, so a bad plan or map never stops a session from starting.
  A root git can't read (not a repository) is unknown too, not a branch that doesn't exist yet.
- **A spawn doesn't pick its own model (review).** The Agent tool's `model` input overrides the
  agent file and the default, so an orchestrator could spawn `orchid:blind-reviewer` with
  `model: "haiku"` and run it below the floor. While `models` is set, Orchid refuses any Agent or
  Task call that sets `model`, with "Orchid: the model is picked per role; leave `model` out." One rule
  (`spawnModelRefusal`, src/models/pick.ts) is enforced in both places a spawn is judged: the
  session's permission check (src/supervisor/permissions.ts) and the PreToolUse hook
  (src/hooks/handlers.ts), which also covers a spawn that `allowedTools` lets past the first.
  Without `models` a spawn's `model` passes as before.
- **Every subagent runs on the orchestrator's model (review, round 3).** Refusing `model` wasn't
  enough: an agent definition's `model:` comes next, and definitions that pin a lower model are
  reachable without editing a file (built-in `claude-code-guide` pins haiku, `statusline-setup`
  sonnet, an enabled plugin's `feature-dev:code-reviewer` sonnet, or a worker-added
  `.claude/agents/x.md`). While `models` is set, the orchestrator's session starts with
  `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` and `CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP=1`, and with
  `CLAUDE_CODE_SUBAGENT_MODEL` and `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL` cleared
  (`subagentModelEnv`, src/models/subagent.ts). Claude Code then drops both the call's model and
  the definition's, and the subagent inherits the parent's. A settings file's `env` is applied over
  that environment, so the same two checks refuse every spawn while one sets those variables the
  other way, naming the file; the hook also reads the environment Claude Code gives it, which
  covers a value a session already took from a file that was edited since. The force was preferred
  to refusing spawns by their definition's model, which would need Orchid to resolve built-in,
  plugin and project definitions the way Claude Code does, release by release. The `model`
  refusal stays, for its clear message.
- **The orchestrator is always at the floor or above (review).** `roles.orchestrator: "small"` is
  valid config, but orchestration counts as critical work: the orchestrator hosts blind reviews and
  merges, and its subagents inherit its model. Raising it, and recording why, keeps the config
  valid and the reason visible, where refusing the config would only move the question. The plugin's
  agent files (plugin/agents/*.md) set no `model:`, and stay that way: a pinned alias there would
  bypass `models.tiers` and change unset projects, which today run every subagent on one model. With
  the orchestrator at the floor and its subagents held to its model, a blind reviewer that runs as its
  subagent is at the floor too; in sessions of its own (#106) it gets the floor from its role.
- **Only the owner changes the models config (review).** `model` and `models` are in
  OWNER_CONFIG_KEYS: an agent lowering the floor, remapping a tier or turning on `allowTop`, in a
  worktree edit or on a stream branch, is refused or held for the owner like the spending keys.
- **The top tier is opt-in and falls back in place.** `models.allowTop` is off by default; off, a
  role set to `top` runs on `strong`. On, only roles the owner sets to `top` use it, so plain
  strong work does not move up. The session gets `fallbackModel` set to the `strong` model, and
  Claude Code's own refusal fallback goes on with another model in the same session, so the
  conversation, worktree and task are kept, with no retry spent and no question asked. Orchid
  records the decline, and the task's later sessions start on `strong` for 7 days (about one
  weekly usage window), after which a changed task or a newer top model gets another try with
  nothing for the owner to clear; a decline that ended the turn is recorded the same way, and
  that session's end goes through the usual retry path. Recording refusals per
  task kind, and starting security work below the top tier on purpose, is left to stage B.
- **Recorded per session, joined to outcome and spend.** Migration 9 adds `model`,
  `model_reason`, `role`, `agent_id` and `task_id` to `sessions`, and `model` and `model_reason`
  to `tasks`. A session's row starts with the model Orchid asked for, then holds the one Claude
  Code reports (its init message's `model`, and each refusal fallback's). With `cost_usd` (already
  recorded per session) and the task's status, that is the measurement row #107 compares. Events:
  `model.selected` per start, `model.fallback` per decline, `model.changed` per change of a
  stream's model.
- **Shown per stream, as a badge.** A stream's model is its running editor's session's. An editor
  that runs as the orchestrator's subagent (without the supervisor, workers are subagents) shows no
  badge: it runs on the orchestrator's model, which `orchid status` names once, and repeating it on
  every row would say the same thing in many places. The dashboard puts it in a fixed-width cell of
  the stream row, present when empty, so a badge coming or going moves nothing (in the stacked
  phone layout the cell sits on the name line, in a kept 96px place, so it adds no line). The
  reason's line in an opened row is always there, empty without a reason. Why it runs on that model is said in plain words
  (`model_why`) when the row is opened, not in a hover-only tooltip with the model id and the
  recorded reason, which the owner can't see on a phone. The Discord board puts the badge after the stream's name. `orchid status` prints one
  line, and `--json` has the reasons. The header says "Fable on" (the top tier's model) only while
  the top tier is on.
- **A change is noted once.** `model.changed` is logged only when the model Claude Code reports for
  a stream's editor (its running implementer, whose model the badge shows) differs from the last
  one, so an alias and the model it stands for are no change, the first model is none, and a
  verifier or reviewer on another tier taking turns with it is none either. The Discord bot posts
  each event once in the stream's thread, with display names and a short reason ("Now on Opus 4.8,
  was Fable: Fable declined this work as security-sensitive. T1 runs on Opus for the next 7
  days."; "Now on Opus 5.5, was Sonnet 5: raised for high-risk work."). Claude Code's refusal
  category is an open string: known ones are said plainly, an unknown one is left out, never shown raw. A decline that went on with another model is that change; a decline
  that ended the turn gets its own line. Both say how long a top-tier decline holds the work below.
- **One call at session start, no routing subsystem.** `sessionModel()` (src/models/session.ts)
  picks, records and returns `model`, `fallbackModel` and an `onModel` callback that the SDK
  adapter calls with what Claude Code reports. Every session start passes it to the one
  session builder (`sessionStartOptions`, src/supervisor/session-start.ts), where it is a required
  field: the orchestrator's start with its role, a worker's (`WorkerPool.start`, #106) with its
  worker type and agent. The subagent variables go into the one session environment
  (`sessionEnv`), so they hold in every session.
- **Critical areas are read at the verified base (#294).** The doc map that says which areas are
  before-merge is read at the base Orchid last verified with the forge (`lastVerified`,
  src/authority/real-base.ts), with `mapAt` from the pre-merge hold, and the stream's branch is
  compared with that base, through src/git/gate-read.ts. The main checkout's working tree is not
  read: the orchestrator can edit it, and could drop an area's `"review": "before-merge"` before a
  worker's session starts. Work that names files while no base has been verified, or whose map at
  the base can't be read, counts as critical areas unknown and starts at the floor.

## What was checked

Checked against the Claude Agent SDK 0.3.336 types (sdk.d.ts) and the current docs on
2026-12-08 (code.claude.com/docs/en/agent-sdk/typescript and /model-config):

- `Options.model` takes an alias or a full model id.
- `Options.fallbackModel` takes a model, or a comma-separated chain, used when the primary model is
  overloaded or unavailable. It applies for one turn, and the next turn tries the primary again.
- The init system message carries `model`.
- A refusal fallback re-runs a flagged request once on a model Claude Code picks itself (an Opus
  model, by its own per-category routing), not on `fallbackModel`, and the session continues there.
  It depends on the user setting `switchModelsOnFlag` ("when safeguards flag a message, switch to a
  different model"; off, the session pauses instead), and the environment variable
  `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK` turns it off. So Orchid's `fallbackModel` covers only an
  overloaded or unavailable top model, and Orchid records whatever model Claude Code reports.
- The retry arrives as a `model_refusal_fallback` system message (`original_model`,
  `fallback_model`, `scope`, `direction`, `api_refusal_category`); `scope: "session"`, or absent on
  older CLIs, moves the session's model, and `scope: "local"` is a subagent's and leaves it alone.
  `direction` is `retry`; `revert` and `sticky` are kept in the type but no longer sent (Orchid
  reads `revert` as back on the original). With no retry, it arrives as `model_refusal_no_fallback`,
  which has no `scope` and ends the turn. `modelEventOf` (src/supervisor/sdk.ts) maps these and is
  tested without a login.
- `AgentDefinition.model` and the Agent tool's `model` input can set a subagent's model, but the
  tool takes aliases only (sdk-tools.d.ts: `"sonnet" | "opus" | "haiku" | "fable"`), and the input
  takes precedence over the agent file's `model` and the default subagent model. So while `models`
  is set Orchid refuses a spawn that sets it; Orchid doesn't rewrite the input to a tier, since
  workers move to sessions of their own in #106.
- The order Claude Code picks a subagent's model in, and what the force does, read in the bundled
  CLI of SDK 0.3.336 (`node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude`, CLI 2.1.336;
  the names are minified): `yWt(definitionModel, toolModel)` returns both unchanged without
  `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`, and with it drops both (keeping only a tool model of
  `"inherit"` and the built-in Explore agent's `inheritCap`). The resolver (`eNo`, via `cQl`) then
  falls to `CLAUDE_CODE_SUBAGENT_MODEL` (`Kfe()`; unset or `"inherit"` means the parent's) and, in a
  workflow run, `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL` (`MTt()`). Explore's cap is `"opus"` when the
  parent's family is above it, and `CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP` turns it off. With the
  force on, the Agent tool's schema also leaves out `model`. Settings `env` is assigned over
  `process.env` (`applyConfigEnvironmentVariables`: `Object.assign(process.env, ...)` for user,
  project, local and `~/.claude.json`).
- Run against that CLI on 2026-12-08 with the subscription login (a few cents): a parent on haiku
  spawning an SDK-defined agent pinned to `model: "sonnet"`. Without the force the subagent ran on
  claude-sonnet-5-5; with `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` it ran on claude-haiku-5-5, the
  parent's. With the force in the session env and a project `.claude/settings.json` setting
  `CLAUDE_CODE_SUBAGENT_MODEL=sonnet`, or setting `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=0`, it ran on
  sonnet again: settings `env` wins, which is why Orchid refuses spawns while one does.
