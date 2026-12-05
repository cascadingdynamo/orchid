---
description: Feature requests become a short spec in the plan; acceptance criteria must map to changed tests.
areas: building
topic: specs features foundations large tasks
status: active
---
# 2026-12-05: Specs for features, foundations and large tasks

Marc: people ask for features; Orchid should still get a proper implementation. Approved as
the coordinator proposed it.

- **Where.** The spec lives in the task's plan file, so it travels with the task.
- **When.** Kind feature or foundation, high risk, or `intake.specFiles` (5) files or more.
  Small tasks stay light.
- **Ambiguity.** The agent records its reading under Assumed reading. A question goes to the owner
  only when another reading would change the design.
- **Enforced in code.** The spec gate checks the sections at ready; a strict task's spec needs the
  owner's approval. The acceptance gate checks every AC id appears in a test the branch adds or
  changes. Text search is crude but cheap and language-neutral; a test runner integration can come
  later.
- **Kinds.** `task.kind:<id>` already held "spike"; it now also holds feature and foundation.
