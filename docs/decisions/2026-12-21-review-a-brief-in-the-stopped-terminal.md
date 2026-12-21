---
description: Review a brief in the owner's terminal with Orchid stopped. Each open setup question keeps its existing authority check. The startup message and help lead to the same commands.
topic: terminal onboarding brief plan questions owner authority adoption help
areas: src/cli, src/direction/intent.ts, src/authority/applied.ts, src/setup/adopt.ts, src/daemon.ts, src/orchestrator/prompt.ts, src/supervisor/sdk.ts
status: active
---
# Review a brief in the stopped terminal

In #491 and #495 a user had to divide a brief by hand and pasted it into a window that
did not take input. Until the interactive terminal in #544, supervision says once how to
stop, answer and restart. The top-level help groups first-run and daily commands, while
each command keeps its detailed help (#559).

Use `orchid plan brief <file>` in an interactive owner terminal with Orchid stopped.
Recognize labelled purpose, release requirements and exclusions locally. Unlabelled text
stays together for review. Do not use the short recommendation field for a potentially
long brief. The owner reviews the proposed text for each open question and may replace
or skip it. Save the selected answers together through the existing question path.
A changed question or a supervisor starting during review cancels the write.
No project files are changed by this review. The usual plan application and approval
steps still decide which goals and tasks exist.

In project views, name the decision or the owner's answer instead of the process that
applied it (#554). Keep the stored actor unchanged. If adoption finds an existing
roadmap with Orchid's answer sections, preserve the whole file and point out the unused
draft (#557). Neither a marker nor the existence of a file proves who wrote the rest.

In a live terminal journey (#495), a restart after task approval left the orchestrator
with a short title. It replaced the requested `Hello, world!` with `Hello there!` before
marking the task ready. Keep the owner's release answer and exclusions in the fresh
prompt for accepted first-plan tasks still being planned under their original goal.
Quote the answers once alongside the current goal wording and task titles. The agent's
reason for a proposal carries no owner authority. The accepted work and later owner
decisions take precedence. At ready the task's own
completion criteria take over.

The same journey on a fresh install printed an SDK deprecation warning on startup.
Checked the [Agent SDK options](https://code.claude.com/docs/en/agent-sdk/typescript#options)
and [0.3.345 release notes](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.345)
on 21 December 2026. Choose the existing `argv` delivery explicitly. This keeps sandbox
settings available at launch across supported Claude Code versions. The locked SDK
0.3.336 already uses this transport. Fresh installs can select newer compatible versions.
Inline settings remain visible in process arguments to anyone able to inspect them.
Keep credentials out of inline settings. Revisit `initialize` when the minimum supported
Claude Code reaches 2.1.327 and the SDK reaches 0.3.345.
