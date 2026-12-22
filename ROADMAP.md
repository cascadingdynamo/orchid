# Orchid roadmap

<!-- orchid:purpose (set with orchid purpose set; Orchid keeps this section) -->
**Purpose:** Help an owner turn a brief into independently verified software with a long-running Claude Code team that keeps the owner's intent across sessions, interruptions and crashes.

**Test:** Can the team resume work, run independent tasks in isolation, respect the owner's decisions and usage budget, and show what landed without constant supervision?
<!-- /orchid:purpose -->

This is the current plan. Update an agreement in place. Keep its history in
[decision records](docs/decisions/) and shipped changes in the [changelog](CHANGELOG.md).
A phase groups related tasks. A task waits only for its dependencies. Independent work can
run in parallel, and verified fixes can ship whenever they land on main.

**Current release.** [v0.7.0](https://github.com/cascadingdynamo/orchid/releases/tag/v0.7.0)
brings [terminal onboarding and usability](https://github.com/cascadingdynamo/orchid/milestone/14)
together with [planning and continuity](https://github.com/cascadingdynamo/orchid/milestone/11).
See the [release notes](CHANGELOG.md) for setup, changes and limitations.

<!-- orchid:release -->
**Release v0.7.0**

- Done #495 — fc8ea7645d222aaa29de8bf38aa0855231e2a198
- Done #491 — fc8ea7645d222aaa29de8bf38aa0855231e2a198
- Done #542 — f9ada9148f26f096655115327a3108c173a4091d
- Done #551 — 28c34ee10580a10acd2efbee7f89dd9b6baeee04
- Done #554 — fc8ea7645d222aaa29de8bf38aa0855231e2a198
- Done #557 — fc8ea7645d222aaa29de8bf38aa0855231e2a198
- Done #558 — 28313322460e487668ac48be6f291654ec204009
- Done #559 — fc8ea7645d222aaa29de8bf38aa0855231e2a198
- Done #560 — 62876648bdc9b8d81c6953506fa011d11e8f9153
- Done #561 — f9ada9148f26f096655115327a3108c173a4091d
- Done #569 — 28c34ee10580a10acd2efbee7f89dd9b6baeee04
- Done #570 — 28c34ee10580a10acd2efbee7f89dd9b6baeee04
- Done #571 — 28313322460e487668ac48be6f291654ec204009
- Done #665 — 1d84eefd35d2765cf6bc0cd47f5ae51c55bf4feb
- Done #422 — 52f1c1894faec13f6e3fd9beeed6b3daf3595c9b
- Done #423 — 06f0269d018604613a3a8be70a59cb505fb5fb48
- Done #424 — 5a95fb77398b9f11cf79b937b94910c2561f3e9d
<!-- /orchid:release -->

**What follows.** The interactive terminal [#544](https://github.com/cascadingdynamo/orchid/issues/544)
belongs to [v0.8.0](https://github.com/cascadingdynamo/orchid/milestone/15).
The [bounded evaluation](https://github.com/cascadingdynamo/orchid/issues/107#issuecomment-7681669113)
takes priority over further discretionary development. Its results inform what remains
necessary for v1. Bug and security fixes continue throughout.

**v1.0.0 requires the owner's approval.** Finish the roadmap, meet the documented
security, correctness and reliability guarantees in every supported mode, and resolve
every known defect. A finding qualifies as `hardening` only with an issue comment naming
the [guarantee](docs/guide/guarantees.md) or guide section it leaves intact and explaining
why. Until the correctness and reliability rows are written, findings in those areas
remain defects. Reopen a hardening item as a defect if it breaks a guarantee. See the
[release decision](docs/decisions/2026-12-08-incremental-pre-v1-releases.md).

**Stabilization.** Group recurring problems by cause, boundary and impact under
[#317](https://github.com/cascadingdynamo/orchid/issues/317). Fix the common cause first.
Keep review and verification in place for every patch. Use the [OS isolation decision](docs/decisions/2026-12-09-os-isolation-is-the-control.md)
for sandboxed commands and test restricted mode and daemon operations separately.

| Area | Remaining work and decisions |
| --- | --- |
| Protected paths | Resolve #326, #327, #289, #290, #291 and #198. Confirm the documented limits with the owner for #337 and #280. Keep the parser extensions in #342, #376, #378 and the text part of #380 on hold pending the design. |
| Sandbox controls | Resolve #298, #321 and #316. Decide how to protect newly created files in #328. |
| Worker sessions | Resolve #272, #330 and #281 with the trusted settings decision in #186. |
| File sharing | Agree on the handling of unreadable PDFs in #297 before completing #325 and the scanner work in #330. |
| Host and CI differences | Resolve #218, #336 and #435. Confirm the fixes for #314, #229 and #302 independently. |

**After the roadmap.** Build the Markdown link checker in [#133](https://github.com/cascadingdynamo/orchid/issues/133)
to demonstrate [architectural completeness](docs/decisions/2026-12-07-architectural-completeness.md).
Keep fixing bugs and security problems. Require evidence for reliability or maintainability
work and research or a measured shortcoming for architectural changes. Defer new features
by default under the [maintenance policy](docs/decisions/2026-12-07-after-the-roadmap.md).

**Unscheduled ideas.** Wait for the owner to schedule outside audits (#84), tuning job
sizes and forecasts from real runs (#14), further real-machine and forge trials (#9, #25,
#26, #29), splitting modules where review shows mixed responsibilities (#28), refining
decision topics (#13), counting typed skills (#11) and adding ecosystems (#254). Other
forges, model providers and chat interfaces remain possibilities.

## E. Trust

### Per-worker sandboxes and socket identity (#106)

Give each worker its own session and writable clone. Keep the work in #318 and #309
covered and verify the result in a real project after the relevant isolation fixes.

Done when OS-level tests show each worker can write only its own clone, calls on a worker socket always act as that worker, and the old cross-clone path check is gone.

### Trusted worker settings (#186)

Agree with the owner how the supervisor supplies session settings independently of files under worker control, including the treatment of project MCP settings.

Done when a worker's own edits cannot determine the trusted settings for its next session and the cases in #186 have regression tests.

## F. Owner features

### Measure Orchid as a harness (#107)

Use a medium-sized project spanning multiple sessions. Agree on the questions, configurations,
tasks, objective checks and usage budget with the owner before starting. Compare the same
work under Claude Code and Orchid. The #133 run can be one comparison if it fits the
approved design. Keep the [evaluation bounded](docs/decisions/2026-12-09-a-bounded-evaluation-before-v1.md)
and preserve every authority and verification boundary. Use the results as evidence
when deciding what to keep.

Done when the published results cover deliverable quality, requirements fidelity, usage, elapsed time, interventions, refusals, regressions, review convergence, rework, recovery and continuity. Give a written recommendation for v1 and wait for the owner to schedule any work it suggests.

### Dashboard access to Discord actions (#179)

Build on the controls in #167.

Done when the owner can read questions in full, reply, exchange files and use chat from the dashboard through the same authorized actions as Discord.

## G. Look and dashboard

### Working hours and Maintenance (#415) ✅

[Shipped in v0.6.0](https://github.com/cascadingdynamo/orchid/pull/426). Scheduled Idle
stops new development outside working hours. The owner can resume until the next window.
Routine transitions are quiet. Optional landing keeps all checks and approvals. Maintenance
allows reproduced bugs and security fixes. See [working hours and Maintenance](docs/decisions/2026-12-09-working-hours-and-maintenance.md).

### Working-hours follow-ups (#432)

Done when broken configuration cannot prevent recovery, bug labels agree across the relevant views and the tab title identifies Idle.

### Dashboard controls (#167)

Done when the owner can answer, approve, pause and resume on the dashboard, using the same action handling as Discord, a session secret, an origin check and confirmation of dangerous actions. Cover #167's acceptance criteria with tests.

### Pick models per role and task size (#242)

[Per-role models](docs/guide/models.md) and minimum capability settings are in place (#256).
Complete stage B (#257) with proportionate selection by risk, complexity and previous
attempts. Escalate when the cause calls for it and route around usage pressure within
the owner's limits. Preserve the floors for critical work and show each stream's model.

Done when the tests cover both stages and #256, #257 and #242 are closed.

### Adoption discovers commands with provenance (#249)

Read existing configuration and documented commands, safe CI steps, task runners and
package scripts before inferring conventions. Record each source and whether it was
confirmed. Exclude deployment, publishing and apply steps. Investigate unknown technology
once before asking the owner. Run discovered commands only after draft review.

Done when fixtures show that confirmed commands reach plans, gates and release checks and #249 is closed.

### Ecosystem facts in one table (#252)

Done when tests show lockfiles, sandbox registries, release files, adoption, presets and area extensions read the same ecosystem facts and #252 is closed.

### Mixed repositories and monorepos (#251)

Use #249 and #252 to keep technologies, installation, domains and command sources for each area.

Done when fixtures run the checks of the affected areas plus cross-area and integration checks and #251 is closed.

### Finish before starting (#319)

Favor finishing work when unresolved reviews or conflicts with Orchid's own work delay
landing. Preserve capacity for independent work and critical fixes. Account for external
CI delays separately. Share spare account capacity across eligible projects and restore
it as the backlog clears. A finishing task stays within the approved scope it inherits.

Done when #319's seven scenarios have tests and the issue is closed.

### Show integration pressure on the dashboard (#430)

Wait for the #107 evaluation.

Done when the dashboard explains why Orchid is finishing existing work first and distinguishes streams waiting for CI capacity.

### Cut avoidable review, CI and integration rework (#339)

Schedule costly checks by relevance and readiness. Keep required checks on the final
commit. Reuse a review only within the agreed conditions, including the documentation-only
limit for changes on main. Record the reason. Analyze the root cause of every task, keep
OS isolation in force and commit `dist/` through v1.

Done when tests cover parts P1 through P8 with the owner's clarifications and #339 is closed.
