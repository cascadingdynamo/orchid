---
description: Visual identity: the project owns it, Orchid keeps it consistent. Marc confirmed the split.
topic: visual identity project owns keeps
status: active
---
# 2026-12-05: Visual identity: the project owns it, Orchid keeps it consistent

Marc confirmed the split. The owner's other project keeps its image library, design tokens, icons and look-guard
tests, and Orchid provides the mechanism for any project. He asked for icons to be included.

- **Catalog.** `reuse.assets` and `reuse.icons` list image, icon and font files, with sizes
  read from file headers (PNG, GIF, SVG; others show only their type). This needs no image
  library, so no dependency. `orchid catalog --preview` writes a static HTML page, which avoids
  rendering thumbnails.
- **Search before create** now also covers files made outside the editor and new design tokens.
  The editor hook only sees Write and Edit calls, so the check also runs at the done gate on the
  branch's diff against main: added files in protected folders, and `--token:` definitions
  added to protected stylesheets that existed before. One note format, `file` or
  `file#--token`, serves both.
- **Look tests** are an evidence kind (`look`, a default job kind). A project lists its commands
  in `identity.lookTests`, and UI work needs a passing run on its commit. Orchid never ships look
  rules of its own.
- **Screenshots** reuse `orchid image`: captions starting "before" and "after" count.
  They are required on strict UI tasks by default, `always` or `off` by config. Whether a task is
  UI work comes from its diff (`identity.ui`), not a label, so it cannot be skipped by naming.
- The gate is `identity`, which warns by default (WARN_BY_DEFAULT), like docs.
