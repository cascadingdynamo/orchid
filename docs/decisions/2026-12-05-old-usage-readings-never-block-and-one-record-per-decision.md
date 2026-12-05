---
description: Read before changing how usage readings decide the stream cap, or how orchid adr add and adr amend treat an open decision record. Old readings stop counting; a second ADR for one task or topic is refused.
topic: stale usage readings and decision record churn
status: active
---
# 2026-12-05: Old usage readings never block, and one record per decision

Two problems from the first real run.

**Usage.** Readings that tests wrote into the real account database (a refusal with no reset
time, a 5-hour reading whose reset was hours past, fixed 19:00Z times) held every new stream.
No stream could start, so no session ran to report a newer reading: the block sustained itself.
Test isolation is fixed separately ([tests never see Orchid state](2026-12-05-tests-never-see-orchid-state.md));
this makes the budget itself robust to any leftover reading.

- A reading past its reset time counts as a reset window: nothing used.
- A refusal (`rejected`) with no reset time holds new streams for 15 minutes from when it was
  taken (`LIMIT_RETRY_MS`, also the supervisor's first back-off step), then allows one probe
  session (cap 1), whose session replaces the reading. A refusal with a reset time still holds
  until that time.
- A reading older than `usage.maxReadingAgeHours`, or by default its window's length (5 hours,
  7 days; 6 hours with no known window), is ignored. A reading dated more than 5 minutes in the
  future is ignored too. Readings without a time (older Orchid) are judged by reset time alone.
- The supervisor now saves `from` (the project folder's name) with `at` on each reading. When a
  reading slows or stops streams, the reason ends with "(reading 20 minutes old, from kinetic)";
  ignored readings are listed as stale in `orchid status` and `orchid stream list`.
- Kept: a current reading at the hard limit (90% by default) still stops new streams.

Not taken: deleting old readings. Nothing is deleted automatically, and a stale reading is still
useful to show.

**Decision records.** The orchestrator filed three ADR issues for PR-only landing (#54, #57,
#72) and filed amendments as new ADRs (#47, #48 amending #41), because it had no way to change
an issue.

- `orchid adr add` refuses, for anyone, while an ADR is open for the same `--task` or the same
  topic (`--topic`, default the title, compared in lower case, words only). On the forge it reads
  open `adr` issues: the new `**Topic:**` line and the `- Task` link in the body, or the ledger's
  `adr.filed` events for older issues. Without GitHub it reads active files in docs/decisions/.
  The message names the record, the amend command and `--supersedes`. `--reason` still passes the
  softer "similar text" warning, but not this.
- `orchid adr amend <n> --text` adds a comment `**Amendment (date):** ...` to ADR issue `n`, or,
  given a decision file name, a dated line under `## Amendments` at the end of that file.
- `adr add --supersedes <n>` (repeatable) replaces a record: the new issue says `**Supersedes:**
  #n`, and the old one gets "Superseded by #m." and is closed; a superseded file gets
  `status: superseded` and `superseded-by:`, and the new file `supersedes:`.
- The orchestrator prompt and the implementer agent say: one decision record per decision; amend,
  don't re-file.

Consequence: two active decision files on one topic can no longer be added through `adr add`
without superseding; deliberate pairs are still possible by hand and `orchid decisions distinct`.
