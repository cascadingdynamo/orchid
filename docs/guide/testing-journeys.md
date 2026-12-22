# Terminal journeys

<!-- orchid:description The terminal journey harness: the real CLI in a pseudo-terminal at 80x24 and 120x40, the fake orchestrator, captures, expected failures, the tmux script and when CI runs them. -->

Orchid's tests come at three levels (#534): component tests check one mechanism, integration tests
check mechanisms working together, and journey tests check that a person can reach an objective
through the real interface. The terminal journeys are the third level for `orchid supervise`: they
start the real CLI in a real pseudo-terminal and assert on the screen an owner would see.

## What runs

- **The terminal.** `test/journeys/driver.ts` starts the CLI in a pseudo-terminal with
  `@lydell/node-pty` (ConPTY on Windows) and feeds its output to an `@xterm/headless` terminal of
  the same size. A journey reads the screen (`text()`, `row(n)`, `transcript()`, the cursor, the
  coloured cells), types (`type`, `paste` with bracketed paste, `key("C-c")`) and resizes. Every
  wait is on a screen condition with a deadline (`until`, `expectScreen`), never a fixed sleep.
- **The CLI.** `test/journeys/entry.ts` runs the CLI the way `src/cli/main.ts` does. The one change:
  `orchid supervise`'s keeper starts its daemon child from `test/journeys/child.ts`, through
  `CliDeps.spawnChild`. Only code that calls `runCli` can set it. No environment variable or flag
  of the real CLI selects a fake, so an agent can't switch Orchid to one.
- **The model.** `child.ts` passes a scripted orchestrator (`test/journeys/fake-runner.ts`) as
  `CliDeps.sessionRunner`, and a stand-in for the `claude` login check as `CliDeps.claudeCli`, since
  CI has no Claude login. Everything else is real: the keeper, the daemon child, the ledger, the
  supervisor and what they print. The fake writes each message it receives to `received.jsonl`, so
  a journey can tell whether typed text ever reached the orchestrator.
- **Isolation.** Each journey has its own temporary folder holding HOME, the XDG folders,
  `CLAUDE_CONFIG_DIR`, Orchid's state and the project. No `ORCHID_*`, API key, GitHub token, tmux or
  CI variable passes through. The update check is answered in advance, so no journey uses the
  network.
- **Sizes.** Every journey runs at 80x24 and 120x40.

## The journeys today

| Journey | What it asserts |
|---|---|
| `dashboard.journey.test.ts` | A watch-only dashboard responds on its one-run port. A second terminal can check the page, replace its private link and see when it stops. |
| `supervise.journey.test.ts`: start and stop | `orchid supervise --no-discord` starts, shows the orchestrator's first words and holds the lock. Ctrl+C prints "Stopping..." once, exits 0 and removes the lock. |
| `supervise.journey.test.ts`: typed input | **Expected failure.** A line typed while Orchid runs gets no acknowledgement and never reaches the orchestrator. |
| `supervise.journey.test.ts`: piped stdin | **Expected failure.** `printf 'accept\n' \| orchid supervise --no-discord` gets no "Not taken" line. The safety half holds: the piped text reaches no agent. |
| `setup.journey.test.ts`: no commits yet | A project with no commits gets one plain sentence naming `git add -A`, no raw git error, and exit 78. **Expected failure:** the window doesn't stay open with the problem and a Check again action. |

## Expected failures

`test/journeys/expected-fail.ts` lists the failures the 2026-12-10 audit found, with its reasons.
They were re-checked against main when the harness was written, and all three still reproduce.
A journey runs the check the fixed terminal must pass, and passes while that check still fails.
When a fix makes the check pass, the journey fails with "no longer reproduces". The entry is then
removed and the check becomes an ordinary assertion. Each run lists the expected failures in
`expected-fail.jsonl` beside the captures, and CI adds them to the job summary.

## Captures

Each step can be saved as `NN-label.txt`, the screen's text under a header with the size, platform
and cursor, and `NN-label.ansi`, the same screen with colours and attributes. Each journey also saves
`transcript.txt` and `transcript.ansi` with the scrollback. Captures go to `journey-captures/<journey>-<size>/` in the
checkout, or to `JOURNEY_CAPTURES` when it is set. CI keeps them as the job's artifact for 14 days.

TODO: `@lydell/node-pty` is a beta fork with one maintainer and no npm provenance attestation. It
was picked because it ships prebuilt binaries with no install script. Move to a stable release
(the fork's, or Microsoft's `node-pty` once it installs without a compiler) when one is available.

## Running them

- `npm run test:journeys` runs the suite (vitest, `vitest.journeys.config.ts`). It is not part of
  `npm test`. About 45 s on Linux.
- `scripts/journeys/tmux-capture.sh [--size 80x24] [--out DIR] [--claude-config DIR] [--keep]` runs
  the same baseline under tmux on Linux or macOS. It needs `npm run compile` first. It uses a
  private tmux server (`-L orchid-journey-<pid>`), never yours, and captures with `capture-pane -p`
  and `-p -e`. It uses the real `claude` CLI. Without `--claude-config` the sandbox has no login and
  supervise stops at the login check. With a Claude config folder that holds a login, it runs
  with the real model, which is the only way to see real pacing and real text.

## When CI runs them

The plan job (`scripts/ci-plan.ts`, `.github/ci-plan.json` `journeys`) starts the "Terminal
journeys" jobs, one per platform on Node 26, only when they concern the head:

- a PR that changes `src/cli/**`, `src/tui/**`, `src/owner/**`, `src/output/**`, `src/update/**`,
  the harness or the lockfile;
- every `release/v*.*.0` PR, so each 0.x.0 runs them in full;
- a manual run.

Windows and macOS wait for the landing candidate, as the test jobs do, so a draft runs them on
Linux only. The journey checks are not required checks yet. Each job's timeout is set in the plan
file, and the time-budget guard holds every journey's Windows hard timeout to a quarter of it.
Inside a journey, the waits (`WAIT` in `driver.ts`) fit within 75% of the test's timeout, and the
driver refuses a wait that wouldn't. A hang then fails with the screen it saw, not with vitest's
bare timeout.

## First install on WSL2

Use a fresh WSL2 distribution on a Windows machine that already has a Windows npm install of
Orchid. Leave Windows folders on the search path. Follow the [README](../../README.md#windows-with-wsl2)
from an empty Linux project with no local Node installation.

1. Confirm the shell check identifies the Windows launcher and missing Linux tools before
   invoking Node. Capture the output and the first path for each command.
2. Install the Linux tools and repeat the check. Each first result should now be in Linux.
   Confirm the release version, run setup, commit as directed and check `orchid doctor`.
3. In a throwaway project with an authorized Claude login, start `orchid supervise --no-discord`
   and verify that it reaches a question or starts work. Stop it with Ctrl+C.
4. Separately put one Windows tool first or use a disposable checkout under `/mnt/d`. With
   Linux Node and Orchid still active, check doctor and startup for a specific warning and fix.

The automated checks exercise the README shell snippet and mixed paths. A native Windows
runner or a Linux shell alone cannot establish that the WSL2 journey works.

## What this can't show

- How real terminal emulators draw the screen: Windows Terminal, conhost, iTerm2, Terminal.app,
  GNOME Terminal, Konsole and kitty. `@xterm/headless` is xterm.js, not any of these.
- Mouse wheel, drag selection, the clipboard and IME composition.
- Screen readers.
- The real model's pacing and text in CI, which has no Claude login.
- The owner's own judgement, which no automated check replaces.
