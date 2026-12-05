---
description: Decisions carry topic and status, so duplicates and conflicts are found in code and merged with approval.
topic: decision records
status: active
areas: all
---
# 2026-12-05: Decisions as data

Marc asked for a way in code to merge duplicate decisions and find conflicts. Each decision has `topic`, `status` and, when merged, `supersedes`. Two active decisions on one topic are always flagged by the doc check; word overlap suggests likely duplicates, with no AI call. An agent reads only that pair and judges it: distinct (recorded on the newer file so it stops flagging), or merged into one drafted decision that the owner approves, after which the old ones are marked superseded and archived. `orchid adr add` warns first and needs a reason to go on. Existing decisions were given a first topic from their titles; they can be refined.
