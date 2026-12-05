---
description: Jobs at plain-English times, read in code; jobs that use Claude check usage first and relabel their size from runs.
topic: scheduled jobs
status: active
areas: operations
---
# 2026-12-05: Scheduled jobs in plain English

From the Hermes Agent comparison; approved by Marc. Times are parsed in code (no model call), so the same words always mean the same times, in `timeZone` or the machine's. Jobs live in the ledger, so the orchestrator can add one when the owner asks on Discord. The built-in `sweep` and `summary` run in Orchid and use no Claude; anything else is a message to the orchestrator.

Usage: Marc asked for warnings when a job may not have enough usage, and was wary of learned costs ("that takes a lot of data to be decently trustworthy"). An hour ahead was not enough (Marc: 90% used on Friday with the reset on Sunday means a Saturday job may not run), so Orchid forecasts each job's due time in every limit window (5-hour, weekly, per-model weekly) from the burn rate, earlier jobs and the job's size, and warns as soon as one looks at risk, once per job per reset and again only if it worsens: run anyway, reserve usage (streams slow down), move it after the reset, or skip. A last check runs at due time; nothing auto-skips. A full 5-hour window starts as a seventh of the week (Marc's observation: about one session a day) and the ratio is then measured from the readings, since Anthropic can change it; it translates sizes between windows. Priority against streams is the owner's (high, normal, low). Sizes are small, medium, large and extra large; Orchid labels and relabels them from each run, measured first by the share of the plan's limit it used (Marc: relative to their plan, then token count), with tokens as the fallback, whoever set them (Marc: going up is easy, going down needs more to back it): one run over moves up, five runs under move down. Figures are not shown, being rough; every relabel is noted in #alerts, and skipped or deferred runs are logged and summarized. A missed job runs once, not once per missed time.
