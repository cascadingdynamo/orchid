---
description: Phase 6 polish. orchid init --template default|node|python; node and python add a worker rules file and list it in rules.
topic: phase 6 polish
status: active
---
# 2026-12-04: Phase 6 polish

- **`orchid init --template default|node|python`**; node and python add a worker rules
  file and list it in `rules`.
- **Multi-project:** `orchid supervise --projects projects.json` runs several projects in
  one process on one Discord client. Each project gets its own channels, prefixed with
  its name by default (`#app-inbox`, `app-tasks`), and answers only commands and buttons
  used in its own channels. A `supervise: false` entry (or `--watch-only`) mirrors the
  ledger without running an orchestrator.
- **Dashboard:** `--dashboard <port>` serves a read-only page and `/api/status` on
  127.0.0.1 only. Expose it with `tailscale serve`, never on a public interface; it has
  no login.
