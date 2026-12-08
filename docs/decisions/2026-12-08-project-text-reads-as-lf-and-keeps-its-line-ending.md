---
description: Orchid reads every text file of a user's project with LF line endings (src/text/lines.ts), splits lines on CRLF, LF or a lone CR, and writes a file it edits back with the line ending it had (#165).
topic: line endings crlf windows parsers text reader
status: active
areas: src/text
---
# 2026-12-08: Project text reads as LF and keeps its line ending

Issue #165: Git for Windows checks files out with CRLF by default (`core.autocrlf=true`), and
Orchid's parsers of a user's project (plans, ROADMAP.md, decisions, docs with generated
sections, frontmatter, `.gitignore`) assumed LF. Orchid's own checkout is LF through
`.gitattributes`, but a user's project is not Orchid's to configure.

- `readText` (src/text/lines.ts) is the one reader for project text: it returns LF text, so every
  regex and section parser sees the same thing on any checkout.
- `LINE_BREAK` is the one way to split lines in src: CRLF, LF or a lone CR. A test fails on any
  `.split("\n")` or `.split(/\r?\n/)` left in src.
- `rewriteText` edits a file in LF and writes it back with the ending of its first line, so a
  regenerated section, a decision's new status, an amendment, the purpose section, a version
  bump, a changelog entry or the `.orchid/` line in `.gitignore` never rewrites every line of a
  CRLF file. A new file is written with LF; git converts it on checkout as configured.
- Reads that simulate an agent's edit (the protected-file and comment checks) keep the raw text,
  because the edit's `old_string` is matched against the file as it is on disk.
