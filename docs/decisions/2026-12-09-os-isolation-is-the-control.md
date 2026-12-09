---
description: Class 1 of #317 goes back to its first principle. The OS sandbox is what keeps agents from reading credentials and writing protected files; Orchid's command checks are a first filter that may only over-refuse, and they are the boundary only in restricted mode, which shrinks to a small fixed set of read-only command forms with everything else asked. Guarantees are written per mode (docs/guide/guarantees.md) and tested under the real sandboxes; v1 needs every documented guarantee of every supported mode to hold, and a finding may be labelled hardening only with a written reason naming the guarantee it does not break.
topic: OS isolation sandbox control first filter over-refuse grammar modelling irregular forms restricted mode allowlist native Windows guarantees per mode hardening label v1 criterion probe harness bubblewrap Seatbelt WSL2 class 1
status: active
areas: src/authority, src/supervisor, src/shell
---
# 2026-12-09: OS isolation is the control

## The decision

The owner decided this on [#317](https://github.com/cascadingdynamo/orchid/issues/317) on
2026-12-09. It applies to class 1 of that issue: Orchid predicting what another program will
read or write by re-implementing how that program reads its command line.

- **The OS sandbox is the control.** Agents can't read credentials or write protected places
  because the kernel refuses it (bubblewrap on Linux and WSL2, Seatbelt on macOS). It doesn't
  depend on Orchid reading the command correctly.
- **Command checks are a first filter.** In sandboxed mode, judgeBash, the PreToolUse hook and the
  read and write tables catch mistakes early and give the agent a clear reason. They may refuse
  more than the sandbox would. They never need to be complete, because the sandbox stands behind
  them. A form whose grammar is irregular, or differs by platform, is refused whole. It is not
  modelled.
- **No new grammar modelling for each external program.** A report that some program's option
  reaches a credential or a protected file is judged against the guarantee table first. If the
  sandbox already stops it in sandboxed mode, the parser isn't extended. If it matters in
  restricted mode, the fix is to take the form off restricted mode's short list of commands that
  run without asking. Modelling the program is not the fix.
- **#230 merges once its review and verification pass.** After that, each part of it is
  reassessed: does the simpler design still need it? Orchid doesn't commit to keeping all of it.
- **Restricted mode becomes small.** Restricted mode means native Windows, or
  `agentSandbox.required: false` anywhere. There, a "small, conservative" set of read-only
  operations runs without asking, written as a fixed list of command forms. "Everything else
  requires authorization". This is where the command checks are the
  boundary, so this is where they must be exact. They are exact by being short, not by modelling
  more.
- **Real sandbox gaps keep being fixed.** The protection rules come from authoritative
  configuration: the config fields Orchid reads, the files Claude Code reads, and the folders
  Orchid owns. A gap in a deny list is a defect, and it isn't put on hold.
- **The guarantees are written down per mode** in [Guarantees by mode](../guide/guarantees.md):
  sandboxed on Linux, WSL2 and macOS, restricted mode, and the daemon's own trusted operations.
  Each row says what enforces it and its known limits. Native Windows stays supported, and its
  weaker rows are stated plainly.
- **Tests run under the real sandboxes.** Each security guarantee is checked by a probe that runs
  inside the real sandbox. Restricted mode and the daemon's trusted operations get their own
  separate tests. A test of the command checks alone doesn't count as a test of a guarantee in
  sandboxed mode.
- **v1 needs every documented guarantee of every supported mode to hold**, for security,
  correctness and reliability alike. A finding that breaks none of them may be labelled
  `hardening`, which doesn't block a release. That label needs a comment on the issue naming the
  documented guarantee it doesn't break (a row of the guarantee table, or the guide section that
  states it) and why. The table has security rows only so far, so a correctness or reliability
  finding can't be labelled `hardening` until its rows are written. Real defects are never
  relabelled to shrink the backlog.
- **This amends the v1 criterion** of
  [Incremental pre-v1 releases](2026-12-08-incremental-pre-v1-releases.md), which said v1 comes
  after "every open bug issue is resolved". v1 now needs every documented guarantee to hold, and a
  bug counts as resolved when it is fixed or labelled `hardening` under the rule above.

## The evidence

A convergence assessment of all 126 bug issues was made on 2026-12-09 (subagent sweep, read
only). It also read the source of src/authority/sandbox.ts and measured #230's branch.

- Open bugs by #317 class: class 1 had 20, class 5 had 13, class 4 had 5, class 3 had 3 and
  class 2 had 2. The failed-git-read class had 2, and 3 bugs were in no class.
- Classes 2, 3, 4 and 5, and the failed-git-read class, each have a merged foundation. Each has
  had 0 to 3 issues since its foundation landed, and each new one was narrower than the last.
  Those classes are converging.
- Class 1 has no merged foundation. #230 took 31 review rounds and about 100 commits, and grew by
  about 6.2k lines of source and 7.1k lines of tests. `src/supervisor/readonly.ts` went from 197
  to 978 lines. The new `src/authority/writes.ts` has 1,102 lines and the new
  `src/shell/options.ts` has 986. Almost every round found one more program or grammar corner,
  and the rate didn't fall. Class 1 is not converging.
- The OS sandbox already exists ([#93](2026-12-05-agents-run-in-the-operating-system-sandbox.md),
  2026-12-05). It is required by default. It denies reads of the credential folders and writes
  to the protected places. src/authority/sandbox.ts already says the command checks "are no
  longer the boundary".
- #230's probe harness ran without the sandbox. So its "reads the key" findings show the command
  checks can be bypassed. They don't show a credential is readable in sandboxed mode.
- Most issues found after #230 are of the same kind: #342 (csplit builds a protected name),
  #365 and #376 (allowed interpreters compute names Orchid can't see), #378 (option tables that
  fail open), and the text side of #380 (case variants of `.git`). No reading of the command line
  can close #365 and #376, because the file name is computed inside the program.

## What changes

- **The parser's role.** In sandboxed mode the command checks give early, clear refusals. They
  may only refuse more than the sandbox would, never less. A command form whose meaning Orchid
  can't settle with a short rule is refused whole. Examples: a valued option bundled with flags
  after it, or an option whose position changes its meaning on some platform. The agent gets a
  plain alternative. A refused unusual form costs a retry. Modelling it costs another review
  round, and another after that.
- **Where exactness lives.** Exactness matters in two places. The first is restricted mode's
  short list of commands that run without asking. The second is Claude Code's file tools (Read,
  Grep, Glob, Write, Edit), which no OS sandbox covers in any mode. Both are kept small enough to check against every row
  of the guarantee table.
- **Reports.** A report of a new grammar corner in sandboxed mode is checked against the
  guarantee table. If the sandbox stops it, it is either hardening, with the written reason, or
  a smaller rule that refuses the whole form. If the sandbox doesn't stop it, it is a sandbox
  coverage defect and is fixed in the sandbox plan. Parser extension work for class 1 (#342,
  #376, #378, the text side of #380) is on hold until this design lands. Deny-list gaps such as
  #343 and #327 go ahead.
- **What this does not change.** The destructive-command checks, the landing hold for protected
  files on a branch, the check after an edit, and the daemon's hardened git all stay as they are.
  Each guards something the sandbox doesn't: losing work, what lands on main, and what the
  daemon runs as the owner.

## Why not keep modelling

Each external program has its own grammar, and the grammar differs between versions and
platforms: GNU, BSD, busybox, Git Bash. A model that is right today goes wrong when a program
adds an option. The model also can't see names a program computes at run time (interpreters,
`--files0-from`, name-building writers). The kernel judges what the program does, not how its
command line reads. On macOS, Seatbelt checks the path the program actually opens. On Linux and
WSL2, bubblewrap hides denied paths with mounts made when the sandbox starts, so a denied path
created or replaced after that isn't hidden
([#328](https://github.com/cascadingdynamo/orchid/issues/328)). That gap is a deny-list defect, fixed
in the sandbox plan, not by modelling programs.

## Not decided here

- The exact command forms on restricted mode's list. That is the restricted-mode allowlist
  redesign, a follow-up issue.
- Which parts of #230 are deleted. That is decided after it merges, in the reassessment issue.
- The parent-folder versus rebuild choice for #328. That decision is still the owner's.
