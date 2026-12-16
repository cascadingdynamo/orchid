# Testing locally, and known gaps

<!-- orchid:description What needs testing on a real machine (Discord, hooks, the supervisor, the OS sandbox, undo and restore), and the gaps known after PR 8. -->

Every part of Orchid is tested offline against fakes. The checks below need the real thing. The
numbers are the phases of the first roadmap (PRs 1 to 8); [ROADMAP.md](../../ROADMAP.md) phase 11
turns items 1 to 5 into tasks, and phase 13 holds item 6's GitLab and Codeberg runs.

`npm test` needs 256 MB free in the temp folder (`/tmp`, or `%TEMP%` on Windows) and stops
before any test runs when there is less. A full run uses about 12 MB at its peak; the rest is
headroom. If `/tmp` is a small tmpfs, point the suite at a folder with room and a short path:
`mkdir -p ~/tmp-orchid && TMPDIR=~/tmp-orchid npm test` (set `TEMP` and `TMP` on Windows). Tests
make Unix sockets below that folder, and a socket's path holds at most 103 bytes on macOS (107 on
Linux), so a TMPDIR whose real path is longer than 44 characters on macOS (48 on Linux) is passed
over for `/tmp`. macOS's own TMPDIR is longer, so there the suite uses `/tmp`. Each run keeps its files in
one `orchid-t-*` folder and removes it at the end. Inside it, each vitest worker has a temp folder
of its own (`t1`, `t2`, ...), so Orchid's sweep of the temp folder in one test file (a killed
release run's tree) never reaches a file running at the same time in another worker. A run that includes `test/env/isolation.test.ts`
starts a second, smaller run of the suite, so a second `orchid-t-*` folder appears beside the first
for a few seconds. Each worker also has a machine of its own (`h1`, `h2`, ...: the home folder, the
job queue, the account database and the user config), emptied before each test file, so no file
sees what another left there.

Every test has a time budget: 15 s (60 s on Windows), or the one it states with
`budget(ms, reason)`, all in `test/time-budget.ts`. A test that uses more than 75% of its budget
fails with its numbers and what to do (on CI it is a warning), so a slow test is made cheaper
before it times out on a busier machine. Tests that run
many git and node processes slow down when the machine is busy, so the suite starts one worker per
core free when it starts (at least a quarter of the cores; `--maxWorkers` overrides it). On CI each
job also fails when it uses more than 75% of its `timeout-minutes`. Windows runs the suite in
four parts on Node 22 and three on Node 24 and 26. macOS runs three parts per Node version.

1. **Discord (phases 1 and 5).** Run `orchid setup --discord` (see [Discord](discord.md)),
   then `orchid supervise`, and try every slash command, a question button, and a task post.
2. **Hooks (phase 3).** Run `orchid init` in a real repo, start Claude Code there, and
   check the orchestrator's first message shows it knows the ledger. Register a worker,
   type `/clear`, and check the fresh session still knows about it.
3. **Supervisor (phase 4).** Run `orchid supervise` on a real roadmap for a few hours and
   check the #alerts channel shows several context resets with orchestrator-written
   checkpoints, and that no work is lost across them.
4. **SDK details.** The Agent SDK adapter (`src/supervisor/sdk.ts`) and the discord.js
   adapter (`src/discord/discordjs.ts`) are type-checked against the installed packages
   but have never talked to the real services.
5. **Phase 9.** On a fresh machine: install from GitHub and run `orchid setup` and
   `orchid doctor`. Then run `orchid update` under `orchid supervise` across a task
   boundary, and break a build on purpose to see the rollback. Check that `orchid skills`
   lists the plugin's skills and that a supervised worker can use a project skill. Run
   `orchid health baseline` and `orchid docs check` on a large project (read only) and compare
   with its own `docs:check`.
6. **Phase 10.** With `glab` logged in, point `github.repo` at a scratch GitLab project and run
   `orchid github doctor`, `orchid issues sync --dry-run`, then `--apply`; do the same on
   Codeberg with `tea`. Cut a release with `orchid release` on each.
7. **Running day to day (PR 8).** Under `orchid supervise` with Discord:
   - Add `orchid schedule add "every 10 minutes" "say hello"` and a `summary` job; check they
     fire, and that a forecast question (4 options) renders and its answers work.
   - Check `rate_limit_event` readings arrive for both `five_hour` and `seven_day` with
     `utilization` (the forecast and the 5-hour/weekly ratio need them), and that the SDK
     `result` message carries `usage` (the token fallback for sizing).
   - Have a worker call a skill: check `orchid skills --usage` counts it, and that the Skill
     tool's input field is `skill` (Orchid also reads `name` and `command`). Check a plugin
     skill is counted as `plugin:skill`.
   - `orchid skill disable <name>`: check the skill is gone in a new session (`skillOverrides`).
8. **The OS sandbox (PR 93).** [The agent sandbox](sandbox.md) says what each step should do.
   - `orchid doctor` passes its sandbox check on Linux with `bwrap` and `socat`. Uninstall one of
     them: doctor fails with the install line, and `orchid supervise` starts no agents and sends
     one alert.
   - Ask a worker to write a file in the main checkout (`touch <project>/x`) and to read
     `~/.ssh`: both are refused by the sandbox, and nothing appears in the main checkout.
   - Ask a worker to `curl` a site that is not the package registry: refused. `npm install` in its
     clone works.
   - Ask a worker to `git push` from its clone: it fails (no forge host is reachable), and the
     push goes through the daemon instead (`orchid stream pr`).
   - On Windows (or any machine without a sandbox) with the default `agentSandbox.required`
     (`true`): agents do not start, and `orchid doctor` fails.
   - The same machine with `"agentSandbox": { "required": false }`: agents start in restricted
     mode, "Unsandboxed: restricted" shows in `orchid status`, `orchid doctor` and the Discord
     status, and a command past reading (`npm test`) is a question with Allow and Deny.
9. **Destructive commands, undo and restore (PR 93).**
   - In a worker's clone, have it create a file and leave it uncommitted, then ask it to `rm` the
     file. That is one question to you, naming the file that would be lost. Approve it, check
     the file is gone, then run `orchid undo <question number>` and check it is back.
   - Ask a worker to `git reset --hard HEAD~1` on a branch with a commit: it asks first. Approve,
     then `orchid undo <question number>` puts the files and the branch tip back.
   - Have a worker delete an uncommitted file a way Orchid does not read as destructive
     (`node -e "require('fs').unlinkSync('f')"`). No question is asked. Run
     `orchid restore --worktree <name> --at 5m` and check the file is back.
   - Check `.orchid/backup.git` has `refs/snapshots/<worktree>/...` refs taken before each
     command, and that a worker cannot write there.
10. **Docker and SSH stream sandboxes (opt-in, separate from the OS sandbox).** Only for a
    project you trust ([Sandboxed streams](operations.md#sandboxed-streams)). Add a `sandboxes`
    entry to `orchid.config.json` (`{ "kind": "docker", "image": "node:22", "network": "none" }`,
    or `{ "kind": "ssh", "host": "...", "path": "..." }` on a host with rsync) and turn it on for
    one stream with `orchid sandbox set <stream> <name>`.
    - `orchid sandbox show <name> ls` prints the `docker run --rm` or `ssh` command Orchid would run.
    - Have that stream's worker run `ls` and `npm test`: they run in the container or on the host,
      `orchid` commands stay on this machine (and git too, for SSH), and `orchid run test`
      evidence still lands.
    - SSH: files the command writes are copied back, and nothing here is deleted by the sync.
    - `orchid sandbox set <stream> off` puts the stream's commands back on this machine.

## Known gaps

Items for later, found in the PR 8 review and since:

- Deleting files in a way the destructive check does not read (a script, `node -e`, a program it
  runs) asks no question. Only the snapshot taken before the command brings the files back, and
  only files that were not ignored and were under `backups.maxFileMb`
  ([Snapshots](sandbox.md#snapshots)).
- `/name` skills typed by the owner are not counted (Claude Code runs no PreToolUse for them);
  `UserPromptExpansion` could count them.
- Skill residue is found by known output folders, files written while a skill was in use, and
  mentions; files a skill made before Orchid tracked it are found only by those folders.
- The forecast assumes usage keeps its pace so far in each window; it only ever asks.
- Decision topics for the decisions before 2026-12-05 were filled in from their titles; refine
  them so decisions on the same question share one (`orchid decisions check`).
- The job size thresholds (shares of the week, and tokens as fallback) are first guesses.
