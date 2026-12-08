---
description: Runs on the Claude Code subscription, not the API. Marc asked that Orchid be a Claude Code tool on his subscription, not an API application.
topic: runs claude code subscription api
status: active
---
# 2026-12-04: Runs on the Claude Code subscription, not the API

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

## Amendments

- 2026-12-07: The owner made API billing a supported option, not only an escape hatch: subscription stays the default and API key variables are still removed unless `allowApiBilling` is set; with it, a spending budget will pause Orchid like the usage limit ([#142](https://github.com/cascadingdynamo/orchid/issues/142)). The README says Orchid can use your existing subscription.
- 2026-12-08: The budget is built ([#142](https://github.com/cascadingdynamo/orchid/issues/142)). With `allowApiBilling`, Orchid counts a project as API billing when Claude Code is logged in with an API account or an API key variable is present (checked by presence only; the login check strips them, so it alone read an opted-in key as the subscription). `apiBudget.monthlyUsd` (default 0: nothing is spent) and an optional `apiBudget.accountMonthlyUsd` for all projects on the machine. Each turn's change in the SDK's `total_cost_usd` (an estimate, a running total per CLI process; a lower total starts a new count) is added to the session, the project's month and the account database, API-billed and subscription spend kept apart (only API-billed spend counts toward a budget; an unreadable month's spend stops the project). The check runs only when a turn ends and before one starts, so a long turn or parallel workers can overshoot by more than a turn. Over budget, the supervisor stops through the usage-limit path with one alert and no question, and resumes at the next calendar month (UTC) or on a resume after the budget is raised. Not verified against a live API run: that `total_cost_usd` is cumulative per process and includes subagents follows the SDK's documented result type (0.3.336). Defaults for the owner to confirm: calendar month in UTC; resume refused while over budget; `accountMonthlyUsd` checked per project; no 80% warning.
