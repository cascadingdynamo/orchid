---
description: Roadmap tasks an agent adds start planned. A task an agent (ORCHID_ROLE set) adds with --ref "<roadmap section>" starts as planned, because the roadmap is already approved by the owner.
topic: roadmap tasks agent adds start
status: active
---
# 2026-12-04: Roadmap tasks an agent adds start planned

- A task an agent (`ORCHID_ROLE` set) adds with `--ref "<roadmap section>"` starts as
  planned, because the roadmap is already approved by the owner. Anything else an agent adds
  still lands in the inbox and waits for the owner. Without this, every roadmap task the
  orchestrator copied into the ledger would have waited in the inbox and the run would stall.
