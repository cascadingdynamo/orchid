---
description: Stack and test strategy. TypeScript on Node 20+, ESM.
topic: stack test strategy
status: active
---
# 2026-12-04: Stack and test strategy

- TypeScript on Node 20+, ESM. better-sqlite3 for the ledger, discord.js for the bot,
  commander for the CLI, vitest for tests, tsx to run TypeScript directly.
- Every outside dependency sits behind an interface with an in-memory fake, because the
  first build happens in a cloud session that cannot reach Discord or a local Claude
  Code install. Reconcile tests use real temporary git repositories, since git is
  available everywhere and faking its output would hide porcelain parsing bugs.
