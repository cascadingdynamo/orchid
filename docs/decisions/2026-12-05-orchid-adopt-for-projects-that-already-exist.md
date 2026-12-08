---
description: `orchid adopt` for projects that already exist. The owner's other project needed hand-written conversion prompts.
topic: adopt projects already exist
status: active
---
# 2026-12-05: `orchid adopt` for projects that already exist

The owner's other project needed hand-written conversion prompts. `orchid adopt` reads the project (README,
layout, docs, tests, CI, tags, version files, GitHub milestones) and drafts a config, a roadmap
and a doc map into `.orchid/adopt/` with a PLAN.md explaining each choice. Approved by Marc
as proposed: the owner reviews before anything takes effect.

- **Warn mode, sync on dry run, 2 streams.** A new project should see what the gates would
  say before they refuse anything, and preview issue changes before they are made.
- **Never overwrite.** `--apply` copies a draft only where no file exists and lists what it
  kept. Agents cannot apply.
- **Release preset from tags.** Semver tags map to `semver`, or `tags-only` when no file
  carries the version; calendar tags to `calver`; an unusual prefix is kept. Unrecognized tags
  fall back to semver, with the reason in the plan.
- **Milestones only.** Reading every issue needs a label filter the source doesn't have, so
  open-issue counts are shown only when issues are passed in. gh errors are ignored: the
  layout and README still give a draft.

## Amended 2026-12-08: the plan comes from the owner (#97)

The roadmap draft holds no phases, so `--apply` has none to copy. Open milestones, issues and
foundation spots are listed in PLAN.md as input, and adopt asks the owner for the purpose, the
next release and what is out of scope instead
([Plan from the owner's intent](2026-12-08-plan-from-the-owners-intent.md)).

