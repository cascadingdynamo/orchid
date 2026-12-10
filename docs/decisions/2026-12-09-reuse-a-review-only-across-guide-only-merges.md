---
description: Read before changing when a passed pre-merge review covers a later head (src/streams/rereview.ts). It is reused only for one clean main merge that brings user guides alone; the import graph was tried and rejected.
topic: scoped re-review reuse pre-merge review main merge documentation only coverage stale review evidence
areas: src/streams/rereview.ts, src/streams/pre-merge.ts, src/streams/blind-review.ts
status: active
---
# 2026-12-09: A passed review is reused only across a merge that brings user guides alone

Issue #339, proposal P6, on the owner's rule: earlier review evidence counts only where the
implementation, its assumptions and its behaviour are all unchanged, and where establishing that
is complicated or uncertain, a full review runs. High-risk work keeps a full review of every head.

**Decided.** A new head keeps the passed full review of its first parent only when the head is one
clean merge of the forge's base, the base changed none of the PR's files, nothing of a
before-merge area (code or docs) and no doc of an area the PR's files are in (a guide can add a
promise about the PR's code that its review never judged), no task is high-risk or strict, the review was a reviewer's (not the owner's own), and every
file the base changed is a regular file under `docs/guide/` ending in `.md`. The list and the
reason for each file left out live in one place, `READ_ONLY_DOCS` in src/streams/rereview.ts. A
reuse is recorded on the head and logged with why, and it is not a new round.

**Rejected: reuse across code changes, judged by the import graph.** The independent review of
#467 showed the reviewed code relying on changes no import shows (A4): an event name, a ledger
key, an environment variable, a program path; and changes two plain imports away. No reading of
imports makes "nothing the PR relies on changed" certain, so only changes that can't alter any
code's behaviour are reused. In the 40 main commits before this, 4 changed JS/TS files alone,
so the code case was also rare.
