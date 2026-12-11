---
description: Without PRs, the owner's ✅ (or their own orchid stream merge) is a yes to one commit, the one the stream's gates passed on, and the daemon merges that commit into local main itself; agents never move main, and only the daemon turns the roadmap-done Idle on or off.
topic: local merge landing owner ✅ approval no remote no forge verify without issue roadmap done idle orchid next 608 609
status: active
areas: src/streams/local-land.ts src/daemon.ts src/discord/control.ts src/streams/roadmap-done.ts src/streams/next.ts src/cli/app.ts
---
# 2026-12-11: Orchid merges into local main on the owner's yes

## Context

In a project with no remote (every new one), a finished stream could not reach main (#609). The
owner's ✅ told the orchestrator to merge, and no agent may write the main checkout, so the owner had
to run Git. What was merged by hand was then never verified (no issue, no `origin/main`), raised a
false alert for its new folders, and left `orchid next` claiming the roadmap was done from inside an
agent's command, which the owner watch put back as forged (#608).

## Decision

- **The ✅ is the authority, the daemon the hands.** The reaction stores `land.approved:<stream>`, an
  owner setting: the watch puts back one the daemon did not write, and checks run right before each
  landing. The owner's own `orchid stream merge <stream> --commit <sha>` is the same act from the
  terminal. A button an agent worded names no commit, so it merges nothing.
- **The yes is to a commit.** The done gate records the commit it judged (`stream.built:<stream>`);
  the post names it, the press carries it, and that commit is merged. A later commit needs the gate
  and a new ✅. Calling a finished task done again records nothing, since no gate runs.
- **Nothing of the agents' runs, nothing of the owner's is lost.** The merge is a fast-forward, or a
  merge commit made in the object store without a checkout. No hooks; a merge driver or a
  filter (Git LFS included) that Git config defines holds it. Uncommitted files it would change hold it, by name.
- **Protected files still ask.** The ✅ post does not show them, so their question stays. High-risk
  work does not ask twice.
- **A check that fails on main plans the task again**, as a CI regression does: the orchestrator is
  told what is wrong and has it fixed, with no question to the owner.
- **Never in a project with a forge**, unless `merge.requirePr` is false. Whether the checkout has
  CI files is no answer: the owner's branch may have none.
- **Landed work without an issue is verified** from now on, against its plan. Work that landed before
  is not asked for again.
- **`orchid next` reads only.** The daemon checks whether the roadmap is done, and waits for landed
  work's reviews and verification. Maintenance lets checkers of landed work start.

## Alternatives

- Merging with no ✅, as PRs do: nothing in the docs or config gives that yes without CI, so it would
  widen Orchid's authority.
- Letting the orchestrator merge in its own place and fetching main from there: an agent would move main.
