---
description: Read before changing vitest.config.ts, test/global-setup.ts or test/setup-env.ts, or how orchid run builds a job's environment. The test suite clears every ORCHID_* variable and sandboxes Orchid's state folders.
topic: test environment isolation
status: active
---
# 2026-12-05: Tests never see the parent's ORCHID_* variables or real Orchid state

Bug #3. `orchid supervise` sets `ORCHID_ACCOUNT_DB`, and every session inherits it with
`ORCHID_ROOT`, `ORCHID_ROLE`, `ORCHID_SESSION_ID`, `ORCHID_SUPERVISED` and `ORCHID_PLUGIN_DIR`.
`orchid run test -- npm test` from such a session passed them to vitest, so tests such as
test/supervisor/limit.test.ts wrote fake usage readings and temp-repo stream claims into the
real `~/.local/state/orchid/account.db`. The live supervisor reads that database for its
stream cap, and new streams were blocked. The "Hermetic tests" point of
[One account across projects](2026-12-05-one-account-across-projects.md) assumed no test
would see the variable; that held only outside a supervised session.

Decision:

- **vitest `globalSetup` (test/global-setup.ts)** runs once in the main process before any
  worker. It records the real paths (`~/.local/state/orchid`, `~/.config/orchid`, the XDG and
  Windows equivalents, the files the parent's `ORCHID_ACCOUNT_DB`, `ORCHID_JOBS_DB`,
  `ORCHID_ENV_FILE` name, and `<ORCHID_ROOT>/.orchid`) in `VITEST_ORCHID_PROTECTED`, deletes
  every `ORCHID_*` variable, and points `XDG_STATE_HOME`, `XDG_CONFIG_HOME`, `LOCALAPPDATA` and
  `APPDATA` at one temporary folder, removed at teardown. Workers and anything a test spawns
  inherit that environment.
- **vitest `setupFiles` (test/setup-env.ts)** re-applies the same isolation before every test
  file and wraps `src/db/sqlite.ts` with `vi.mock`, so opening a database at a recorded real
  path throws "Test isolation: ...". A test that resolves the real state path fails loudly
  instead of writing it.
- **Proof**: test/env/isolation.test.ts starts a nested vitest with a poisoned parent
  environment (all six variables, a fake `XDG_STATE_HOME`) over test/env/isolation-probe.test.ts
  and limit.test.ts, and checks the poisoned paths were never created.
- **Not taken: stripping `ORCHID_*` in `orchid run` (src/jobs/run.ts).** The plan's
  redo-better item. Jobs are often `orchid` commands themselves (`orchid run look -- orchid
  check`), and those need `ORCHID_ROLE` (agent restrictions: `--force`, who may promote or
  close), `ORCHID_ROOT` and `ORCHID_TASK_ID`. Stripping them would let an agent dodge its own
  limits by wrapping a command in `orchid run`. Only `ORCHID_ACCOUNT_DB` could go safely, and a
  project other than Orchid never reads it, so the test-side fix covers the real risk. Revisit if
  another Orchid-aware test suite appears.

Consequences: the suite gives the same result inside and outside a supervised session, with no
`env -u` wrapper. A test that needs an `ORCHID_*` variable passes it in an explicit `env`
object (as the CLI tests already do) or sets it inside the test.
