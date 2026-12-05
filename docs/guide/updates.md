# Updating Orchid

`orchid supervise` runs a small keeper process around the daemon. `orchid update` then:

1. fetches and checks that the update is a fast-forward of a clean checkout;
2. waits for a task boundary, checkpoints the orchestrator and stops it;
3. installs, builds and smoke-tests the new version;
4. restarts the daemon, and rolls back if any step fails or the new daemon exits within two
   minutes.

`orchid update --check` shows what would change; `--status` shows the last update. A change
to the ledger schema needs `--allow-migration`, and the ledger is backed up first. An update
that only touches the plugin reloads plugins in idle sessions without a restart
(`updates.pluginReload`).

Claude Code's version is logged at every launch. `claudeCode.minVersion` or
`claudeCode.pinVersion` stop the supervisor on a version you have not tested.
