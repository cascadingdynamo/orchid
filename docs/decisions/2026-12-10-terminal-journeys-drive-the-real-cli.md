---
description: Read before changing the terminal journey harness (test/journeys/), its pseudo-terminal dependency, the CliDeps seams it uses (spawnChild, sessionRunner, claudeCli) or when CI runs it. Journeys drive the real CLI in a pseudo-terminal; only the model is fake, and only the harness's own entry can swap it in.
topic: terminal journeys journey harness node-pty xterm headless pseudo-terminal ConPTY expected-fail captures user journey tests supervise
areas: test/journeys/, scripts/journeys/tmux-capture.sh, src/cli/app.ts, scripts/ci-plan.ts, .github/ci-plan.json, vitest.journeys.config.ts
status: active
---
# 2026-12-10: Terminal journeys drive the real CLI in a pseudo-terminal

Issues #544 (slice 1) and #534 (the user-journey level). v0.6.0 shipped with every component and
integration test green while an owner could not use `orchid supervise --no-discord`: typed input
was never read, and the audit found that no mechanism test could have caught it.

**Decision.**
- Journeys start the real CLI in a real pseudo-terminal and assert on the screen a headless xterm
  draws from its output (docs/guide/testing-journeys.md). Waits are on screen conditions with a
  deadline.
- Only the model is fake. The harness's own entry (`test/journeys/entry.ts`) runs the CLI as
  `src/cli/main.ts` does and sets `CliDeps.spawnChild`, so the keeper starts its daemon child from
  `test/journeys/child.ts`. That child sets `CliDeps.sessionRunner` (a scripted `FakeSessionRunner`)
  and `CliDeps.claudeCli` (a stand-in for the login check). Only code that calls `runCli` can set
  these. No environment variable or flag of the real CLI selects a fake, so no agent can switch a
  running Orchid to one (design review L3). `test/journeys/harness.test.ts` guards this in `npm test`.
- Failures the 2026-12-10 audit found are encoded as expected failures with the audit's reasons
  (`test/journeys/expected-fail.ts`). A journey passes while its check still fails, and fails once
  the check passes. The check then becomes an ordinary assertion.

**Dependencies (dev only), checked 2026-12-10.**
- `@lydell/node-pty` 1.2.0-beta.18, pinned. It has the same API as Microsoft's `node-pty` and ships
  prebuilt binaries as per-platform optional packages (linux, darwin and win32, x64 and arm64),
  with no install script. Microsoft's `node-pty` 1.1.0 has an install script that falls back to
  `node-gyp rebuild`, and Orchid's rule is that installs never need a compiler. The prototype
  runs of 2026-12-10 used this package on ubuntu-latest, windows-latest (ConPTY) and macos-latest,
  on Node 22 and 26, and all passed.
- `@xterm/headless` 6.0.0 and `@xterm/addon-serialize` 0.14.0, pinned: the screen, cell attributes
  and the `.ansi` captures. Pure JavaScript.
- None of them is a runtime dependency. `npm install -g` of Orchid installs none of them.

**When it runs** (#339, cost follows relevance). The journeys stay out of `npm test`. CI's plan
starts one "Terminal journeys" job per platform on Node 26 only when a PR changes `src/cli/**`,
`src/tui/**`, `src/owner/**`, `src/output/**`, `src/update/**`, the harness or the lockfile, for
every `release/v*.*.0` PR, and on a manual run. Windows and macOS wait for the landing candidate,
as the test jobs do. The journey checks are not required checks yet.

**Rejected.**
- tmux alone as the driver: Linux and macOS only, and the design needs ConPTY coverage. tmux stays
  as `scripts/journeys/tmux-capture.sh`, for runs with the real model on an owner's machine.
- A `FAKE_RUNNER`-style environment switch in the CLI: a production switch an agent could set.
