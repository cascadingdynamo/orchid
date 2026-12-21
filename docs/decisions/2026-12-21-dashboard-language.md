---
description: Use project and task names for dashboard rows, explain badges in plain language and describe what each command does.
topic: dashboard terminology documentation usage limits questions
areas: src/dashboard-view.ts, src/dashboard-page.ts, src/owner/waiting.ts, src/owner/snapshot.ts, src/streams/usage-hold.ts
status: active
---
# Explain the dashboard in the terms of the work

In #571 a project owner saw an internal agent id where they expected the source of a
question. A blocked task's inspection command also looked like an answer.

Keep the shared decisions about what waits on the owner and what slows work. Name the
stream or task behind a question. With no related work, say Orchid. Attach each command's
explanation where the command is chosen so the page can show the right action.

The dashboard and the shared state line explain usage limits in percentages and words.
Detailed usage reports still name the configuration keys for owners changing those limits.
Keep contributor links under Developing Orchid. The dashboard guide explains the current
controls and what needs a terminal, including how to watch without starting agents.
