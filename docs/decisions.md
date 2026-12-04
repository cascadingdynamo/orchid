# Decisions

Newest last. Each entry says what was decided and why.

## 2026-12-04: Stack and test strategy

- TypeScript on Node 20+, ESM. better-sqlite3 for the ledger, discord.js for the bot,
  commander for the CLI, vitest for tests, tsx to run TypeScript directly.
- Every outside dependency sits behind an interface with an in-memory fake, because the
  first build happens in a cloud session that cannot reach Discord or a local Claude
  Code install. Reconcile tests use real temporary git repositories, since git is
  available everywhere and faking its output would hide porcelain parsing bugs.

## 2026-12-04: Phase 1 owner lock

The hello bot drops every message whose author is not `DISCORD_OWNER_ID`, and every
message from a bot, before any other handling. The check lives in the shared bot code,
not in the discord.js adapter, so the fake exercises it too.
