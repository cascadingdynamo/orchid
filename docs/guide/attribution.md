# Credit lines

<!-- orchid:description The attribution switches: Claude Code's credit lines and Orchid's "via Orchid" line, where each is written and what warns about them. -->

`attribution` in `orchid.config.json` holds two switches, both `true` by default. `claude`:
Claude Code's credit lines (the Co-Authored-By trailer, "Generated with Claude Code" and the session link). Claude Code
reads these from its own `attribution` setting, so `orchid setup`, `init` and `adopt --apply`
write it to `.claude/settings.json`: off writes empty strings and `sessionUrl: false`, on
removes the key so Claude Code's default applies. `orchid doctor` warns when the two disagree.
`orchid`: a "via Orchid" line at the end of the PRs Orchid opens (`orchid stream pr`, revert
PRs) and of its release commits and notes. With either off, the done gate warns (gate
`attribution`) about matching lines in the branch's commit messages, and `orchid stream pr`
warns about any left in the PR description.
