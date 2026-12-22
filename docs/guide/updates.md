# Updating Orchid

<!-- orchid:description Updating Orchid: the keeper, rollback, release tags, npm installs and Discord update offers. -->

`orchid supervise` runs a small keeper process around the daemon. `orchid update` then:

1. fetches and checks that the update is a fast-forward of a clean checkout (one that already
   contains the release is up to date; asking for an older release with `--ref` is refused);
2. waits for a task boundary, checkpoints the orchestrator and stops it;
3. installs and smoke-tests the new version (there is no build step: `dist/` is committed);
4. restarts the daemon, and rolls back if any step fails or the new daemon exits within two
   minutes.

`orchid update --check` shows what would change; `--status` shows the last update. A change
to the ledger schema needs `--allow-migration`, and the ledger is backed up first (the
`bounded-context-indexes`, `history-lookup-indexes` and `runs-commit-index` migrations, which only
add indexes, are such changes; `session-models` adds each session's model and why,
[Models per role](models.md)). An update
that only touches the plugin reloads plugins in idle sessions without a restart
(`updates.pluginReload`).

Claude Code's version is logged at every launch. `claudeCode.minVersion` or
`claudeCode.pinVersion` stop the supervisor on a version you have not tested.

## Crashes and setup problems

When the daemon exits with an error and no update is in flight, the keeper starts it again, up
to five times in a row. A setup problem that only you can fix is different: a secrets file Orchid
must not read (a symlink, a named pipe or a folder where the file should be), a config that does
not load, missing Discord values, a project with no commits yet, or no git name and email. The
daemon prints what is wrong and exits with code 78 (`EX_CONFIG`), and the keeper stops instead of
restarting it. A start that can't work on this machine as it is (the `claude` CLI missing, no
Claude login) exits with code 70 (`EX_SOFTWARE`), and the keeper stops too, unless an update just
applied, which it rolls back. Fix it, then start Orchid again. Every other failure, at start or
later (a network blip at Discord's login, a ledger another Orchid held for a moment), is a crash:
the keeper restarts it at once, then after 2, 4, 8 and 16 seconds, and stops after five in a row.
A daemon ended by a signal while the keeper was not stopping it (the out-of-memory killer's
SIGKILL, a native crash) is a crash too, reported as 128 plus the signal's number (137, 139).

A daemon killed this way cannot stop its agents, so their Claude Code processes keep running. The
next start stops them before it gives their tasks back: every process of a session the ledger
still records that the dead daemon left to the system (and everything those processes started),
judged by pid and start time, so a later process that got the same pid is never touched. A `claude`
you started yourself, even one naming such a session, is left alone. It prints `Stopped N process(es) the earlier
daemon's sessions left running (pid ...)`. On Windows it cannot tell those processes apart and says
so; end any leftover `claude` process of the project yourself.

On macOS the next start also checks background jobs left to launchd in a recorded worker’s
folder or below it. A job without a controlling terminal that started while the worker could
have been running is treated as the worker’s, even if you started it yourself. Keep your
background jobs outside worker folders. Orchid leaves terminal jobs, tmux and screen servers,
and jobs outside that time window alone. If the start is ambiguous to the second or a
protected job is in that window, Orchid names the pid and holds the folder until the process
leaves or ends. If the folder check fails, restart Orchid to retry it.

## Stopping

Ctrl+C (SIGINT) or SIGTERM stops Orchid once: it stops its agents, saves their work and the
ledger, clears its lock, then exits. In a terminal one Ctrl+C reaches both the keeper and the
daemon, and the keeper passes it on too; the daemon acts on the first and ignores the copies, so
the stop always finishes. Pressed while Orchid is still starting, it says
`Stopping once the start finishes...` and stops as soon as the start is done.

If a start or stop hangs (a network call that never answers), press Ctrl+C again: it says
`Still stopping... press Ctrl+C again to force.`, and the next press ends it at once (exit 130),
leaving its lock for the next start to clear. Presses less than a second apart count as one.

Without a terminal, the keeper's process ID is in `daemon.json` in Orchid's state folder (beside
the job queue, `~/.local/state/orchid` by default on Linux), or find it with
`pgrep -f "orchid supervise"`. `kill <pid>` stops it as Ctrl+C does; send it three times, a second
apart, to force. As a last resort `kill -KILL -- -<pid>` ends the keeper's whole process group
(a keeper started from a terminal leads its own group).

### Running Orchid as a service

A service manager restarts on its own rules. For a systemd unit with `Restart=on-failure`, add
`RestartPreventExitStatus=78 70` under `[Service]`, so systemd doesn't restart Orchid every
`RestartSec` on a setup problem or a start that can't work; a crash still exits 1, so systemd
restarts it as before:

```ini
[Service]
ExecStart=/path/to/orchid supervise
Restart=on-failure
RestartPreventExitStatus=78 70
```

`systemctl --user status orchid` then shows the unit as failed with status 78, and
`journalctl --user -u orchid` has the message. On macOS, a launchd job with
`KeepAlive` set to `SuccessfulExit: false` restarts on every non-zero exit, 78 included, with no
way to exclude one code; leave `KeepAlive` off, or check the log when it keeps restarting.

## Which version, and how you hear about it

Updates follow release tags, not main: `orchid update` moves to the newest `v*` tag on
Orchid's repository (`orchid update --ref <tag-or-branch>` picks another, never one behind what you run). A git checkout
fetches the tag and fast-forwards. The [first npm install](../../README.md#quickstart-5-minutes)
also follows numbered tags (`#semver:*`). For a specific version replace `semver:*` with its
tag, for example `v0.6.4`. GitHub marks these versions as pre-releases until v1.
Use [all releases](https://github.com/cascadingdynamo/orchid/releases) or
`gh release list -R cascadingdynamo/orchid` to find one, then
`gh release view <tag> -R cascadingdynamo/orchid` to read its notes. On update Orchid
reinstalls at the tag, smoke-tests it, and reinstalls the old version if that fails.

While `orchid supervise` runs, it checks for a new tag once a day (cached in
`update-check.json` next to the machine-wide job queue, `~/.local/state/orchid/` on Linux, or
wherever `ORCHID_JOBS_DB` puts it; agents cannot read it there either). A new one is posted to Discord as a question with an Update
button, recommended because the update waits for a task boundary and rolls back if the new
version fails to start. Nothing updates until you press it. #alerts then says that Orchid is
updating, that the version is already installed, or why it can't.

A rollback restores the ledger from the backup taken before the update. The ledger it replaces
is kept beside the backups in `.orchid/backups/replaced-<time>/`, not deleted.

## Stale update records and rollbacks below a ledger

The update in flight is kept in `update.json`, beside the job queue. Orchid acts on it (applies
it, rolls it back, announces it) only while the install is still at the commit that record
expects: its `from` before the update and after a rollback, its `to` once applied. If the
install has moved since (a `git pull` by hand, another update), the record is stale: the next
Orchid start moves it aside into the update-stale folder beside it, says so once, and changes nothing.
A record names the install it moves: another Orchid checkout sharing the same state folder (a
development checkout next to the installed one) leaves it alone.
`orchid update --status` shows a stale record without moving it.

A rollback never moves the install to code that cannot open a ledger. Before going back,
Orchid reads the old version's ledger schema from its source (the length of the migrations list
in its `src/ledger/schema.ts`, read with `git show`, never run) and compares it with every ledger
it knows: each project this machine's Orchid has run, and the projects it runs now, as the
rollback would leave them after restoring their backups. If any ledger would be newer, Orchid
refuses, stays on the new version, stops the keeper, and prints which ledgers and the commands to
recover: start it again or update forward, or restore those ledgers from `.orchid/backups/` and
then `git -C <install> reset --keep <commit>` by hand.

## One-time manual update to the committed-dist/ release

Orchid commits its built `dist/` and has no prepare or build script, which npm cannot run for
`npm install -g github:…` ([#35](https://github.com/cascadingdynamo/orchid/issues/35)). An
older Orchid still tries to build after fast-forwarding, finds no build script and rolls back,
so update such a git checkout once by hand, daemon stopped: `git pull --ff-only` (or merge the
tag), `npm install`, `orchid --version`. Old build output that the new `dist/` lacks may show as
untracked in `git status`; delete it by hand. A global npm install cannot be reinstalled from
a tag older than this change.
