---
description: Adopt drafts commands, kinds and sandbox hosts only from the project's own evidence; only known make targets have a job kind, a project with no package.json gets no npm host, and the evidence_command gate (warn by default) asks that the done evidence ran the configured test command, with no shell operator after it (#250).
topic: adopt evidence job kinds make sandbox network evidence command
status: active
areas: src/setup, src/config.ts, src/jobs, src/ledger, src/authority
---
# 2026-12-08: Adopt drafts only what the project supports

Issue #250. Adopting projects that were not JavaScript showed Orchid filling gaps with another
ecosystem's habits: pytest for any `tests/` folder, npm's registry for every project, `make` of
any target counted as a build, and any passing command counted as the done evidence.

## Decision

- **Known make targets only.** The `build` kind's patterns keep `make build`; the `test` kind keeps
  `make test` and `make check`. The bare `make` prefix is gone: it made `make deploy`, `make clean`
  and `make install` builds, and so evidence. Bare `make` and `make -j8` now have no kind, so they
  lose what the build kind gave them: the heavy pool, waiting for `minFreeMb` of free memory, and
  the hook's advice to wrap them in `orchid run`. A project whose default target is its build gets
  all of that back by adding `"make"` to `jobKinds.build.patterns` in orchid.config.json.
- **`make lint` stays unclassified.** There is no lint kind, and lint is neither a test nor a build;
  calling it either would make it evidence for something it does not show.
- **The sandbox's default hosts come from evidence.** A known lockfile names its registry; a
  package.json with no lockfile gets `registry.npmjs.org`; anything else gets `[]`, no host. Then
  `orchid doctor` has a Network line saying so, with the `agentSandbox.allowedDomains` line to
  add. It says nothing once `allowedDomains` is set (`[]` included: no network is a choice), and
  nothing where no OS sandbox runs (agents are then refused or unsandboxed, and no host list
  applies). `agentSandbox.required: false` alone does not hide it: where the sandbox exists it is
  used either way.
- **The evidence_command gate.** The done gate's evidence was any passing run on the final commit,
  so `orchid run test -- true` counted. When `release.checks` names a test command (one the `test`
  kind's patterns match), the gate notes passing runs that ran something else. A run counts when
  its command is the test command, or the test command followed by arguments, as in
  `npm test -- --grep x`. Arguments holding an unquoted shell control operator (`||`, `&&`, `;`,
  `|`, `&`, a newline, a subshell's parentheses), a command substitution (backticks or `$(`,
  quoted or not), a parameter expansion (`${`) or an unquoted comment do not count: `orchid run`
  runs the line in a POSIX shell, so `npm test || true` exits 0 whatever the tests do. A comment
  is refused on purpose, `npm test # note` included: whether the shell reads a `#` as one turns on
  escapes, blanks and expansions (`npm test x\ #; evil` and `npm test ${x:-a #}; evil` both run
  `evil`), and a reading that guessed wrong let a second command through. Only space, tab and
  newline separate words, as for the shell. Operators inside quotes are arguments
  (`npm test -- --grep 'a|b'` counts), and so are redirections such as `2>&1`. The splitting is
  one shared reading of the shell line (`shellParts` and `hasShellControl` in src/jobs/kinds.ts),
  the same one that finds the kind of each part of a compound command.
- **Script runners are one command.** `npm test` and `npm run test` run the same package script,
  as do pnpm's and yarn's two spellings; each counts for the other, and so does the script itself
  (alone or through `npx`). `pnpm run test` and `yarn run test` are test patterns, so a
  `release.checks` entry written that way is recognised. bun's script runner is only
  `bun run test`; `bun test` is bun's own test runner, a different command.
- **Warn by default.** The gate warns even in block mode, because the test command adopt drafts
  may be wrong until the owner confirms it (#249); a block on a wrong command would stop every
  task. It can be promoted like any gate once the command is right.

## Consequences

A project that relied on bare `make` as its build must add the pattern. Evidence that piped or
chained the test command now needs a reason to pass, or a plain run of the test command.
