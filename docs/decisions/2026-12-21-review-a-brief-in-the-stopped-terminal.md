---
description: Review a brief in the owner's terminal with Orchid stopped. Each open setup question keeps its existing authority check. The startup message and help lead to the same commands.
topic: terminal onboarding brief plan questions owner authority adoption help
areas: src/cli, src/direction/intent.ts, src/authority/applied.ts, src/setup/adopt.ts, src/daemon.ts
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
