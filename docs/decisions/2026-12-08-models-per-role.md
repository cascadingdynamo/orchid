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

Decisions:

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
  this is a merge gate.
- **The top tier is opt-in and falls back in place.** `models.allowTop` is off by default; off, a
  role set to `top` runs on `strong`. On, only roles the owner sets to `top` use it, so plain
  strong work does not move up. The session gets `fallbackModel` set to the `strong` model, and
  Claude Code's own refusal fallback goes on with another model in the same session, so the
  conversation, worktree and task are kept, with no retry spent and no question asked. Orchid
  records the decline, and the task's later sessions start on `strong`; a decline that ended the
  turn is recorded the same way, and that session's end goes through the usual retry path. Recording refusals per
  task kind, and starting security work below the top tier on purpose, is left to stage B.
- **Recorded per session, joined to outcome and spend.** Migration 9 adds `model`,
  `model_reason`, `role`, `agent_id` and `task_id` to `sessions`, and `model` and `model_reason`
  to `tasks`. A session's row starts with the model Orchid asked for, then holds the one Claude
  Code reports (its init message's `model`, and each refusal fallback's). With `cost_usd` (already
  recorded per session) and the task's status, that is the measurement row #107 compares. Events:
  `model.selected` per start, `model.fallback` per decline, `model.changed` per change of a
  stream's model.
- **Shown per stream, as a badge.** A stream's model is its running editor's session's; an editor
  that runs as the orchestrator's subagent (before #106 lands, workers are subagents) shows the
  orchestrator's model, which is what it inherits. The dashboard puts it in a fixed-width cell of
  the stream row, present when empty, so a badge coming or going moves nothing; the reason is the
  tooltip. The Discord board puts the badge after the stream's name. `orchid status` prints one
  line, and `--json` has the reasons. The header says "Fable on" (the top tier's model) only while
  the top tier is on.
- **A change is noted once.** `model.changed` is logged only when the model Claude Code reports for
  a stream differs from the last one, so an alias and the model it stands for are no change, and the
  first model is none. The Discord bot posts each event once in the stream's thread. A decline that
  went on with another model is that change; a decline that ended the turn gets its own line.
- **One call at session start, no routing subsystem.** `sessionModel()` (src/models/session.ts)
  picks, records and returns `model`, `fallbackModel` and an `onModel` callback that the SDK
  adapter calls with what Claude Code reports. The orchestrator's start spreads it in. Worker
  sessions (#106, PR #234) take the same one call in place of `model: config.model`, with their
  worker type and agent; until then workers are subagents and inherit the orchestrator's model.

Checked against the Claude Agent SDK 0.3.336 types (sdk.d.ts) and the current docs on
2026-12-08 (code.claude.com/docs/en/agent-sdk/typescript and /model-config):

- `Options.model` takes an alias or a full model id.
- `Options.fallbackModel` takes a model, or a comma-separated chain, used when the primary model is
  overloaded or unavailable. It applies for one turn, and the next turn tries the primary again.
- The init system message carries `model`.
- A refusal fallback re-runs a flagged request on a fallback model and the session continues there.
  It arrives as a `model_refusal_fallback` system message (`original_model`, `fallback_model`,
  `scope`, `direction`, `api_refusal_category`); `scope: "local"` is a subagent's and leaves the
  session's model alone. With no fallback, it arrives as `model_refusal_no_fallback`.
- `AgentDefinition.model` and the Agent tool's `model` input can set a subagent's model, but the
  tool takes aliases only. Orchid doesn't rewrite subagent spawns: workers move to sessions of
  their own in #106.
