---
description: Read before changing which files are protected as the owner's direction, the config's roadmap key, or how a protected-path check gets its list. What Orchid reads as the owner's direction and what it protects come from one list in src/authority/owner-files.ts; the roadmap key is the owner's and must stay inside the project.
topic: roadmap protected paths owner direction config shell edit landing authority
areas: src/authority/owner-files.ts, src/authority/paths.ts, src/authority/bash.ts, src/streams/land.ts, src/config.ts
status: active
---
# 2026-12-09: The owner-direction files are one list

Issue #343 (part of #317, class 5: one rule in several places).

**Problem.** Orchid read the roadmap from `path.join(root, config.roadmap)` in several places, while
the protected-path rules hard-coded `ROADMAP.md` at the checkout's top. With
`"roadmap": "docs/ROADMAP.md"` an agent's shell could write the file the orchestrator plans from.

**Decision.**

- **One source.** `src/authority/owner-files.ts` holds the owner-direction files: `roadmapPath(root,
  config)` for every reader, `ownerFiles(config)` and `ownerDirection(root)` (the main checkout's
  config, read again when it changes) for every check of an agent's write. The protected rules in
  `paths.ts` take the list as an argument (`protectedHit`, `protectedChange`, `isProtectedPath`,
  `protectedUnder`), and the shell checks in `bash.ts` build their names and held files from it
  (`protectedNames`, `protectedTopFiles`). No checker keeps a list of its own.
- **ROADMAP.md stays protected.** The configured roadmap is added to the list, never put in place
  of ROADMAP.md at the top: Orchid's own texts and `orchid adopt` name that file, and dropping it
  would loosen what is protected today.
- **`roadmap` is an owner key.** Moving it moves what is protected, so a branch changing it waits for
  the owner like the other owner keys.
- **One reading of `roadmap`.** `loadConfig` normalizes it (`roadmapRel`) and every reader resolves
  it with `roadmapPath`, so an absolute path inside the project is the same file as its relative
  form, for the readers and the checkers alike.
- **A link at a folder the configured roadmap is in** (docs for docs/ROADMAP.md) holds a branch,
  as a link at `.claude` does: what lands there is out of Orchid's sight.
- **A folder above the configured roadmap** (docs for docs/ROADMAP.md) is protected in the shell
  too: renaming it away, deleting it, or putting a link or another tree at its name is refused for
  the orchestrator and workers alike (#343 review). The shell rule and the landing rule for a link
  there are one function (`ownerFileUnder` in paths.ts).

**Guard.** `test/authority/owner-direction.test.ts` asks every write checker (shell redirect, copy,
glob, absolute path, the Edit tools, the check after an edit, a folder moved or replaced, a branch
landing) about every configured roadmap, for the orchestrator and workers, checks the config the
same way, and fails when a source file joins `.roadmap` onto a folder without
`roadmapPath`.

**Not done here.**

- **The config and the decisions are not config-derived.** The config is always orchid.config.json
  at the top; it was protected before and the guard test checks it too. The owner's decisions are
  ledger state under `.orchid/`, protected whole by the `.orchid/` rule (only the drafts folder is
  the agents'). The `docs.decisions` folder holds the project's decision records, which agents
  write by design (`orchid adr add`), so it is not owner direction and stays unprotected.
- **Writers this PR does not read.** `find <folder> -delete` is not in the shell's table of writes
  (it is asked about as a destructive command, not refused), and interpreters, tar and unzip can
  still write under the roadmap's folder. These are older gaps for every protected path.
- **Open for the owner.** The owner's own config may put the roadmap outside the project
  (test/daemon/confine.test.ts); such a file is in no checkout, so it is not on the list, and only
  the sandbox's write rules stand between it and an agent. Whether to refuse such a value or
  protect it by its absolute path is the owner's call. TODO.md is read as owner intent when there
  is no plan yet (`openSections`), and it is not protected; whether agents may change it is the
  owner's call too.
