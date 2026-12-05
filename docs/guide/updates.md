# Updating Orchid

<!-- orchid:description Updating Orchid: the keeper, rollback, release tags, npm installs and Discord update offers. -->

`orchid supervise` runs a small keeper process around the daemon. `orchid update` then:

1. fetches and checks that the update is a fast-forward of a clean checkout;
2. waits for a task boundary, checkpoints the orchestrator and stops it;
3. installs and smoke-tests the new version (there is no build step: `dist/` is committed);
4. restarts the daemon, and rolls back if any step fails or the new daemon exits within two
   minutes.

`orchid update --check` shows what would change; `--status` shows the last update. A change
to the ledger schema needs `--allow-migration`, and the ledger is backed up first. An update
that only touches the plugin reloads plugins in idle sessions without a restart
(`updates.pluginReload`).

Claude Code's version is logged at every launch. `claudeCode.minVersion` or
`claudeCode.pinVersion` stop the supervisor on a version you have not tested.

## Which version, and how you hear about it

Updates follow release tags, not main: `orchid update` moves to the newest `v*` tag on
Orchid's repository (`orchid update --ref <tag-or-branch>` picks another). A git checkout
fetches the tag and fast-forwards; an npm install (`npm install -g github:cascadingdynamo/orchid`)
reinstalls at the tag, smoke-tests it, and reinstalls the old version if that fails.

While `orchid supervise` runs, it checks for a new tag once a day (cached in
`update-check.json` next to the machine-wide job queue, `~/.local/state/orchid/` on Linux). A new one is posted to Discord as a question with an Update
button. Nothing updates until you press it, and then the update waits for a task boundary
like any other.

A rollback restores the ledger from the backup taken before the update. The ledger it replaces
is kept beside the backups in `.orchid/backups/replaced-<time>/`, not deleted.

## One-time manual update to the committed-dist/ release

Orchid commits its built `dist/` and has no prepare or build script, because npm cannot run
one for `npm install -g github:…` (decision
[#35](https://github.com/cascadingdynamo/orchid/issues/35)). An Orchid older than that change
still tries to build after fast-forwarding, finds no build script, and rolls back. Update such
a git checkout once by hand, with the daemon stopped:

```sh
git pull --ff-only    # or: git fetch --tags && git merge --ff-only <tag>
npm install
orchid --version
```

Files the old checkout built under `dist/` that the new commit does not have may then show as
untracked in `git status`; delete them by hand.

From then on `orchid update` works as above. A global npm install of an old tag cannot be
reinstalled from GitHub (that is the bug this fixed), so install a tag at or after the change.
