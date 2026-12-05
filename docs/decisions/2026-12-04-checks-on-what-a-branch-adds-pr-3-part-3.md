---
description: Checks on what a branch adds (PR 3, part 3). The owner's other project already enforces much of its look and module rules with code: dependency-cruiser (npm run arch: no deep imports, extensions only through the...
topic: checks branch adds
status: active
---
# 2026-12-04: Checks on what a branch adds (PR 3, part 3)

The owner's other project already enforces much of its look and module rules with code: dependency-cruiser
(`npm run arch`: no deep imports, extensions only through the public API), Biome, and its
look-guard tests (tokens only, SVG only in icons.tsx, no raw controls outside the kit,
opt-outs with reasons that only shrink). Orchid does not repeat those. It runs them as
evidence (`checks.requiredKinds`) and adds what is still prose or needs the ledger.

- **`orchid check`** looks only at lines the branch adds since its merge base with main
  (or `--base`), so old code doesn't drown new findings. Three gates, each with its own
  mode under `gates`, so each can go from warn to block on its own:
  - `patterns`: regular expressions on added lines, with `paths`, `exclude` and opt-outs.
    `checks.patterns` takes a preset name (`raw-colour`, `inline-svg`, `inline-style`,
    modelled on the owner's other project's look guards) or a full rule. Opt-outs are keyed by
    `"<file>: <trimmed line>"` with a reason; one whose line is gone from a touched file is
    reported, so the list only shrinks (the owner's other project's rule).
  - `boundaries`: config rules (`from` globs, `to` globs or package names, `allow` for a
    public entry) plus, when `streamBoundaries` is on, a relative import from one open
    stream's area into another's. That ties module boundaries to stream areas without a
    separate declaration.
  - `duplicates`: windows of `duplicateMinLines` (default 8) normalised lines (indentation,
    comments, brace-only and import lines dropped) that already exist elsewhere in the
    catalog's files. Hashing windows is cheap and needs no dependency; it catches copy and
    paste, not rewrites, which is the case that matters most for "the agent wrote its own".
- Each run is recorded as a `check` run on the commit (exit 1 when a block-mode gate has
  findings), and every finding is logged as `gate.would_block` or `gate.blocked`, which
  the gates report (part 4) counts.
- **Done gate.** `checks.requiredKinds` lists run kinds the done move needs on the head
  commit besides the usual passing run, such as `["check", "arch", "lint"]`. A `check` run
  never counts as the test evidence by itself, since it doesn't run the code.
- **At edit time.** The PreToolUse hook applies the pattern rules to the text of a Write,
  Edit or MultiEdit: in warn mode the agent sees the finding next to the result
  (`additionalContext`), in block mode the edit is refused with the reason. Catching a raw
  colour as it is written is cheaper than at the end of the task. Boundaries and
  duplicates stay in `orchid check`, since they need the whole diff.
- `checks.ts` imports `gateMode` from config, and config needs the defaults, so the rule
  types and defaults live in `checks/rules.ts` to keep the import graph acyclic.
