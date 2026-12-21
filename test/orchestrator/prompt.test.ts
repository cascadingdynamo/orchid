import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { OWNER_ONLY } from "../../src/authority/owner-only.js";
import { buildOrchestratorPrompt, mechanismRules } from "../../src/orchestrator/prompt.js";
import { orchidRoot } from "../../src/update/update.js";
import { wrapAdvice, wrappedRun } from "../../src/jobs/kinds.js";
import { workerPrompt } from "../../src/supervisor/workers.js";
import type { Agent } from "../../src/ledger/ledger.js";
import { git, tempRepo, testProject } from "../helpers.js";

function prompt(repo: string): string {
  return buildOrchestratorPrompt(testProject(repo), loadConfig(repo), { discord: true });
}

describe("the current roadmap across fresh sessions, without a forge or a release goal (#422)", () => {
  const scope = (rows: string) => `<!-- orchid:release -->\n**Release v0.5.1**\n${rows}\n<!-- /orchid:release -->\n`;

  it("ignores the order of two groups pointing to the same destination", () => {
    const repo = tempRepo();
    const groups = ["v0.5.1", "v0.5.2"].map(tag => `**Release ${tag}**\n- Deferred G1 — v0.5.3`);
    for (const order of [groups, [...groups].reverse()]) {
      writeFileSync(path.join(repo, "ROADMAP.md"), `<!-- orchid:release -->\n${order.join("\n")}\n<!-- /orchid:release -->\n`);
      const text = prompt(repo);
      expect(text).toContain("v0.5.3 · Required G1");
      expect(text).not.toContain("Release scope changed.");
    }
  });

  it("shows commitments, ignores order, and reconciles renamed and removed sections, changed criteria and release scope", () => {
    const repo = tempRepo();
    const file = path.join(repo, "PLAN.md");
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ roadmap: "PLAN.md" }));
    const tasks = ["### #23 Parser\nDone when: blank files pass.", "### Renderer\n#### Done when\n- print one page\n- exit zero", "### Old exporter\nDone when: writes XML."];
    const rows = ["- Required G1 — parser", "- Optional G2"];
    const write = (items: string[], releases: string[]) => writeFileSync(file, scope(releases.join("\n")) + "## Phase\n" + items.join("\r\n") + "\n");
    write(tasks, rows);
    const first = prompt(repo);
    expect(first).toContain("v0.5.1 · Required G1 — parser");
    expect(first).toContain("v0.5.1 · Optional G2");
    expect(first).not.toContain("## Reconcile roadmap changes");
    write([tasks[2]!, tasks[1]!.replace("print one page\n- exit zero", "exit zero\n- print one page"), tasks[0]!], [...rows].reverse());
    expect(prompt(repo)).not.toContain("## Reconcile roadmap changes");
    write(["### #23 File reader\nDone when: blank files fail.", "### Renderer\n#### Done when\n- print two pages\n- exit zero"], ["- Deferred G1 — v0.5.2", "- Required G2"]);
    // A preview cannot consume notices meant for the next session.
    const preview = buildOrchestratorPrompt(testProject(repo), loadConfig(repo), { discord: false, preview: true });
    expect(preview).toContain("## Reconcile roadmap changes");
    const next = prompt(repo);
    expect(next).toContain("Renamed section “#23 Parser” to “#23 File reader”.");
    expect(next).toContain("Removed or renamed section “Old exporter”.");
    expect(next).toContain("Done when changed for “#23 File reader”.");
    expect(next).toContain("Done when changed for “Renderer”.");
    expect(next).toContain("Release scope changed.");
    expect(next).toContain("Previously listed v0.5.1 · Required G1 — parser.");
    expect(next).toContain("v0.5.2 · Required G1 — Deferred from v0.5.1");
    expect(prompt(repo)).not.toContain("## Reconcile roadmap changes");
    rmSync(file);
    const removed = prompt(repo);
    expect(removed).toContain("Removed or renamed section “Phase”.");
    expect(removed).toContain("Release scope changed.");
  });

  it("pairs a rename by unchanged criteria, sees a changed second sentence and reports malformed owner decisions", () => {
    const repo = tempRepo();
    const file = path.join(repo, "ROADMAP.md");
    const first = "## Exporter\nDone when: users can save files.\n## Parser\nDone when: no crash. Print the count.\n";
    writeFileSync(file, first);
    prompt(repo);
    writeFileSync(file, first.replace("Exporter", "Writer").replace("the count", "the total"));
    const next = prompt(repo);
    expect(next).toContain("Renamed section “Exporter” to “Writer”.");
    expect(next).toContain("Done when changed for “Parser”.");
    writeFileSync(file, "## New section\n");
    expect(prompt(repo)).toContain("Check new heading “New section” for a renamed task.");
    writeFileSync(file, scope("- Deferred G1"));
    expect(prompt(repo)).toContain("Say where G1 goes");
  });
});

describe("the orchestrator prompt teaches the shell forms Orchid allows (#226 round 12)", () => {
  it("tells each worker session the same glob advice (#226 round 12)", () => {
    const agent = { id: "w1", worktree_path: "/w", task_id: null, stream_id: null } as unknown as Agent;
    const text = workerPrompt({ brief: "Build." } as Parameters<typeof workerPrompt>[0], agent, "orchid");
    expect(text).toContain("Write file globs as `./*`, not `*`, and put `--` before file names");
  });

  it("says to write ./* rather than *, and -- before file names", () => {
    const text = prompt(tempRepo());
    expect(text).toContain("Write file globs as `./*`, not `*`, and put `--` before file names");
  });
});

describe("the orchestrator prompt teaches how streams land", () => {
  it("AC1: where PRs are required, streams land through stream pr and stream merge", () => {
    const repo = tempRepo();
    git(repo, "remote", "add", "origin", "https://github.com/me/app.git");
    mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
    writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "name: CI\n");
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" } }));
    const text = prompt(repo);
    expect(text).toContain("stream pr <s>` pushes the branch and opens its PR");
    expect(text).toContain("Orchid merges a finished stream's PR itself once CI is green and the review is clean");
    expect(text).toContain("Don't ask the owner to merge");
    expect(text).toContain("only records a PR already merged");
    expect(text).toContain("Never merge or push to main yourself");
  });

  it("says issues close once the work is on main, not when tasks are done", () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" } }));
    const text = prompt(repo);
    expect(text).toContain("closes each issue once its task's work is on main (its PR merged), not when the task is done");
    expect(text).not.toContain("closes issues when their tasks are done");
  });

  it("AC1: without a remote and CI, Orchid merges on the owner's yes, and the orchestrator does neither (#609)", () => {
    const text = prompt(tempRepo());
    expect(text).toContain("Orchid asks the owner and merges it into main itself on their yes");
    expect(text).not.toContain("stream merge <s>");
  });
});

describe("the orchestrator prompt keeps one record per decision", () => {
  it("says to amend an open ADR rather than file another, with GitHub and without", () => {
    const plain = prompt(tempRepo());
    expect(plain).toContain("One decision record per decision.");
    expect(plain).toContain('adr amend <n> --text "..."');
    expect(plain).toContain("--supersedes <n>");
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" } }));
    expect(prompt(repo)).toContain("later changes are `orchid adr amend <n> --text \"...\"` on that issue, not new ADRs.");
  });
});

describe("mechanisms earn their place (#103, rules 1-3; #140, the owner's principle)", () => {
  const flat = (text: string) => text.replace(/\s+/g, " ");
  const rule = (needle: string) => mechanismRules().find((r) => r.includes(needle));

  it("states the evidence, recent-fix and boundary rules, and that metrics inform", () => {
    expect(rule("reproduced failure that cost something")).toBeDefined();
    expect(rule("last 14 days")).toContain("question ask \"...\" --type choose --options simplify,remove,keep --recommend <one> --why");
    expect(rule("names what it replaces or retires")).toBeDefined();
    expect(rule("Metrics and thresholds inform, they don't dictate")).toContain("Correctness, security, explicit acceptance criteria and required verification are not relaxed.");
  });

  it("the orchestrator prompt carries each rule and points at the decision", () => {
    const repo = tempRepo();
    const text = flat(prompt(repo));
    expect(text).toContain("docs/decisions/2026-12-07-mechanisms-earn-their-place.md");
    for (const r of mechanismRules(loadConfig(repo).hookCommand)) expect(text).toContain(r);
  });

  it("prompt and brief lines earn their place like code mechanisms (#103 rule 9), inside the evidence rule, not a new line", () => {
    expect(mechanismRules()).toHaveLength(4);
    expect(rule("reproduced failure that cost something")).toMatch(/a prompt or brief line counts as one/);
    expect(rule("reproduced failure that cost something")).toMatch(/retire a line that no longer changes what agents do/);
  });

  it("the orchestrator fixes Done when lines at ready and changes them by re-planning (#103 rule 7)", () => {
    const repo = tempRepo();
    expect(flat(prompt(repo))).toContain("Orchid fixes the Done when and Acceptance criteria lines at ready. To change one, move the task back to planned, edit the plan, and ready it again.");
  });

  it("the implementer brief: tests first on a clean start, and Done when lines are not the worker's to edit (#103 rules 7, 8)", () => {
    const brief = flat(readFileSync(path.join(orchidRoot(), "plugin", "agents", "implementer.md"), "utf8"));
    expect(brief).toContain("Before changing anything, run the project's tests through the queue on your worktree");
    expect(brief).toContain("A red start is fixed first, or reported");
    expect(brief).toContain("Orchid fixed the Done when and Acceptance criteria lines at ready. Attach proof to each. Never reword, drop or weaken one");
  });

  it("guard: every checking brief names the wrapped test command, from the same wording as the worker line (#636)", () => {
    const repo = tempRepo();
    // The worker line and the unwrapped_run advice come from wrappedRun; the static briefs must say the same.
    expect(flat(prompt(repo))).toContain(`go through \`${wrappedRun("orchid")}\``);
    for (const f of ["reviewer.md", "verifier.md"]) {
      expect(flat(readFileSync(path.join(orchidRoot(), "plugin", "agents", f), "utf8")), f).toContain(wrappedRun("orchid", "test"));
    }
    expect(flat(readFileSync(path.join(orchidRoot(), "plugin", "agents", "blind-reviewer.md"), "utf8"))).toContain(wrappedRun("orchid", "test", null));
    expect(wrapAdvice("npm test", "test", "orchid", "T3")).toContain(wrappedRun("orchid", "test", "T3", "npm test"));
    // An agent with no task (a blind reviewer) is told the same command as its brief: no --task.
    expect(wrapAdvice("npm test", "test", "orchid", null)).toContain(`\`${wrappedRun("orchid", "test", null, "npm test")}\``);
  });

  it("the implementer brief carries the same rules", () => {
    const brief = flat(readFileSync(path.join(orchidRoot(), "plugin", "agents", "implementer.md"), "utf8"));
    expect(brief).toContain("docs/decisions/2026-12-07-mechanisms-earn-their-place.md");
    for (const r of mechanismRules()) expect(brief).toContain(r);
  });
});

describe("spikes (#136)", () => {
  const flat = (text: string) => text.replace(/\s+/g, " ");
  it("the prompt says when to consider one and how it ends, the brief and the plan skill say how to run one (#136)", () => {
    const repo = tempRepo();
    const text = flat(prompt(repo));
    expect(text).toContain("Before specifying or building, ask whether a short spike would settle the uncertainty more cheaply");
    expect(text).toContain("Not a gate: plain work goes ahead as usual");
    expect(text).toContain("within 45 minutes and 60 tool calls");
    expect(text).toContain("one choose question with options Run it, Make it smaller and Skip, recommending Make it smaller");
    expect(text).toContain("A spike never lands: no PR, no merge");
    expect(text).toContain("nothing follows automatically");
    const brief = flat(readFileSync(path.join(orchidRoot(), "plugin", "agents", "implementer.md"), "utf8"));
    expect(brief).toContain("Skip production tests, docs, health work, the self-check and follow-up tasks");
    expect(brief).toContain('orchid task done <task> --finding "<what you learned>"');
    expect(brief).toContain("orchid share <file>");
    const skill = flat(readFileSync(path.join(orchidRoot(), "plugin", "skills", "orchid-plan", "SKILL.md"), "utf8"));
    expect(skill).toContain("A spike (kind spike) needs only `## Scope`");
  });
});

describe("ask only when it matters (#285 F1)", () => {
  const flat = (text: string) => text.replace(/\s+/g, " ");
  const boundary = "at a boundary (security, permissions, spending, a release, purpose or scope, relaxing a required check) or when the other reading would change the design";

  it("the orchestrator checks recall before asking, asks only at a boundary, and settles routine choices itself", () => {
    const text = flat(prompt(tempRepo()));
    expect(text).toContain("Before deciding, redoing or asking about something, `orchid recall <topic>`");
    expect(text).toContain("If a recorded answer or decision covers it, act on it and cite it.");
    expect(text).toContain(`Ask the owner only when it matters: ${boundary}.`);
    expect(text).toContain("Settle routine, reversible choices inside approved scope yourself and record why");
    expect(text).toContain("An answered decision is not asked again unless something changed; then the new question says what changed.");
  });

  it("the implementer brief carries the same rule", () => {
    const brief = flat(readFileSync(path.join(orchidRoot(), "plugin", "agents", "implementer.md"), "utf8"));
    expect(brief).toContain("Ask the owner only when it matters. First `orchid recall <topic>`: if a recorded answer or decision covers it, act on it and cite it.");
    expect(brief).toContain(`Ask only ${boundary}`);
    expect(brief).toContain("settle routine, reversible choices inside your task's scope yourself and say why in the stream notes");
  });

  it("the promote refusal does not send agents to ask: the inbox card already offers Promote", () => {
    expect(OWNER_ONLY["task.promote"]).not.toMatch(/question ask/);
    expect(OWNER_ONLY["task.promote"]).toContain("Its inbox card already offers Promote");
    // The other refusals ask only when the work needs it, not by reflex.
    for (const [key, text] of Object.entries(OWNER_ONLY)) {
      if (text.includes("question ask")) expect(text, key).toContain("If your work needs it, ask with `orchid question ask`.");
    }
  });
});

describe("conversation is not a request (#285 F8)", () => {
  const flat = (text: string) => text.replace(/\s+/g, " ");

  it("pins the bullet: read intent in context, phrases are examples, not matching rules", () => {
    const text = flat(prompt(tempRepo()));
    expect(text).toContain("The owner talks with you about the software; not every message is a request.");
    expect(text).toContain("an idea (\"wouldn't it be cool if...\") invites exploration; a concern invites discussion or a proportionate look");
    expect(text).toContain("\"what do you think\" invites analysis and honest disagreement");
    expect(text).toContain("agreement is agreement with the assessment, not by itself a go-ahead");
    expect(text).toContain("These phrases show intentions; they are not matching rules.");
    expect(text).toContain("plan and build within the usual boundaries without asking for formal wording");
    expect(text).toContain("challenge assumptions, name implications, check what exists and what was decided (`orchid recall`, `orchid docs find`)");
    expect(text).toContain("Don't turn discussion into tasks, issues or questions until the owner's intent to act is clear; if you can't tell, ask in your reply, not through a question card.");
  });

  it("the feature-request rule applies once the intent to act is clear, and comes after the bullet", () => {
    const text = flat(prompt(tempRepo()));
    const bullet = text.indexOf("not every message is a request");
    const request = text.indexOf("Once the owner's intent to act is clear, a request for a feature is a need, not a design.");
    expect(bullet).toBeGreaterThan(-1);
    expect(request).toBeGreaterThan(bullet);
    expect(text).not.toContain("- A request for a feature is a need");
  });
});

describe("the orchestrator prompt carries the dependency rule (#641)", () => {
  it("asks once at planning time, naming what the owner needs, and takes the owner's brief as the answer", () => {
    const text = prompt(tempRepo());
    expect(text).toContain("A library dependency is the owner's call (#641)");
    expect(text).toContain("--type confirm --about dependency:<package>");
    expect(text).toContain("library, its version range, licence and maintenance status, what writing it by hand would cost, and your recommendation");
    expect(text).toContain("one answer covers the package for the project, so never ask again");
    expect(text).toContain("owner's request already says \"no dependencies\" or \"use <package>\", that is the answer: ask nothing");
    expect(text).toContain("never write it by hand to get around it");
  });
});
