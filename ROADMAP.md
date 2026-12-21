# Orchid roadmap

<!-- orchid:purpose (set with orchid purpose set; Orchid keeps this section) -->
**Purpose:** Help an owner turn a brief into independently verified software with a long-running Claude Code team that keeps the owner's intent across sessions, interruptions and crashes.

**Test:** Can the team resume work, run independent tasks in isolation, respect the owner's decisions and usage budget, and show what landed without constant supervision?
<!-- /orchid:purpose -->

This is the current plan. Update an agreement in place. Keep its history in
[decision records](docs/decisions/) and shipped changes in the [changelog](CHANGELOG.md).
A phase groups related tasks. A task waits only for its dependencies. Independent work can
run in parallel, and verified fixes can ship whenever they land on main.

**Current release.** [v0.6.4](https://github.com/cascadingdynamo/orchid/releases/tag/v0.6.4)
shipped on 2026-12-17.

**Next release.** v0.7.0 brings together [terminal onboarding and usability](https://github.com/cascadingdynamo/orchid/milestone/14)
and [planning and continuity](https://github.com/cascadingdynamo/orchid/milestone/11).
The owner needs to be able to start work from the terminal and trust that Orchid will
retain the agreed requirements through implementation and release. All 17 items below
are required. No optional candidates are scheduled for this release.

<!-- orchid:release -->
**Release v0.7.0**

- Required #495 — Complete a fresh terminal-only development journey
- Required #491 — Give the project brief once
- Required #542 — Use the active Claude Code profile throughout Orchid
- Required #551 — Install Orchid and Node in WSL2
- Required #554 — Credit the real source of purpose changes
- Required #557 — Preserve owner answers when applying an adoption draft
- Required #558 — Report the dashboard that is actually running
- Required #559 — Put first steps and daily commands first in help
- Required #560 — Install a published release from the README
- Required #561 — Distinguish plugin skills and explain missing installs
- Required #569 — Explain what Discord needs and what it receives
- Required #570 — Give one way to configure Discord secrets
- Required #571 — Explain owner-facing controls and limitations in plain language
- Required #665 — Follow temporary paths through more shell commands
- Required #422 — Reconcile the plan and account for required work before release
- Required #423 — Preserve approved completion criteria through verification
- Required #424 — Carry standing owner preferences across sessions
<!-- /orchid:release -->

Use the [release checks](docs/guide/releases.md#release-commitments). Land and verify
each required item or record the owner's decision to defer it to a named destination,
change it or withdraw it. Run the terminal journey on the candidate. Publish v0.7.0 as
a pre-release after independent review and green CI.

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

## v0.7.0

### A fresh project from the terminal (#495)

Done when an owner starting in an empty folder without a Git identity, a remote or Discord can initialize the project, understand and answer questions, approve work and reach real development through the terminal. Verify the full journey, including owner authority, understandable state changes and actionable recovery instructions. No raw internal errors or Discord-only steps should interrupt it.

### One project brief (#491)

Done when an owner can supply one brief and confirm or edit the proposed purpose, next release and exclusions without splitting the brief by hand.

### Claude Code profiles (#542)

Done when setup reports success only after installation succeeds and doctor, skills, the daemon, models and shell snapshots all use the same configured profile.

### Installation in WSL2 (#551)

Done when the guide separates Windows and WSL2 installs and shows how to recognize and correct a Windows launcher found before the Linux tools.

### Purpose attribution (#554)

Done when each owner notice distinguishes a purpose set directly from an answer or a plan applied by the owner.

### Adoption after answering questions (#557)

Done when applying a draft preserves the owner's answers and existing files, explains which roadmap is kept and makes the draft's outcome clear.

### Live dashboard status (#558)

Done when the displayed status and link reflect the server running now and the instructions point only to available controls.

### Command discovery (#559)

Done when help shows where to start, groups daily owner actions together and separates agent commands and internal tools.

### Published install and release notes (#560)

Done when the README installs a published version and an owner can find the current release and see what changed for them.

### Plugin installation guidance (#561)

Done when the skills report has one plugin list, labels plugin-provided skills separately and shows how to install a missing Orchid plugin.

### Deciding whether to use Discord (#569)

Done when the setup guide explains the features that need Discord, the setup time and cost, and which project information leaves the machine before the first setup step.

### Discord secrets (#570)

Done when configuration and startup instructions agree on one place for the secrets and how Orchid reads them.

### Owner-facing wording (#571)

Done when the dashboard and guides explain work, limits and unavailable features in language an owner can understand without reading configuration keys, agent identifiers, issues or decision records.

### Temporary paths in shell commands (#665)

Done when the checker handles the temporary-directory cases in #665. Compared with main, the security test cases show no new acceptances and the correctness cases show no unjustified refusals. Following each refusal's advice works.

## H. Planning and continuity

### Release and plan continuity (#422)

Done when a release lists every outstanding requirement and needs each accounted for, with or without a forge. Fresh sessions flag changed headings, criteria and commitments while ignoring order. Removing a milestone clears the link. Resuming scheduled work prompts a quiet reassessment.

### Implementation continuity (#423)

Done when ordinary tasks need meaningful criteria, approved criteria stay fixed through verification and workers retain them across compaction. Starting past a prerequisite in warning mode needs a reason. Material issue changes reach running work before completion, with high-risk approvals preserved.

### Standing owner preferences (#424)

Done when explicit owner preferences survive fresh sessions, replace earlier values by key and respect project, cross-project and role scope. Only owner input can set them. Clear communication and workflow preferences take effect without an extra confirmation. They cannot relax permissions or verification, and the owner hears when the prompt budget is exceeded.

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
