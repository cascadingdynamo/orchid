---
description: Read before changing dependency question identity or the check of the commit that lands.
topic: dependency approval questions landing package manifests
areas: src/ledger/dependency-question.ts, src/ledger/questions.ts, src/ledger/review.ts, src/streams/pre-merge.ts
status: active
---
# 2026-12-16 — Show the decision and check the commit that lands

Review of #641 found that any question could carry a hidden package subject, and the branch could
change after done. A yes to removing a library could have allowed an addition.

- A dependency decision is a confirmation starting with “Add the dependency X?” matching its
  subject. Orchid names X and the project scope at the start of the visible question. The open
  card stays fixed across askers. One owner answer settles that package, regardless of wording.
- A direct “Use X.” in the owner's request can stand in for a question. A decline takes precedence.
  A no-dependencies brief rules out additions. Ambiguous wording leaves the decision to the owner.
- Use `pypi:` before Python names in plans and questions. Python normalizes punctuation and case.
  Use `cargo:` for Rust and `go:` for Go. Unqualified questions cover npm only. A matching
  package name at another registry needs its own answer.
  npm and Cargo aliases use the package they install so retargeting an alias needs a new decision.
- The PR and local landing checks share the diff against the verified base. Both check changed
  manifests at the commit that would land, even when all tasks are done. A version change or
  removal alone still needs no approval.
