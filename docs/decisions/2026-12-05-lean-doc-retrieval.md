---
description: Agents find docs by description and section instead of loading whole files; one decision per file.
areas: docs
topic: lean doc retrieval find file
status: active
---
# 2026-12-05: Lean doc retrieval: find the part, not the file

Marc worried that Orchid's lifecycle files read as context dumps, and asked how agents can find
what they need without loading whole explainers, and how much of it code can enforce.

- **Descriptions.** Every doc under docs/ carries a one-line description, in frontmatter or in an
  `orchid:description` comment (frontmatter renders as a table on GitHub, so guides use the
  comment). The docs check flags a missing one.
- **`orchid docs find`.** Sections are scored by their own and their parents' headings, the doc's
  description and their text, and the tightest matching section wins. Only sections are printed.
- **Read steering.** A whole-file Read of a doc over `docs.readLines` is a `doc_read` warning with
  the section map; block refuses it. Reading with offset and limit is never touched.
- **Area notes.** Docs and decisions tagged `areas:` reach a worker as one line each when it edits
  that area, never their text.
- **One decision per file.** docs/decisions.md was split into docs/decisions/, one file each, with
  a generated index. `orchid adr add` writes new ones there.
- **Structure over limits.** A section over `docs.sectionLines` with no subheading is flagged; no
  file size cap. Generated sections don't count.
