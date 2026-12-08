# Fresh stream worktrees

<!-- orchid:description How a new stream worktree gets its dependencies installed once (worktreeSetup), and what orchid run does when that failed. -->

A worktree made by `git worktree add` has no installed dependencies, so a new stream's first
build or test would fail on missing packages. `worktreeSetup` in `orchid.config.json` lists the
commands that install them; `orchid init` and `orchid adopt` draft it from the lockfile
(`package-lock.json`: `npm ci`; `pnpm-lock.yaml`, `yarn.lock` and bun's lockfile: the
frozen-lockfile install; no lockfile: none). With two lockfiles that install differently, such as a
package-lock.json beside a yarn.lock, the first wins, and adopt's PLAN.md and `orchid doctor` name
both. For a project set up before the key existed, `orchid doctor` warns when a
lockfile is present and the key is unset, and names the line to add; a key set to `[]` is left
alone. Why it works this way is in
[the decision](../decisions/2026-12-04-fresh-stream-worktrees-are-set-up-once-from-the-lockfile.md).

<!-- docs-check: ignore-next-block -->
```json
{ "worktreeSetup": ["npm ci"] }
```

- `orchid stream open <name> --worktree <path>` runs them once in that worktree, as `build` jobs
  through the `orchid run` queue, and records the outcome in the ledger. A later open or run in
  the same worktree does not repeat them; a worktree removed and added again at the same path
  counts as new and is set up again. The main checkout is never set up this way.
- `orchid run` in a stream worktree that was never set up (one given later with
  `orchid stream update --worktree`) sets it up first. Two runs started at once install once:
  the second waits for the first, naming its pid and start time, for up to twice the `build`
  kind's `maxWaitMinutes`, then refuses with exit 75. A claim whose process is gone is taken
  over at once. The holder renews its claim as each setup command starts and every minute while it
  runs, and a setup record that cannot be read counts as absent (said, then set up again); a claim not renewed
  for that wait plus 10 minutes is taken over even if its pid looks alive (a reused pid can, on
  Windows). A holder whose claim was taken over does not record its result; it waits for the
  new holder's. `orchid stream setup <name>` waits for a live claim like `orchid run` does,
  exits 75 when it gives up, and says so when the setup it waited for passed or failed.
- If setup failed, the stream stays open, but `orchid run` there refuses (exit 78) and says
  which command failed, where its log is, and to rerun it with `orchid stream setup <name>` once
  the cause is fixed. If no build slot came free for the setup, it refuses with exit 75 and says
  to try again later.
- The setup commands themselves still run, so you can try a fix by hand with
  `orchid run build -- npm ci`. A pass that way does not clear the failed record: run
  `orchid stream setup <name>` afterwards, and other commands run again.

