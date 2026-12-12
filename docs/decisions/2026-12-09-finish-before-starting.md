---
description: Read before changing what slows new streams for unmerged work (src/streams/pressure.ts), canOpen, orchid next's order, the account claim's finishing floor, or the wait kinds the land pass records. Integration pressure counts only Orchid's own actionable waits, is relative to the project's own landings, holds back only overlapping or dependent work, and is never fix-only mode.
topic: finish before starting integration pressure backlog unmerged PRs wait reasons CI capacity overlap finishing floor
areas: src/streams/pressure.ts, src/streams/next.ts, src/streams/account.ts, src/streams/land.ts, src/streams/merge.ts
status: active
---
# 2026-12-09: Finish before starting: integration pressure slows only the new work that worsens it

Issue #319, with the owner's approval and clarifications 1–7 on it. Orchid could open new streams
at full speed while its own finished PRs sat waiting for fixes: a finished stream holds no slot,
so nothing tied new starts to how much unmerged work was piling up.

**Decision.**

- **Wait reasons are one structured type.** `mergeStreamPr` writes every reason once, as a
  `Wait { kind, text }`; `problems` stays as the texts. CI waits are split: failed, running, and
  waiting for a runner (queued or not reported yet), in one function (`ciWait`). The land pass
  records each PR's kinds, since when, and the files it changes (once per head) in
  `land.wait:<stream>`; a merge clears it. Only `src/streams/pressure.ts` reads that record.
  Bug class ended: a wait reason that exists only as free text, which no consumer can tell apart.
- **Only actionable internal waits count** (clarification 1). Changes requested, open findings,
  failed CI, a PR behind its branch, and fix rounds under way are stuck. Waits on CI capacity, a
  running check, the blind review or the owner are shown but never slow new starts by themselves.
  One longer than the project's own 90th-percentile time to land counts as risk. Other people's
  PRs are never read (scenario 2). Guard: a test fails if anything but pressure.ts reads the record.
- **Relative to the project's own history** (clarification 5). The norm is landing rate times
  median time to land over the last 20 landings (Little's law), from `stream.pr_opened` and
  `stream.pr_merged`. With fewer than 3 landings it is half `maxStreams`, at least 1, and no
  external wait counts as prolonged. That calibration was the agent's choice, not the owner's:
  the owner hasn't replied on it (#319).
- **A separate input, not fix-only** (clarification 3). `canOpen` and `orchid next` take the
  pressure reading. `blockedBy` holds a task, in any lane, that changes files a stuck PR changes
  or works in, or depends on a task in one; independent work stays eligible (clarification 4), and
  critical work keeps its exception. Pressure never reads or sets `fixOnly`. Bug class ended: a
  new stream that piles onto stuck work because its lane exempts it.
- **Proportionate response.** The overlap check applies while any PR is stuck, which holds only
  overlapping work. When more are stuck than the norm, a slot is kept for each fix round they
  need, and `orchid next` continues streams with an open PR first (without pressure its order is
  taskOrder's alone). Critical work skips the floor, locally and on the account.
- **Cross-project** (clarification 2). The claim gains `finishing` (the fix-round floor). Its
  `wanting` counts only work that `blockedBy` lets through, and its place in the line is scaled
  by norm / stuck (`scale`). `accountAllows` subtracts every project's floor from the free slots, so freed
  slots flow to other projects through the existing line, and come back as the project lands. The
  floor is bounded twice: the claim keeps at most `maxStreams − open`, and `accountAllows` keeps
  at most the project's fair share less what it runs, so one backlog can't starve the account.
  That fair share is the configured one: pressure is applied once, to the line, and never cuts
  the floor a second time (#434).
- **Records age out.** The land pass rewrites each record every pass (`LAND_PASS_MS`, which the
  daemon's landing timer uses too). One not refreshed for 3 passes is ignored, and a closed PR's
  record is cleared, so a wait no pass watches never holds work. Age is counted in the daemon's
  completed passes (`landPassDone`, whatever the pass did), never in wall-clock time, so a slow
  pass, a daemon that was down or a machine that slept drops no stuck PR (#434).
- **Real conflicts between Orchid's PRs** (#429). File overlap is the cheap filter, and git
  decides: at the end of the land pass, `checkConflicts` (src/streams/conflicts.ts) runs
  `merge-tree --write-tree` through gate-read, under its budget, only for pairs of Orchid's open
  PR heads whose changed files overlap outside generated output (`dist/`, node_modules,
  minified `.js`, and the owner's `generated` paths, #463, matched as `orchid stream regenerate`
  matches them, #475). A
  real conflict adds the `conflict` wait, with the conflicting paths, to the later PR. It counts
  as stuck, but it holds only work in those paths (`blockedBy` never widens it to the stream's
  folders) and is not actionable, so no fix-round slot is kept for it. Generated files never hold
  work for any stuck PR. Answers are kept in the ledger (`land.pairs`) by the sorted pair of
  heads, so each pair runs git once, a restart does not repeat it, and an answer is dropped when
  either head moves. A failed or timed-out read, or a git too old for the options (exit 129), is
  unknown: never read as clean or as a conflict, the pair keeps the overlap rule, and it is asked
  again after 2, 4, 8, then every 12 land passes. A pair is not merged while an attribute picks
  a configured merge driver for a file the merge could merge (every name merge-ort may use:
  both names of a rename, the base's name, names moved by a folder rename), read by git's
  check-attr with the merge's own `--attr-source`, or while that can't be told (logged once). A
  file both PRs change that a head's own `.gitattributes` keeps from a text merge (`binary`,
  `-merge`, a driver) is a conflict, never clean. Amended 2026-12-09 (#473, #475, #486 review): a
  driver in the owner's global config once stopped every merge in every project, declared
  `generated` paths still held work, renames hid a driver's path, and the heads' own binary
  attributes were ignored; all came from detection inputs that differed from what the real merge
  uses, so detection now reads the merge's own sources. And so that no pairing merge-ort picks can
  run the owner's program in the daemon, the merge itself passes `-c merge.<name>.driver=exit 1`
  for every configured driver: a configured driver's paths always read as conflicts in detection;
  the driver itself never runs in Orchid. The attribute check stays as the cheap test of whether
  to try. Bug classes ended: a false hold from files that merge cleanly, and
  a costly git read repeated per scheduling decision. Guards: only conflicts.ts calls the merge
  read, and only the land pass calls `checkConflicts`.
- **Review and verification unchanged** (clarification 5). Nothing here touches a gate.

**Left for later** (follow-up issues): `orchid next` naming a finishing action for a stuck PR with
no fix round under way, since finished streams have no path for a fix task yet; the dashboard
badge; and cancelling Orchid's own queued CI runs when a PR goes back for fixes, which #339 owns.
