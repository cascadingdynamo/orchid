---
description: Docs that stay true. Marc: the owner's other project did doc staleness well and kept docs from getting too long, but "length budget was something that it didn't do plainly".
topic: docs stay true
status: active
---
# 2026-12-04: Docs that stay true

Marc: the owner's other project did doc staleness well and kept docs from getting too long, but "length budget
was something that it didn't do plainly". What the owner's other project does (scripts/docs and its decision
0003, "structure over limits", read on 2026-12-04):

- `docs/doc-map.json` maps code areas to docs; a PR that changes an area's code needs one of
  its docs to change, or a `Docs: unaffected — <reason>` trailer.
- `docs:check` fails on paths, `npm run` scripts, links, anchors and CLI commands that do not
  exist (history folders exempt, `<!-- docs-check: ignore-next-line -->` for examples), on
  orphans (not linked from a hub, or not mapped), on map globs matching nothing, and on
  generated docs that differ from their generators.
- Length has no limit. Hubs (README, CLAUDE.md, docs/README.md) only link out, and growth
  means a new topic file. `docs:size` is posted on every PR and flags the largest doc, docs
  that grew more than 25% against main, and docs with 10+ commits to their code since they
  changed. It never blocks. Shipped plans move to `docs/archive/<version>/`.

Orchid's `orchid docs` carries this over, for any project:

- **Areas** come from `docs.map`, the owner's other project's `docs/doc-map.json` (read as is), or an
  `<!-- orchid:covers globs -->` line in the doc itself.
- **Staleness** counts commits to the area's code since the doc last changed, or since its
  `<!-- orchid:verified YYYY-MM-DD -->` marker (`orchid docs verify`), which that project lacks.
  At `docs.staleAfterCommits` (10, that project's number) the doc is stale and becomes a
  maintenance candidate.
- **References** add `orchid` commands, config keys, and `name()` symbols checked against the
  reuse catalog when it was built with the TypeScript parser (the "LSP catalog"). Bare file
  names are not checked, since Orchid's docs name files in the reader's project;
  `docs.external` lists paths that live there (`.orchid/`, `.claude/`).
  `ignore-next-block` skips a fenced example of another project's setup.
- **Generated sections** live inside any doc (`<!-- orchid:generated commands|config|skills -->`)
  rather than in a generated folder, so a guide can hold both prose and the generated list.
- **Size** follows that project, not fixed budgets: hubs that grew get "move it to a topic file",
  other docs that grew by more than a quarter (and 20 lines) get "split, summarise into an
  index, or archive", orphans are flagged, and `orchid docs size` is the report. Fixed caps
  are opt-in (`docs.maxLines`). The stream-notes skill's "about 150 lines" stays guidance, not
  a check, for the same reason.
- **Where it applies.** The done gate's `docs` gate warns by default (WARN_BY_DEFAULT) when the
  branch changed covered code without its doc. Workers get one nudge per area before editing
  covered code. `orchid docs check` warns and exits 0 unless `--strict`. The `docs-check`
  standard now runs these reference and orphan checks (since #140, references only).
- **Orchid's own docs.** The README is now a hub with a quickstart; the rest moved into
  `docs/guide/` topic files, mapped in `docs/doc-map.json`. A test runs `orchid docs check
  --strict` on this repository. The check found one real stale line on its first run
  (ROADMAP.md named an `orchid plan sync` that was never built).

## Amended 2026-12-07: only correctness fails (#140)

`--strict`, the test, CI and `release.requireFreshDocs` used to fail on every finding, so size
did block despite the rule above. Now only correctness fails: broken references, out-of-date
generated sections, decision topics and frontmatter, missing descriptions, and caps a project
set in `docs.maxLines`. Code touched without its doc, staleness, orphans, long sections and
growth print as advice. Size never blocks is now true.
