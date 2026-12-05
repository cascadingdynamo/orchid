# Commands

Every `orchid` command, generated from the CLI by `orchid docs gen`. Run `orchid <command> --help` for its options.

<!-- orchid:generated commands -->
<!-- /orchid:generated -->

## Examples


```sh
orchid status [--all] [--json] [--no-reconcile]
orchid reconcile
orchid agent register --role worker --task T1 --worktree ../wt-a --branch feat/a [--pid N]
orchid agent update <id> --status done --summary "merged"
orchid task add T1 "Build the parser" --ref "Phase 2" [--lane fix] [--severity critical] [--area src/parser]
orchid task promote T1     # owner: inbox -> planned (files a GitHub issue if github is set)
orchid task ready T1       # planned -> ready: checks .orchid/plans/T1.md
orchid task done T1        # verifying -> done: needs a passing orchid run on the head commit
orchid task drop|merge|priority ...
orchid run test --task T1 -- npm test    # through the machine-wide queue, recorded as evidence
orchid run --queue
orchid next                # what to work on: continue a stream, open one, or wait
orchid stream open parser --lane feature --task T1 --owns "src/parser/**" --branch feat/parser --worktree ../wt-parser
orchid stream list|update|note ...
orchid issues sync         # GitHub both ways: issues in, tasks, phases and progress out (also: orchid github sync)
orchid github doctor       # what the gh login may do, and which parts of the sync will run
orchid roadmap render --write   # ROADMAP.md as a view of the milestones and issues
orchid adr add "Use SQLite" --decision "..." --context "..." --task T1
orchid question ask "Merge?" --options yes,no
orchid question answer 1 yes
orchid checkpoint --note "..." --decision "..." --next "..."
orchid prompt          # what a fresh orchestrator would be told
orchid hook <name>     # called by Claude Code, reads the payload on stdin
orchid bug add|list|show|lesson|wontfix|report   # bugs by class, counted on recurrence
orchid catalog [--stream S] [--query words]     # what already exists, before writing your own
orchid reuse justify <file> --checked A,B --reason "..."
orchid check [--task T1] [--base main] [--presets]  # patterns, boundaries, copied code
```
