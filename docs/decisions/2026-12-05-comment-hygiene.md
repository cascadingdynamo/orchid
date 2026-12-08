---
description: Change-log comments, commented-out code, unlinked TODOs, stale comments and comment growth are flagged.
areas: all
topic: comment hygiene comments say why
status: active
---
# 2026-12-05: Comment hygiene: comments say why

Marc: agents read stale comments and add their own, making the next agent's input larger and more
confusing. Approved as proposed, warn by default.

- **At the moment of writing.** Change-log comments, commented-out code and unlinked TODOs in the
  lines an Edit or Write adds.
- **At done.** The same on the branch's added lines, plus stale comments (a function's body changed,
  the comment block above it did not) and growth: an existing file's comment lines may not grow,
  and a new file stays under `comments.maxRatio`.
- **Amended 2026-12-07 (#140).** Growth in an existing file alone is no longer a finding: each
  added comment is still checked by the rules above, and a new file over the ratio reads
  "comments grew: check each says why".
- **Heuristics.** Patterns, not a parser: they will miss some and flag a few. Warn mode with a
  reason fits that; a project can block once it trusts them.
