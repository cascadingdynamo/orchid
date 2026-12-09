---
description: Gates are named only through GateName (src/ledger/gate-names.ts), so an unlisted name is a type error in mode lookups, gate results and gate.* event payloads, and the CLI refuses one; a self-check entry covers a Done when line when it is a light reword of its content words, never with a clause dropped or a negation flipped (#191).
topic: gate names self-check done when matching
status: active
areas: src/ledger, src/config.ts, src/hooks, src/cli
---
# 2026-12-08: Typed gate names, and reworded self-checks

Issue #191, follow-ups from the review of #103 rules 4 to 9.

**Gate names.** The coverage test was a regex over the source, so a gate named through a
variable, or in a call shape the regex didn't list, slipped past. Now `GATE_NAMES` is the list and
`GateName` its type. The gate table (`GATES`) is keyed by it, so a gate without a row, or a row
without a gate, is a type error. `gateMode`, `effectiveMode`, `streamMode`, the gate results
(`GateResult.gate` and the self-check, spec, review and ratchet gates) and the payload of every
`gate.would_block`, `gate.blocked` and `gate.forced` event (`Ledger.logEvent`) take a `GateName`.
A name held in a plain string is refused too. Names from outside are checked at the edge:
`orchid gates set` refuses one that is no gate instead of storing a setting nothing reads. The
gates report still lists names from a project's config or old events that are no gate, with only
their own setting. A test pins the type errors with `@ts-expect-error`, so `npm run typecheck`
fails if they stop being errors.

**Self-check matching.** A self-check entry covers a Done when line when it holds the whole line,
as before, or rewords it a little. Rewording is now judged on the line's content words: small words
(the, a, and, of...) are dropped, `/`, `-` and dashes split words, and endings come off (-s, -es, -ed, -ing,
a doubled consonant, a final e). This keeps the check from refusing an honest reword. Under the owner-interaction
principle (#285) the friendlier match must not let a weaker claim through, so:

- A line of one or two content words must be in the entry as written.
- A line of three needs all three; a longer one may miss one content word in four. The old rule
  allowed a third of all words, small ones included, so dropping a whole clause could pass.
- A line with a negation (not, no, never, without, doesn't...) needs an entry with one, and the
  other way round. Under the old rule "deletes an unmerged branch" covered "never deletes an
  unmerged branch".
