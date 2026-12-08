---
description: What Orchid knows about each ecosystem (lockfiles, installs, registries, version files, fallback commands, job-kind patterns, runners, code extensions, skipped folders) lives in one data table, src/ecosystems.ts; the lists that used to hold it are views of it, and a guard test refuses copies (#252).
topic: ecosystem table lockfile registry install version file runners adopt survey drift
status: active
areas: all
---
# 2026-12-08: Ecosystem facts in one table

The adoption investigation (#249) found about eight lists, in as many files, that each knew part
of what an ecosystem is: the lockfiles and their installs (src/setup/lockfile.ts), the sandbox's
registries, release's auto version files, adopt's test-command chain, the preset detection,
adopt's code extensions and skipped folders, restricted mode's runners and the default job-kind
patterns. They drifted: bun.lockb was in the sandbox's list but not the lockfiles', and
Cargo.toml in release's list but not adopt's survey (both fixed in #250).

## Decision

- **One table.** `src/ecosystems.ts` exports `ECOSYSTEMS`, a typed array with one row per
  ecosystem: its manifest, the hosts the manifest alone allows, the `orchid setup` preset and its
  marker files, its lockfiles (each with its registries, the install `worktreeSetup` drafts or the
  reason none is drafted, and the package-script runner), its version files and their format,
  adopt's fallback test command and the evidence it needs, a fallback build command, its job-kind
  patterns, the programs that run project code, its code extensions and its skipped folders.
  Rows order matters where a list's did: the first lockfile with an install wins, the first
  preset that matches is picked.
- **Every list is a view.** `LOCKFILES`, `defaultDomains`, `AUTO_FILES` and the npm-lock format,
  adopt's `testCommandFor`, `CODE` and `SKIP`, `detectTemplate` (and init's TypeScript check),
  restricted mode's `RUNNERS`, `DEFAULT_CONFIG.jobKinds`, the evidence gate's package manifest,
  the docs check's script lookup and the node and python presets' test commands read the table.
- **Commands are inferred.** Fallback test and build commands carry `confidence: "inferred"`:
  conventions for #249's discovery to fall back on after the project's own config, CI and task
  runners, never discoveries. A lockfile alone never settles an install where the row says so:
  Python's lockfiles and Cargo.lock and go.sum record `install: { none: <why> }`, so a test can
  require every lockfile row to declare registries and an install decision.
- **Partial rows.** Ecosystems Orchid only knew a few facts about (JVM, .NET, Ruby, PHP, C and
  C++, Swift, Dart, Lua, Elixir and others) are rows carrying just those facts, as are the
  non-ecosystem families restricted mode already listed (make and just, shells, wrappers). New
  coverage is #254: a row and a fixture, never code.
- **The guard.** test/ecosystems.test.ts collects the table's file names, registry hosts and
  commands and fails on any of them in a code line elsewhere in src/. Program names alone (`go`,
  `make`) are ordinary words and are not searched for. Its short list of exceptions names a
  reason each: Orchid's own package.json, and two security lists.
- **Security lists stay out.** `workerBash`, `skillBash` and the git line's `BESIDE_GIT` and
  `INERT` name programs for what they let an agent do without asking. A table row must never
  widen that, so they do not read the table. RUNNERS does, because a row there only adds to
  what asks. The same holds for the uncovered copies listed in #275 that guard something:
  restricted mode's ask wording for installs, inline code and network commands, and the
  credential files artifacts refuse (`.npmrc`, `.pypirc`). They stay out of the table on purpose.
- **Rows are reviewed like security changes.** Two parts of a row do widen what an agent gets:
  a lockfile's `registries` and a row's `manifestRegistries` join the sandbox's default network
  allowlist, and `jobKinds` decides which commands count as test or build evidence for the
  gates. A new or changed row is reviewed as a security change, not as plain data.

## Consequences

- No behaviour changes, except two:
  - One bug the move exposed: restricted mode compared runner names case-sensitively after
    commandName() lowered them, so `Rscript` never matched. The table's names are now lowered too.
  - Adopt drafts a package's test script only when `scripts.test` is a non-empty string. A number
    or an object there (`{"scripts":{"test":1}}`) used to draft `npm test` or the lockfile's
    runner; npm drops a script that is not a string, so that command would fail, and adopt now
    reports "tests: none found" instead.
- Plain data, no plugin framework: nothing loads rows at run time.
- Still separate, with their own reasons, and candidates for a later pass: the code-file pattern
  in src/maintenance/diff.ts and health's `include`, the skipped folders of the identity and
  reuse catalogs and the referrer search, the agent cache variables and the credential files the
  sandbox hides, health's generated-output list and lint command, the evidence gate's bun check,
  the docs check's script pattern, and the ask wording and credential files named above (#275).
