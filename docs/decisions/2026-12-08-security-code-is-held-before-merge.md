---
description: The code that feeds a security or authority decision is listed once, with a reason per entry (src/docs/review-coverage.ts); a test fails when any of it sits in no before-merge area of docs/doc-map.json, or when any src/ file sits in no area at all (#340, part of #317).
topic: security review coverage before-merge doc map areas blind review hold
status: active
areas: src/docs, src/streams, docs/doc-map.json
---
# 2026-12-08: Security code is held before merge

Issue #340, a class of #317: security-review coverage.

**The class.** A PR waits for a blind review before it merges only when it touches an area of
`docs/doc-map.json` marked `"review": "before-merge"` (#110). Which areas carry the mark was chosen
by hand, area by area, and nothing checked the choice. The `shell` area (`src/shell/**`, the command
reader behind the protected-path and read-only checks) had no mark, nor had `sandbox`
(`src/backup/**`, `src/git/admin.ts`, the sandboxing code) or `landing-guard`, and
`src/git/daemon-git.ts`, `src/git/gate-read.ts` and 47 other files sat in no area at all, so a PR
changing only them was held by nothing.

**One source of truth.** `SECURITY_CODE` in `src/docs/review-coverage.ts` lists the code that
feeds a security or authority decision, each entry with why: authority, the shell reader, hooks,
the daemon socket, where project code runs, the supervisor's permission, read-only, sandboxing,
restricted and API-key code, backups, all of `src/git/**`, bringing agents' work back, the landing
guard, the landing check and its holds (with `ownsPath`, which decides what a PR touches), the
review field and this list, releases, file identity, private files and the secrets file, dashboard
access, the share check, and gate overrides. A list the guard owns, not a field per area, because
the question is about files: an area can mix security code with code that isn't, and a file can
sit in several areas. The list sits in the before-merge `merging` area, so dropping an entry is
held like any other change to it. The opt-in Docker and SSH command hosts (`src/sandbox/**`) and
Orchid's own actors (`src/actors/**`) are left out: neither decides what an agent may do.

**The map.** `shell`, `sandbox` and `landing-guard` are now before-merge. New before-merge areas:
`git-safety` (`src/git/**`, `src/fs/identity.ts`, `src/streams/bring-back.ts`), `private-files` and
`share-check`; `src/ledger/override.ts` joins `authority` and `src/streams/next.ts` and the list
join `merging`. The other unmapped files went to plain areas (`streams`, `jobs`, `core`,
`orchestrator`) or to existing ones.

**The guard.** `test/docs/review-coverage.test.ts` reads the map from disk and walks `src/`. It
fails when a file `SECURITY_CODE` covers is in no before-merge area, when any `src/` file is in no
area (there was no rule allowing one), and when an entry has no reason or matches no file. A new
file, a new area, or a mark taken off fails it with no change to the test. The hold itself
(`src/streams/pre-merge.ts`) is unchanged: it already reads the base's map and treats a change to a
`review` field or a held area's globs as critical.
