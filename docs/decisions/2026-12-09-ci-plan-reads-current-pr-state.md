---
description: Read before changing how the CI plan job learns whether a PR is a draft or labelled not ready (the plan job in ci.yml, scripts/ci-plan.ts). The plan reads the PR's current state from the API when it runs, never from the event that started the run; an unreadable state runs every job.
topic: CI plan draft ready_for_review labels event payload stale snapshot concurrency group cancel-in-progress landing candidate
areas: .github/workflows, scripts/ci-plan.ts
status: active
---
# 2026-12-09: The CI plan reads the PR's state when it runs, not from the event (#476)

On #467 the builder pushed and marked the PR ready within seconds. The push's run and the ready
run share the `ci-<ref>` concurrency group, and the survivor was the push's run, whose event
still said "draft": the head kept the light plan, and no run with every job started. The class is
a decision taken from a stale event snapshot instead of the current state.

The plan job now asks the pulls API for the PR's draft state and labels when it runs
(`pull-requests: read`), and scripts/ci-plan.ts reads only that answer. This holds whichever run
survives: the survivor was created after the runs it cancelled, so after their events, and its
plan reads the state from then on. A failed or malformed answer counts as a landing candidate,
so every job runs: costly, never wrong. The event is not a fallback, since it is the stale value.

The other option, giving `ready_for_review` and `unlabeled` runs their own concurrency group so
they are never cancelled, was not taken: it runs the head twice, still lets a push's run plan
from its own stale event, and fixes only the events listed, not the class. Guard: a test fails
if ci.yml reads `github.event.pull_request.draft`, `.labels`, `.state` or `github.event.label`,
or if the planner reads the event's draft or labels at all.
