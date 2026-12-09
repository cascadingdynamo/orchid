---
description: The code that feeds a security or authority decision is listed once, with a reason per entry (src/docs/review-coverage.ts), and any src/ file that imports a gate primitive or compares with the owner's id counts too; a test fails when any of it sits in no before-merge area of docs/doc-map.json, or when any src/ file sits in no area at all (#340, part of #317).
topic: security review coverage before-merge doc map areas blind review hold gate primitives
status: active
areas: src/docs, src/streams, docs/doc-map.json
---
# 2026-12-08: Security code is held before merge

Issue #340, a class of #317: security-review coverage.

**The class.** A PR waits for a blind review before it merges only when it touches an area of
`docs/doc-map.json` marked `"review": "before-merge"` (#110). Which areas carry the mark was chosen
by hand, area by area, and nothing checked the choice. The `shell` area (`src/shell/**`, the command
reader behind the protected-path and read-only checks) had no mark, nor had `sandbox`
(`src/backup/**`, `src/git/admin.ts`, the sandboxing code) or `landing-guard`. Owner checks
(`requireOwner` callers in the CLI, `src/actors/owner-state.ts`, `src/streams/spike.ts`), the bots'
owner-id checks, the dashboard's router and the CI verdict sat in unheld areas, and
`src/git/daemon-git.ts`, `src/git/gate-read.ts` and 47 other files sat in no area at all, so a PR
changing only them was held by nothing.

**One source of truth.** `SECURITY_CODE` in `src/docs/review-coverage.ts` lists the code that
feeds a security or authority decision, each entry with why: authority, the shell reader, hooks,
the daemon socket, where project code runs, the supervisor's permission, read-only, sandboxing,
restricted and API-key code, backups, all of `src/git/**`, bringing agents' work back, the landing
guard, the landing check and its holds (with `ownsPath`, which decides what a PR touches), the
review field and this list, releases, file identity, private files and the secrets file, dashboard
access and its router, the bots' owner check, the terminal owner confirmation, the CI verdict, the
share check, gate overrides, and the opt-in container and remote command hosts (`src/sandbox/**`:
they build the shell strings, mounts and environment an agent's commands reach). A list the guard
owns, not a field per area, because the question is about files: an area can mix security code
with code that isn't, and a file can sit in several areas. The list sits in the before-merge
`merging` area, so dropping an entry is held like any other change to it.

**Derived, not only listed.** A hand-kept list misses the next file that starts making a decision.
So `GATE_PRIMITIVES` names the few things a decision is made with, by the module that exports them,
each with why: the owner-only check (`requireOwner` and kin), the caller checks (`actor`, `isOwner`,
`discordActor`, `isAgentEnv`, `runsIn`), the reviewer-registration and identity-edit checks,
`isFromOwner`, the dashboard's access check, `ciVerdict`, the git entries whose exit status a check
reads as an answer or that reach into agents' clones (`spawnGit`, `HARDENED_FETCH`, `makePlace`
and the like; not `execGit`, the front door every git call uses), and `sandboxPlan`. Any `src/`
file that imports one (named, renamed, namespace, re-exported or dynamic; type-only imports aside),
or compares with the owner's Discord id (`ownerId`), is security code wherever it sits. That holds
`src/actors/owner-state.ts` (it calls `requireOwner`: Orchid's actors are not all free of
decisions), the CLI files that check their caller, both bots, the self-updater and the stream
code that reads git's exit status.

**Outside src/.** The doc map holds paths, not only code, so files that can switch checks off are
held too: `plugin/hooks/hooks.json` (which hooks run), `plugin/agents/blind-reviewer.md` (the
reviewer the hold waits on), the guard test itself, and `package.json`, `package-lock.json` and
`vitest.config.ts` (the scripts, dependencies and test selection every check runs through).
`dist/` is out of scope: it is built from `src/`, and CI's "dist matches src" check fails a PR
whose `dist/` differs.

**The map.** `shell`, `sandbox` (now with `src/sandbox/**`) and `landing-guard` are before-merge.
New before-merge areas: `git-safety`, `owner-gates`, `toolchain`, `private-files` and
`share-check`; `src/ledger/override.ts` joins `authority`, and `src/streams/next.ts`, the list,
the guard test and the reviewer's brief join `merging`. The other unmapped files went to plain
areas (`streams`, `jobs`, `core`, `orchestrator`) or to existing ones.

**The guard.** `test/docs/review-coverage.test.ts` reads the map from disk, walks `src/` and lists
the tracked files. It fails when a file `SECURITY_CODE` covers, or a file that uses a gate
primitive, is in no before-merge area; when any `src/` file is in no area (there was no rule
allowing one); and when an entry has no reason or matches no file, or a primitive is not exported
where it is said to be. A mutation case puts a `requireOwner` call in `src/streams/board.ts` (a
plain area) and checks the guard names it; the same edit on disk fails the suite. The hold itself
(`src/streams/pre-merge.ts`) is unchanged: it already reads the base's map and treats a change to a
`review` field or a held area's globs as critical.
