---
description: Read before changing how a library dependency is approved, or the dependency gate. One owner answer per package (a question about dependency:<name>) is read at ready from the plan's ## Dependencies and at done from the manifests; no shell parsing.
topic: dependency approval library package manifest question owner gate
areas: src/checks/dependencies.ts, src/ledger/review.ts, src/ledger/gates.ts, src/orchestrator/prompt.ts
status: active
---
# 2026-12-13: A new library dependency needs the owner's yes, asked once per package

Issue #641. In both v0.6.3 gate runs the worker avoided dependencies and wrote its own Markdown
parser, which took six review rounds; a maintained library got it right at once. Whether to add a
dependency (supply chain, licence, install size, upkeep) belongs to the owner. The owner set the
limits on 2026-12-13: no new orchestration or review subsystem, no shell-grammar modelling (install
commands are not parsed), build on the questions and gates that exist. Later the same day: the ask
must come early enough that no worker builds around a package still awaiting approval.

## Decision

- **The record** is an owner-answered question whose subject (`--about`) is `dependency:<package>`.
  The latest one decides: yes approves, any other answer declines, an open one is waiting. Whoever
  asked, it covers the package for the whole project, and the question store already refuses asking
  an answered subject again, so it is asked once. No new setting or table.
- **The owner's words.** The request a task serves (the relayed message, `ownerRequest`) saying
  "use X" or "using X" approves X for that task with no question. "No dependencies" approves nothing,
  so any package is refused. Agent text never counts: only the owner's relayed message or answer.
- **At planning** the orchestrator's prompt says to list a package under the plan's
  `## Dependencies` and ask, naming the library, version range, licence, maintenance status, the cost
  of writing it by hand, and a recommendation. The ready gate refuses (gate `dependency`) a plan
  naming a package without the owner's yes, as it does for planned regressions, so the task isn't
  offered to a worker until the owner answers.
- **At done** the review gates compare the dependency names each changed manifest declares at HEAD
  with the merge base, and refuse a new one without the owner's yes, naming the package with the
  ask command; "don't write it by hand to get around this". Formats, names only: package.json
  (dependencies, devDependencies, optionalDependencies, peerDependencies), requirements*.txt,
  pyproject.toml (PEP 621 dependencies and optional-dependencies, PEP 735 dependency-groups, Poetry
  tables), Cargo.toml ([*dependencies], [dependencies.<name>], target tables), go.mod (require).
  A manifest git can't read, or that no longer parses, is a finding too, never a pass.
- `dependency` blocks by default (BLOCK_BY_DEFAULT), with delete, selfcheck and close_verify:
  past it only the owner's answer counts, not an agent's reason. A project can turn it down.

## Consequences

- The TOML readers read the usual one-key-per-line and string-array shapes, not all of TOML.
- A package added through a manifest Orchid doesn't read (Gemfile, pom.xml, ...) is not caught;
  the prompt rule still asks for it.
- A dependency added without a manifest change (vendored code) is not caught.
