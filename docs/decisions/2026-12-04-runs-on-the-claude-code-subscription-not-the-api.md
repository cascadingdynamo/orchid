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
