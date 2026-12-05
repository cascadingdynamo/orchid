---
description: GitHub as the record. Marc: "I honestly just want to encourage proper documentation, and to not just rely on md documents.
topic: github record
status: active
---
# 2026-12-04: GitHub as the record

Marc: "I honestly just want to encourage proper documentation, and to not just rely on md
documents. What about roadmaps?"

- **Two passes, one sync.** The intake from PR 2 (`syncIssues`) stays and runs first; a new
  record pass (`src/github/record.ts`, `syncGitHub`) pushes the ledger out. The daemon and
  `orchid issues sync` both run the pair, so there is still one sync to reason about.
- **Who wins.** GitHub wins on scope and priority: title, milestone and `priority:<n>`
  edits on an issue update the task (`task.edited_on_github`). The ledger wins on status,
  because status needs evidence (passing runs) that GitHub does not have. A close on GitHub
  still finishes or drops the task, except an issue Orchid closed itself
  (kv `github.closed:<task>`), which is reopened if the task comes back instead.
- **Phases are milestones; epics are issues with sub-issues.** A task's phase is the `##`
  heading above its roadmap reference (`roadmapPhase`). Sub-issues use the REST endpoint
  `POST /repos/{o}/{r}/issues/{n}/sub_issues` with the child's numeric `id`, not its number
  (checked against GitHub's REST docs for sub-issues, 2026-12-04).
- **Projects v2 only through GraphQL** (`addProjectV2ItemById`,
  `updateProjectV2ItemFieldValue`), so the board is optional, needs the `project` scope, and
  is matched by field name. It is behind `ProjectBoard` with a fake, like every other
  outside system.
- **Degrade, don't fail.** Access (login, scopes, push permission, issues enabled) is
  checked once a day and kept in kv `github.access`. No write access: intake only. No
  `project` scope: no board. Any one step that throws is skipped and reported; the rest
  runs. The daemon logs a repeated skip once.
- **ROADMAP.md becomes a view.** `orchid roadmap render` writes it from the ledger with
  the generated marker, keeping each section's text so draft plans still find it. It is
  opt-in (`--write`): the hand-written roadmap stays the starting point until the phases
  exist on GitHub. A generated roadmap is not read for gaps, since the issues are the
  source then.
- **Decisions as ADR issues** (`orchid adr add`, label `adr`). This file stays as the log
  for Orchid's own repo; projects get issues they can link from PRs. Without GitHub, an ADR
  falls back to docs/decisions/ (then a single file).
- **`pr_links` gate.** A stream's PR must link its tasks' issues. Warn by default; block
  holds `stream update --status merged` unless `--force`. The PR template asks for the
  issue, plan and decision.
- The "done" write-back comment moved from the intake to the record pass, so the close
  comment can name the PR.
