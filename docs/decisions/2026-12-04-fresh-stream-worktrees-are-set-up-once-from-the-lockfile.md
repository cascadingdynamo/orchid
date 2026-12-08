---
description: A fresh stream worktree runs the project's worktreeSetup (npm ci from the lockfile) once, through the build queue, recorded in the ledger.
topic: worktree setup dependencies stream open
status: active
---
# 2026-12-04: Fresh stream worktrees are set up once, from the lockfile

Task BUG-1 (bug #1). A worktree made by `git worktree add` has no `node_modules`, so every new
stream's first typecheck or test failed (TS2688 on this repo) and workers installed by hand,
each a different way. Fixed for the class, where worktrees enter Orchid:

- A new config key, `worktreeSetup`, lists the install commands (default: none). `orchid init`
  and `orchid adopt` draft it from the lockfile: `package-lock.json` or `npm-shrinkwrap.json`
  gives `npm ci`, `pnpm-lock.yaml` and `yarn.lock` their frozen-lockfile installs, no lockfile
  gives none. With no lockfile there is nothing to reproduce, so Orchid does not guess an
  `npm install`. Existing projects add the key themselves; this repo's config now has `npm ci`.
- `orchid stream open --worktree` runs the commands once in that worktree, as `build` jobs
  (installs are heavy) through `orchid run`'s machine-wide queue, so they wait for a slot and
  their logs are evidence. The runs carry the stream but no task: a failed install should not
  send a task back to running or count toward its repeat-failure limit.
- The outcome is kept in the ledger as the setting `worktree.setup:<path>` (status, commands,
  run ids), plus a `worktree.setup` event. A setting rather than a new table: it is one small
  record per worktree, and a migration would cost a schema version for it. Keyed by worktree,
  not stream, so a second stream on the same worktree does not install again.
- The record carries the worktree's identity: the inode and mtime of its `.git` file, which
  `git worktree add` writes once and nothing rewrites (for a `.git` folder, its birth time). A
  worktree removed and added again at the same path, or a new stream on an old stream's path
  after that, gets a new identity and is set up again, instead of inheriting an old pass (no
  install: bug #1 again) or an old failure (a wrong exit 78). Known gap: on filesystems with
  coarse timestamps and synthetic inodes (exFAT, an SD card), a worktree removed and added again
  within the timestamp granularity can get the same identity, and the old record then stands.
  Rare enough to leave; `orchid stream setup <name>` reruns it.
- Two runs in a fresh worktree at once must not both install: the second `npm ci` would delete
  node_modules under the first one's command. The first takes a claim (status `running`, with
  its pid, the pid's start time where known, and when) in one immediate transaction; the others
  wait for its outcome, naming the claimant's pid, since when, and how long they wait (twice the
  `build` kind's `maxWaitMinutes`), then refuse with exit 75. A claim whose process died, or
  whose pid now has another start time (reused), is taken over.
- Liveness can be wrong: without a start time (Windows, a hidepid `/proc`) a reused pid looks
  alive forever, and every run would wait out its budget. So a claim whose last heartbeat is
  older than the wait budget plus 10 minutes is taken over whatever its pid says, by
  `orchid run` and by `orchid stream setup` alike; age is checked before liveness. The holder
  renews the claim's time (a heartbeat) as each setup command starts, because each command can
  wait `maxWaitMinutes` for its own slot: with several commands, a claim dated once would age
  out while healthy. So only one command still running more than `maxWaitMinutes` plus 10
  minutes after getting its slot could be taken over by mistake. The busy message says from
  when the claim counts as abandoned. `orchid stream setup` that waited for another process's
  setup says that the result is that process's, passed or failed. Giving up on a busy claim or
  a slot exits 75 from `orchid stream setup` as from `orchid run`: try again later, unlike a
  failed setup (1).
- A claim carries its own id. After a takeover, the old holder's writes (the heartbeat, its
  final record, putting back the old record on a slot timeout) are made only if the record is
  still its own claim, checked and written in one immediate transaction. Otherwise its result
  would mark the worktree passed while the new holder's `npm ci` is still replacing
  node_modules, or delete the new claim so a third process installs at the same time. A holder
  that finds its claim taken waits for the new holder's outcome instead.
- `orchid run` gates on the folder the command runs in. In a stream worktree with no record it
  sets it up first (covers a worktree given later with `stream update --worktree`). With a
  failed record it refuses with exit 78 (EX_CONFIG), naming the command, its log and
  `orchid stream setup <name>`, the rerun. If no build slot came free for the setup (or another
  process is still setting it up), it refuses with exit 75 and says to try again, rather than
  run into missing packages. The setup commands themselves are let through, so the owner can
  run them by hand; a pass that way leaves the failed record, so `orchid stream setup` is still
  the way to clear it. A failed setup is not retried automatically.
- A slot timeout puts back the record that was there, so the next open or run tries again. A
  setup command that itself exits 75 is a failed setup, not a timeout.
- The main checkout is never set up this way, and nothing is deleted.
- On this repo, until install-readme merges, `npm ci` also runs the `prepare` script (`tsc`), so
  a type error on the branch marks setup failed, and the gate then refuses `npm run typecheck`
  too; `orchid stream setup` after the fix clears it. Once install-readme merges, `npm ci` only
  installs. Typecheck commands are not let through the gate: they are the commands that failed
  with TS2688, and the gate exists to stop that.

Not done: Orchid creating the worktree itself in `stream open` (phase 13), and `orchid doctor`
suggesting `worktreeSetup` for an existing project that has a lockfile but no key (follow-up).

## Amendments

- 2026-12-05: The heartbeat is also renewed every minute while a command runs, so one long npm ci after a slot wait cannot age out a healthy claim. A setup record that does not parse counts as absent: the run says so, logs worktree.setup_unreadable, and sets the worktree up again.
- 2026-12-07: `orchid doctor` now warns ("Worktree setup") when a lockfile is present and `worktreeSetup` is absent from the config, with the line to add; a key set to `[]` counts as the owner's choice and gets no line (#44).
