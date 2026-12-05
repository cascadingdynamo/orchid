---
description: A one-sentence project purpose, set only by the owner and kept atop ROADMAP.md, that every release goal says how it serves.
topic: project purpose
status: active
areas: src/direction, src/setup
---
# 2026-12-05: A purpose above release goals

Marc: a roadmap would help with a long-term goal for the app; a project works well when a long-term
goal is served by short-term goals. Release goals alone (see "Work serves an owner goal") say what
this release is for, not what the project is for.

Decided:

- **Purpose**: one sentence plus an optional short test, set only by the owner
  (`orchid purpose set`). An agent's attempt becomes an action question with a recommendation and
  one button. The ledger keeps who set it; Orchid writes it in a marked section at the top of
  ROADMAP.md so it is in the repo, and keeps it there when it renders the roadmap.
- **Release goals say how they serve it** (`--serves-purpose`), required once a purpose exists.
  Orchid proposes the next goal the same way: a question with a recommendation.
- **Why this, why now** becomes the chain task → release goal → purpose (short).
- **`orchid roadmap`** prints the purpose, each goal with its serves-purpose line and its
  progress (built, landed, left), then Next release.
- **Adopt and setup** look for a purpose an existing repo already states (a Purpose heading or
  line in ROADMAP.md, README.md or docs/) and ask the owner to confirm it. Never set silently.

Kept in the kv table like goals, so no migration.
