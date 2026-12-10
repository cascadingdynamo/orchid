---
description: Read before adding a committed generated list or changing how generated files are handled on a merge. A list with one line per record file is never committed (the decisions index is derived by `orchid decisions list`), and a merge whose conflicts are all in declared generated paths is rebuilt with their command (`orchid stream regenerate`), never resolved by hand (#329, #339 P8).
topic: generated files committed where parallel changes collide decision index dist regenerate merge conflict
status: active
areas: src/streams, src/docs, src/cli, src/config.ts
---
# 2026-12-09: Generated files never collide by hand

The bug class: a generated file committed where parallel changes collide. Two pull requests
that each add a record, or each change sources, both change the same generated lines, so they
conflict in text nobody wrote. Resolving that by hand risks output that matches neither side.

## The decisions index is not committed (#329)

`docs/decisions/README.md` held a generated list of every decision, so any two pull requests
that each added one conflicted there. Of #329's two foundations, not committing the list needs
less: nothing new is stored, `docs check` has one generator fewer, and the readers already read
the files (`orchid docs find`, the area guidance a worker gets). People get the same list from
`orchid decisions list`, and the folder listing is already in date order. One file per index
entry would have kept a second copy of each decision's line to keep in step, for no reader.
A `merge=union` rule was set aside: GitHub's mergeability check ignores merge drivers.

Guard: test/docs/generated-collide.test.ts copies Orchid's own docs, adds a decision and a guide
doc, and requires every committed generated section to stay up to date.

## dist/ conflicts are rebuilt (#339 P8)

dist/ stays committed until v1 (owner, 2026-12-09). Orchid runs no merge of main itself: agents
do, in their worktree, and `afterMerged` gives them the task. So the hook is a command the agent
runs when its merge stops: `orchid stream regenerate`. It acts only on a merge in progress
(MERGE_HEAD) whose conflicted paths are all in the config's `generated` paths and none a
submodule link. It removes each conflicted file (never through a link), runs the declared
command through the job queue (in the agent's sandbox, as `orchid run` does: an agent can edit
the script, so the daemon never runs it), and stages what changed under those paths, so a file
the command did not make again is staged as deleted, never as either side's old copy. Its git is
only the subcommands checked for agents' places (ls-files, rev-parse, status, add); a failed
command stages nothing and the conflict stays in the index. Anything else leaves the merge
untouched for the agent.

`generated` is an owner key (OWNER_CONFIG_KEYS): naming sources there would have a merge drop
main's side of a source conflict while the rebuilt files still match, so CI stays green. A branch
that changes it waits for the owner. CI's "dist/ matches src/" check verifies
the result; required checks still run on the final commit. `merge.regenerated` events count how
often it happens.

No adopt or config fact named a project's build command before this (`jobKinds.build.patterns`
only classifies commands), so `generated` is a new config key with no default: a project that
declares nothing gets the old behaviour.

Guard: test/streams/generated.test.ts, table-driven over which conflicts are regenerate-only,
and real merges in a stream worktree inside the agent area (rebuilt, mixed, failed build, a file
not made again, modify/delete, a submodule link, a cherry-pick, an add that leaves a path
unmerged); test/streams/merge-protected.test.ts holds a branch that changes `generated`.
