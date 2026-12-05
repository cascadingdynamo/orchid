---
description: How we build here. Small modules, clear interfaces, extension points, and comments that say why. Read before adding a module or an interface.
areas: all
---
# How we build here

## Small modules
One job per module. When a file starts doing two things, split it before adding a third.

## Clear interfaces
An area exposes what others may use through one entry file (index.ts, __init__.py, mod.rs).
Other areas import that entry, never its internal files, so the area can change inside freely.

## Extension points
When the same kind of change keeps coming (a new format, a new provider, a new command), make
it a registry or an interface others plug into. Each new interface gets a short decision note
in docs/decisions/ saying why it exists and how to extend it.

## Make the next change easier
Before a feature, ask what would make this kind of change easier next time. If the answer is
a foundation (an interface, a registry, a split), do it first as its own task. Reuse before
writing: search the code for what exists, and extend it rather than copy it. A third copy of
a pattern means it is time to extract it.

## Comments say why
A comment explains why the code is this way: a constraint, a trade-off, a surprise. It never
says what the code does (the code says that) or when it changed (history goes in commit
messages and decision notes). No commented-out code, and every TODO links an issue. When you
change code, check the comment above it still holds.

## Decisions
One decision per file in docs/decisions/, with a one-line description, so each is read alone.

<!-- orchid:verified 2026-12-05 -->
