# Testing locally, and known gaps

<!-- orchid:description What each phase needs tested on a real machine, and the gaps known after PR 8. -->

Every phase in the [roadmap](../../ROADMAP.md) runs offline against fakes. These need the real thing:

1. **Discord (phases 1 and 5).** Run `orchid setup --discord` (see docs/guide/discord.md),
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
   `orchid health baseline` and `orchid docs check` on kinetic (read only) and compare
   with its own `docs:check`.
6. **Phase 10.** With `glab` logged in, point `github.repo` at a scratch GitLab project and run
   `orchid github doctor`, `orchid issues sync --dry-run`, then `--apply`; do the same on
   Codeberg with `tea`. Cut a release with `orchid release` on each.
7. **Phase 11.** Under `orchid supervise` with Discord:
   - Add `orchid schedule add "every 10 minutes" "say hello"` and a `summary` job; check they
     fire, and that a forecast question (4 options) renders and its answers work.
   - Check `rate_limit_event` readings arrive for both `five_hour` and `seven_day` with
     `utilization` (the forecast and the 5-hour/weekly ratio need them), and that the SDK
     `result` message carries `usage` (the token fallback for sizing).
   - With Docker installed, set a sandbox on a stream and check a worker's `ls` runs in the
     container (the PreToolUse hook's `updatedInput`), and that `orchid run test` evidence
     still lands. The SSH sandbox needs a host with rsync.
   - Have a worker call a skill: check `orchid skills --usage` counts it, and that the Skill
     tool's input field is `skill` (Orchid also reads `name` and `command`). Check a plugin
     skill is counted as `plugin:skill`.
   - `orchid skill disable <name>`: check the skill is gone in a new session (`skillOverrides`).
   - Ask a worker to `rm` a tracked file: it should be refused and pointed at `orchid archive`.

## Known gaps

Items for later, found in the PR 8 review:

- The delete guard reads `rm`, `unlink`, `git rm` and `find -delete` in Bash. Deleting another
  way (a script, `mv` out of the repo) is not caught.
- `/name` skills typed by the owner are not counted (Claude Code runs no PreToolUse for them);
  `UserPromptExpansion` could count them.
- Skill residue is found by known output folders, files written while a skill was in use, and
  mentions; files a skill made before Orchid tracked it are found only by those folders.
- The forecast assumes usage keeps its pace so far in each window; it only ever asks.
- Decision topics for the decisions before 2026-12-05 were filled in from their titles; refine
  them so decisions on the same question share one (`orchid decisions check`).
- The job size thresholds (shares of the week, and tokens as fallback) are first guesses.
