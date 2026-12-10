# Models per role

<!-- orchid:description Which model each session runs on: tiers in config, per-role tiers, floors for critical work, the optional top tier, and where the model is shown. -->

Without a `models` setting, every session runs on `model`, or on Claude Code's default when that
is unset, as before. Add a `models` section to `orchid.config.json` to pick a model per role. This
is stage A of [#242](https://github.com/cascadingdynamo/orchid/issues/242): a fixed tier per role,
with floors. Choosing by how complex or risky a task turns out, and stepping up a model on the way,
is stage B ([#257](https://github.com/cascadingdynamo/orchid/issues/257)). Why it works this way:
[the decision](../decisions/2026-12-08-models-per-role.md).

## Tiers

Models are named by tier, and the tiers map to model names in one place, `models.tiers`. A new
model lineup is a change there, not in Orchid. The defaults are Claude Code's aliases, which follow
each family's newest model:

| Tier | Default |
|---|---|
| `small` | `haiku` |
| `standard` | `sonnet` |
| `strong` | `opus` |
| `top` | `fable`, used only while `models.allowTop` is `true` |

## Roles

Each session runs as a role. With `models` set and no override, a role starts on this tier:

| Role | Tier |
|---|---|
| `orchestrator` | `strong` |
| `implementer` | `standard` |
| `reviewer` | `standard` |
| `verifier` | `standard` |
| `diagnoser` | `strong` |
| `blind-reviewer` | `strong` |

`models.roles` overrides a role's tier: `{"roles": {"verifier": "small"}}`. Under the supervisor,
workers run in sessions of their own ([#106](https://github.com/cascadingdynamo/orchid/issues/106))
and get their role from their worker type (`orchid:implementer`, `orchid:verifier` and so on), or
`blind-reviewer` when registered as one. A worker that runs as the orchestrator's subagent (without
the supervisor) runs on the orchestrator's model; its stream shows no badge of its own.

While `models` is set, every subagent runs on its session's model. Orchid starts every session, the
orchestrator's and each worker's, with `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` and
`CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP` on, and `CLAUDE_CODE_SUBAGENT_MODEL` and
`CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL` cleared. So a model pinned by an agent definition is dropped:
a built-in agent's (`claude-code-guide` pins haiku), a plugin's (`feature-dev:code-reviewer` pins
sonnet), or one in `.claude/agents/`. Orchid also refuses:

- an Agent call that names its own `model` ("Orchid: the model is picked per role; leave `model` out.");
- any Agent call while the `env` of a Claude Code settings file sets one of those variables the
  other way (`~/.claude/settings.json`, `~/.claude.json`, the project's `.claude/settings.json` or
  `.claude/settings.local.json`, or managed settings). Claude Code applies that `env` over the
  environment Orchid gives the session, so the refusal names the file and the variable. Remove it
  there; a session that already started with it picks up the change when Orchid starts the next one.

`model` and `models` are yours: an agent can't change them, in a worktree or on a stream branch.

`model` and `models` can't both be set: both would pick the orchestrator's model.

## Floors for critical work

Critical work never starts below `models.floor` (default `strong`), whatever its role's tier says.
Work is critical when it is:

- a blind review;
- the orchestrator's: it hosts reviews and merges, and its subagents run on its model;
- a task with risk `high` or severity `critical`;
- in a critical area: an area of `docs/doc-map.json` with `"review": "before-merge"`, or one named
  in `models.criticalAreas`, judged by the files the task's plan names and the files its stream's
  branch has changed. The map is read at the base Orchid last verified with the forge, as the
  pre-merge review reads it, never from the main checkout's files, which agents can edit
  ([#294](https://github.com/cascadingdynamo/orchid/issues/294));
- work whose critical areas Orchid can't read: work that names files while no base has been
  verified yet, a stream's branch git can't compare with that base, a project folder git can't read
  as a repository, or a `docs/doc-map.json` at that base that can't be read or doesn't parse.

The floor is `small`, `standard` or `strong`, never `top`, because the top tier can decline work.

The code that picks models (`src/models`) is a before-merge area of `docs/doc-map.json`: a
change to it waits for a blind review before it merges ([Review before merge](honesty.md#review-before-merge-for-critical-areas)).

## The top tier

`models.allowTop` is `false` by default, and the ladder then ends at `strong`: a role set to `top`
runs on `strong`. With it on, only roles you set to `top` use it. Such a session gets the `strong`
model as Claude Code's fallback for when the top model is overloaded or unavailable. When the top
model declines a request, Claude Code goes on with another model in the same session, so the
conversation, the worktree and the task stay as they were, and no retry is used. Orchid records
the decline, and later sessions for that task start on `strong` for the next 7 days. Claude Code
picks the model it goes on with itself, and only when your `switchModelsOnFlag` setting is on. A decline that ends the turn
instead (Claude Code had no fallback for it) is recorded the same way. The dashboard header
shows "Fable on" (the top tier's model) while it is on.

## Where the model shows

- `orchid status` prints `Models: orchestrator Opus 5.5, Parser Sonnet 5.`, and `--json` has a
  `models` object with each model and why it was picked.
- The dashboard shows a badge on each stream whose work runs in a session of its own. Opening the
  stream's line says why, in plain words ("Why Opus 5.5: raised for high-risk work.").
- The Discord board shows the badge after the stream's name.
- A stream's thread gets one line when its implementer's model changes ("Now on Opus 5.5, was
  Sonnet 5: raised for high-risk work."). A model that declined work is said plainly ("Fable
  declined this work as security-sensitive"), never by its raw category.

## What the ledger keeps

Each session's row records its model, the reason in one line ("role default (implementer:
standard)", "owner override (verifier: small)", "raised to the floor for high-risk work (strong)"),
the same in plain words for you ("raised for high-risk work"), its role, agent and task. The model is first the one Orchid asked for, then the one Claude Code
reports running. With the session's spend (`cost_usd`) and the task's outcome, that gives one
measurement row per session for [#107](https://github.com/cascadingdynamo/orchid/issues/107). The
task row keeps its implementer's latest model. The events are `model.selected` (each start),
`model.fallback` (each decline) and `model.changed` (a stream's model changed).
