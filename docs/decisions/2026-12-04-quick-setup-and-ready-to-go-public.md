---
description: Quick setup, and ready to go public. Marc may make the repository public to share it with a friend, and wants setup short.
topic: quick setup ready go public
status: active
---
# 2026-12-04: Quick setup, and ready to go public

Marc may make the repository public to share it with a friend, and wants setup short.

- **Install.** `npm install -g github:cascadingdynamo/orchid`. `prepare` builds it, so
  `.npmrc` no longer sets `ignore-scripts`. That setting was there because npm compiled
  better-sqlite3; version 13 ships prebuilt binaries and declares `"gypfile": false`, and the
  only remaining install script (esbuild's, a dev dependency) is harmless. Checked with
  `npm pack` and a global install of the tarball. A git install could not be tested
  end to end here, because the repository is private.
- **`orchid setup`** runs the doctor's machine checks, stopping on Node, git, Claude Code or a
  non-subscription login. It detects the preset, runs init, installs the plugin with
  `claude plugin marketplace add` and `claude plugin install --scope project`, and optionally
  walks through Discord: application ID, invite link, server and user IDs, then the token
  read without echo. `--yes` takes the defaults (no Discord).
- **Secrets file.** The token goes in `~/.config/orchid/.env` (`ORCHID_ENV_FILE` overrides),
  mode 0600, outside every repository. `orchid supervise`, `orchid discord setup` and
  `orchid doctor` read it for variables the environment lacks. `SECRET_VARS` (the bot token,
  webhook and ntfy URLs) are now removed from every agent session's environment; until now
  a token exported in the supervisor's shell reached the orchestrator.
- **`orchid doctor`** reports Node, git, `orchid` on PATH, Claude Code and its version, the
  login, gh, Discord settings (set or missing, never the values), and for a project the
  config, `.gitignore`, hooks and plugins, each with a fix.
- **Public-release audit** (all branches, 63 commits, PR bodies and comments): no tokens,
  keys, Discord user or server IDs, or personal emails. No history rewrite is needed. The
  plugin's author is now the GitHub account instead of a first name. LICENSE is a
  placeholder until Marc picks one, with `"license": "UNLICENSED"` in package.json.
- **License** (2026-12-05): Marc chose MIT, copyright held by the GitHub account
  (cascadingdynamo). LICENSE and package.json now say MIT.
