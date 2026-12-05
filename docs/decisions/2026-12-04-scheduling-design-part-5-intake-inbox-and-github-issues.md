---
description: Scheduling design, part 5: intake inbox and GitHub issues. Inbox.
topic: scheduling design intake inbox github
status: active
---
# 2026-12-04: Scheduling design, part 5: intake inbox and GitHub issues

- **Inbox.** Agent-filed tasks land in `inbox` (part 3). New here: a likely duplicate (word
  overlap with an open task's title) is flagged on the command line and as an
  `inbox.duplicate` event, for the Discord card; `orchid task merge <id> --into <other>` and
  `orchid task drop <id>` for the owner.
- **Follow-up cap** (`followUpCap`, default 3, the doc's default). A task an agent files while
  working on task F (`ORCHID_TASK_ID`) records `parent = F`. When F has that many open
  children, F is blocked and a question asks the owner to review. The children still land in
  the inbox. Promotion rules (auto-promote, for example critical from CI) are not built; only
  the owner promotes.
- **GitHub issues** (`github: {repo, label: "orchid", syncMinutes: 5}`), off unless `repo` is
  set. Only issues with the label sync, which was the doc's recommended default. Behind an
  `IssueSource` interface with a `gh api` adapter (uses gh's login, so Orchid stores no
  token) and an in-memory fake.
  - An issue becomes an inbox task `GH-<n>`; labels `lane:*` and `severity:*` set lane and
    severity; the milestone is copied.
  - The `orchid:queued` label (added by you, or by `orchid task promote`) moves it to planned.
  - A closed issue finishes the task (`completed`, for example from a merged PR with
    "Closes #n") or drops it (`not_planned`). This bypasses the done gate, because the owner
    closed the issue.
  - Write-back: an `orchid:running` or `orchid:blocked` label and one comment per status
    change (running, verifying, blocked, done).
  - Promoting an agent-filed item files it as an issue, already labelled queued.
  - `orchid issues sync` runs one pass; the daemon runs one every `syncMinutes`.
- Not built yet: milestones and epics (`orchid plan sync`), lookahead planning streams.
