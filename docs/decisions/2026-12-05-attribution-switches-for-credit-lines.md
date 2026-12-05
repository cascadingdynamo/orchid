---
description: Two switches, attribution.claude and attribution.orchid, both on by default, for Claude Code's credit lines and Orchid's "via Orchid" line; off for Marc's own projects. Marc, 2026-12-05.
topic: attribution credit lines switches
status: active
---
# 2026-12-05: Attribution switches for credit lines

Marc (2026-12-05) decided credit lines are a per-project choice, with two switches, both on by
default; his own projects turn both off.

- `attribution.claude` covers Claude Code's lines: the Co-Authored-By trailer, "Generated with
  Claude Code" in PR descriptions, and the claude.ai session link. Claude Code writes them itself,
  so Orchid does not strip them; it sets Claude Code's `attribution` setting in the project's
  `.claude/settings.json`. Off writes `{"commit": "", "pr": "", "sessionUrl": false}`; on removes
  the key, so Claude Code's own default applies and nothing Orchid wrote lingers. `orchid setup`,
  `init` and `adopt --apply` write it; `orchid doctor` warns when it does not match.
- Checked against code.claude.com/docs/en/settings-reference on 2026-12-05: `attribution.commit`
  and `attribution.pr` hide their text when set to empty strings, `attribution.sessionUrl: false`
  omits the session link, and `attribution: false` turns off all three but needs Claude Code
  2.1.281 or later (earlier versions skip the whole file), so the object form is used.
  `includeCoAuthoredBy` is deprecated.
- `attribution.orchid` covers the short "via Orchid" line Orchid adds to what it composes: stream
  PR bodies (inside its marked part, so switching off removes it on the next `orchid stream pr`),
  revert PRs, and release commits and notes.
- With either off, gate `attribution` (warn by default, like other newer gates) flags matching
  lines in the commit messages the branch adds, at the done move, and `orchid stream pr` warns
  about any left in the PR description. A setting can only stop new lines; existing ones need a
  reword, so the check is what catches lines from older sessions or other tools.
- Setup asks both with yes as the recommended default.
- This repository sets both off, as Marc wants for his projects; CLAUDE.md's rule against credit
  lines in commits and PRs stays.
