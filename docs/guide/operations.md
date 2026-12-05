# Running a project day to day

<!-- orchid:description Scheduled jobs, sandboxed streams, skill management, archiving instead of deleting, recall, and decisions as data. -->

What Orchid does between tasks: jobs at set times, where stream commands run, which skills
agents have, what happens to files nobody needs, and how agents find what was already decided.
The reasons are in [the decisions](../decisions/README.md).

## Scheduled jobs

Say when in plain words, and what to do:

```sh
orchid schedule add "every friday at 5pm" summary
orchid schedule add "every night" sweep
orchid schedule add "weekdays at 9:30" "triage the inbox and report what needs me" --size small
orchid schedule try "every monday and thursday at 8am"   # how Orchid reads it, and the next three runs
orchid schedule                                          # the jobs and when each runs next
```

Orchid reads the times in code, so the same words always mean the same times: "every night"
(02:00), "every morning" (08:00), "weekdays", "weekends", day names, "at 5pm", "at noon",
"every 6 hours", "hourly". Times are in `timeZone` from orchid.config.json (an IANA name such as
`Europe/Berlin`), or the machine's. A job missed while Orchid was down runs once when it is back.

- `sweep` runs the health sweep; `summary` posts what happened since the last summary to #alerts
  (tasks finished, runs, questions, warnings gone past, held jobs). Both run in Orchid and use
  no Claude usage.
- Anything else is sent to the orchestrator as a message, so it uses Claude.

### Usage

A job that uses Claude checks usage an hour before it is due, and again when it is due. When
usage is tight, Orchid asks in Discord: run anyway, wait for the reset, or skip. Nothing runs
until you answer. You set how a job weighs against streams:

- `--priority high` asks only at the usage limit; `normal` (default) when usage is behind pace;
  `low` also when a window is past 60%.
- `--size small|medium|large|extra-large` nudges that: a large job asks past 60% of a window,
  an extra-large one past 40% (and even at high priority when usage is behind pace), a small
  normal one only at the limit.

Orchid labels and relabels a repeating job's size from its runs, whoever set it, and notes
each change in #alerts. It measures each run first by the share of your plan's usage limit it
used (the rise in the busiest window over the hour after it ran), so sizes are relative to your
plan, and by the tokens the orchestrator processed when there is no share to go by. Going up is
easy: one run clearly over the current size. Going down needs more: the last five runs all at
least a size under it. Other work shares that hour, so the figures are rough: they are not
shown, and never used to skip a job. Skipped and deferred runs are logged and appear in the
summary.

## Sandboxed streams

A stream's shell commands can run in a Docker container or on an SSH host instead of on this
machine. The agent, its edits and Orchid stay here; only commands move.

```json
{
  "sandboxes": {
    "box": { "kind": "docker", "image": "node:22", "network": "none" },
    "lab": { "kind": "ssh", "host": "build@lab.local", "path": "/srv/myapp" }
  },
  "sandbox": "box"
}
```

`sandbox` is the default for every stream; `orchid sandbox set <stream> lab|off|default` changes
one. Docker runs each command in a fresh `docker run --rm` with the worktree and repository
mounted at the same paths. SSH copies the worktree to `path` with rsync before the command and
copies results back after, never with `--delete`; git commands stay local. `orchid` commands
always run here, and `orchid run` runs its command in the sandbox and keeps the result as
evidence. `orchid sandbox show <name> <command>` prints the command Orchid would run.

## Skills

Agents may write skills for this project's know-how, never general method, and never in
place of an installed skill such as Superpowers.

- A skill is named `orchid-<name>`. An agent drafts it in `.orchid/skills/drafts/<name>/SKILL.md`
  and runs `orchid skill propose <name> --extends <skill>` (or `--none-fits "why"` for a new
  one). You approve it on Discord; only then is it added to `.claude/skills/`. Writing into
  `.claude/skills/` directly is refused.
- A project keeps at most `skills.cap` (default 10) of its own skills. Past that, merge
  (`orchid skill merge <from> <into>`) or retire one first.
- `orchid skills --usage` lists every skill with its source and how often agents used it. A
  skill you type as `/name` yourself is not counted (Claude Code does not run hooks for it).
- A project skill or plugin nobody used for `skills.retireAfterDays` (default 30) gets one
  question: retire it?
- `orchid skill retire <name> --reason "..."` asks first. Approved, a project skill's folder and
  its residue move to the archive; a plugin is turned off for the project (`enabledPlugins`),
  its own files untouched. Residue is what the skill left: its usual output folders (such as
  docs/superpowers/), files agents wrote while using it, and settings that name it. Mentions
  in docs become a cleanup task. `orchid skill residue <name>` shows it without asking.
- `orchid skill disable|enable <name>` turns one skill off or on for the project
  (`skillOverrides` in `.claude/settings.local.json`). Claude Code does not let one plugin
  skill be turned off on its own; turn its plugin off instead.

## Archive, never delete

Orchid deletes nothing. Files that should go move to `.archive/<date>/<their path>`, with a line
in that folder's `ARCHIVED.md` saying why and who asked. An agent asks with
`orchid archive <paths> --reason "..."`; the files move when you approve on Discord. Your own
`orchid archive <paths> --reason "..." --now` moves them at once. An agent's `rm` or `git rm` of
a tracked file is refused with that command instead (the `delete` gate, which blocks unless the
project sets it otherwise). Untracked scratch files are not affected. To restore a file, move
it back.

## Recall

`orchid recall <topic>` answers "what do we already know about this?" in a few short lines,
each with where to read more:

```text
[decision] docs/decisions/2026-12-01-retries.md (2026-12-01): Job retries: Failed jobs retry three times with backoff.
  more: orchid docs find "Job retries"
[answer] #12 (2026-12-03): Should retries back off exponentially?: answer: yes, cap at five minutes
  more: orchid recall --show answer:#12
```

It searches tasks and their specs, your answers to questions, the reasons agents gave to go past
warnings, runs, checkpoints, stream notes, and the active decisions (superseded ones are left
out). `--source answer,decision` narrows it; `--show <source:ref>` prints one entry in full.

## Decisions as data

Each decision's frontmatter has `topic` (what question it settles, shared by decisions on the
same question), `status` (`active` or `superseded`) and, for a merged one, `supersedes`.

- `orchid docs check` flags a decision without a topic, and any two active decisions on the
  same topic.
- `orchid decisions check` also lists pairs with much the same text (no AI call; word overlap).
- An agent reads only the pair (`orchid decisions pair <a> <b>`) and judges it: distinct
  (`orchid decisions distinct <a> <b>`, so it stops being flagged), or the same or in conflict,
  in which case it drafts one merged decision and runs `orchid decisions merge <a> <b> --draft
  <file>`. Once you approve, the draft becomes the decision and the old ones are marked
  superseded and moved to the archive.
- `orchid adr add` first looks for active decisions the new one may repeat or contradict. An
  agent must merge, or give `--reason`.
