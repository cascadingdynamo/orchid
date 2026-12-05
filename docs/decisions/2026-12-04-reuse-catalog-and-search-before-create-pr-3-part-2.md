---
description: Reuse catalog and search before create (PR 3, part 2). Marc: AI "tends to make its own solution a lot", such as a new icon or its own styling.
topic: reuse catalog search before create
status: active
---
# 2026-12-04: Reuse catalog and search before create (PR 3, part 2)

Marc: AI "tends to make its own solution a lot", such as a new icon or its own styling.

- **Catalog.** `orchid catalog` lists what the code exports under `reuse.catalog` globs
  (default src, lib, app, apps, packages; tests left out): components (PascalCase exports
  in .tsx/.jsx), icons (`*Icon` components, files named icons, and .svg files), design
  tokens (CSS custom properties, with their trailing comment), functions, constants,
  classes and types, each with file, line and the first doc-comment line. `--stream`
  shows the stream's own area first plus the shared tokens, icons and components;
  `--query` ranks by shared name words. It is cached in `.orchid/catalog.json` for an hour.
- **Parser.** The classic TypeScript compiler API is used when the project's own
  `typescript` has it (TypeScript 5 and 6). TypeScript 7, which that project and Orchid use, is
  the native compiler and has no stable JavaScript API yet, so with it Orchid scans export
  lines instead. The language server answers "where is X used" once an agent asks; the
  catalog's job is to show that X exists before it writes its own.
- **Language server.** `orchid init` enables `typescript-lsp@claude-plugins-official` in
  the project's `.claude/settings.json` for JavaScript and TypeScript projects (`--no-lsp`
  to skip) and says to install `typescript-language-server`. Checked against
  code.claude.com/docs/en/plugins/code-intelligence on 2026-12-04.
- **Search before create.** A `Write` of a new file under `reuse.protected` (default none;
  for a large UI project, its look folder and component kit) is the `reuse` gate. Warn mode lets
  it through and adds the similar catalog entries to the agent's context
  (`additionalContext`, documented for PreToolUse); block mode refuses until
  `orchid reuse justify <file> --checked <names> --reason <why>` records what was checked.
  At least one checked name must be a catalog entry or a file, so the note reflects a real
  look.
- **Per-gate modes.** `gates: { "<gate>": "off" | "warn" | "block" }` overrides
  `enforcement` for one gate.
- Worker rules tell agents to check the catalog before writing a component, icon, style,
  token or helper.
