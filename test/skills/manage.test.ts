import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { OWNER } from "../../src/authority/index.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyApproved } from "../../src/archive/archive.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { preToolUse } from "../../src/hooks/handlers.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { afterRetire, applyProposals, recordSkillUse, recordSkillWrite, DRAFTS, proposeSkill, requestRetire, setSkillOverride, skillUse, suggestRetirements } from "../../src/skills/manage.js";
import { orchidRoot } from "../../src/update/update.js";
import { listSkills } from "../../src/skills/skills.js";
import { FakeSessionProbe, git, tempDir, tempRepo } from "../helpers.js";

function skill(dir: string, name: string, description: string) {
  mkdirSync(path.join(dir, name), { recursive: true });
  writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nSteps\n`);
}

function world(now?: () => Date) {
  const repo = tempRepo();
  const home = tempDir();
  skill(path.join(repo, ".claude", "skills"), "orchid-add-route", "Add an HTTP route with its handler, schema and test");
  const pluginDir = path.join(home, "plugins", "superpowers");
  skill(path.join(pluginDir, "skills"), "brainstorming", "Explore an idea before building it");
  mkdirSync(path.join(home, ".claude", "plugins"), { recursive: true });
  writeFileSync(path.join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "superpowers@market": [{ installPath: pluginDir }] } }));
  writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "superpowers@market": true } }));
  mkdirSync(path.join(repo, "docs", "superpowers", "plans"), { recursive: true });
  writeFileSync(path.join(repo, "docs", "superpowers", "plans", "p1.md"), "# Plan\n");
  writeFileSync(path.join(repo, "CLAUDE.md"), "# Rules\n\nUse superpowers for planning.\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "chore: world");
  const p = new Project(projectPaths(repo, {}), new FakeSessionProbe(), now ? { now } : {});
  const report = () => listSkills({ root: repo, home });
  return { repo, home, p, report };
}

const draft = (repo: string, name: string, description = "Add a background job with its queue and retry test") => skill(path.join(repo, DRAFTS), name, description);

describe("skill management", () => {
  it("adds a proposed skill only after the owner approves, under the orchid- prefix and the cap", () => {
    const { repo, p, report } = world();
    draft(repo, "orchid-add-job");
    expect(() => proposeSkill(p.ledger, repo, report(), { name: "add-job", by: "w", cap: 10 })).toThrow(/named orchid-<name>/);
    expect(() => proposeSkill(p.ledger, repo, report(), { name: "orchid-add-job", by: "w", cap: 10 })).toThrow(/Extend an existing skill \(--extends <name>: orchid-add-route\)/);
    expect(() => proposeSkill(p.ledger, repo, report(), { name: "orchid-add-job", noneFits: "jobs are not routes: different files", by: "w", cap: 1 })).toThrow(/1 of its 1 skills\. Merge or retire one first/);
    const prop = proposeSkill(p.ledger, repo, report(), { name: "orchid-add-job", noneFits: "jobs are not routes: different files", by: "w", cap: 10 });
    expect(p.ledger.getQuestion(prop.question)!.text).toMatch(/Add a new project skill, orchid-add-job\? It is for: Add a background job/);
    expect(applyProposals(p.ledger, repo)).toEqual([]);
    p.ledger.answerQuestion(prop.question, "yes", OWNER);
    expect(applyProposals(p.ledger, repo).map((x) => x.name)).toEqual(["orchid-add-job"]);
    expect(existsSync(path.join(repo, ".claude/skills/orchid-add-job/SKILL.md"))).toBe(true);
    p.close();
  });

  it("archives the old version when an update to a skill is approved", () => {
    const { repo, p, report } = world();
    draft(repo, "orchid-add-route", "Add an HTTP route with its handler, schema, test and docs");
    const prop = proposeSkill(p.ledger, repo, report(), { name: "orchid-add-route", extends: "orchid-add-route", by: "w", cap: 10 });
    p.ledger.answerQuestion(prop.question, "yes", OWNER);
    applyProposals(p.ledger, repo, new Date("2026-12-05T00:00:00Z"));
    expect(readFileSync(path.join(repo, ".claude/skills/orchid-add-route/SKILL.md"), "utf8")).toMatch(/test and docs/);
    expect(readFileSync(path.join(repo, ".archive/2026-12-05/.orchid/tmp/orchid-add-route-SKILL.md"), "utf8")).toMatch(/schema and test\n/);
    p.close();
  });

  it("stops agents writing skills in place, and counts skill use from the hook", () => {
    const { repo, p } = world();
    const ctx = { project: p, config: DEFAULT_CONFIG, env: { ORCHID_ROLE: "worker" } };
    const out = preToolUse({ tool_name: "Write", agent_id: "a1", tool_input: { file_path: path.join(repo, ".claude/skills/new/SKILL.md"), content: "x" } } as never, ctx).stdout!;
    expect(JSON.parse(out).hookSpecificOutput.permissionDecisionReason).toMatch(/\.orchid\/skills\/drafts\/orchid-new\/SKILL\.md/);
    preToolUse({ tool_name: "Skill", agent_id: "a1", tool_input: { skill: "superpowers:brainstorming" } } as never, ctx);
    expect(skillUse(p.ledger, "superpowers:brainstorming").count).toBe(1);
    preToolUse({ tool_name: "Write", agent_id: "a1", tool_input: { file_path: path.join(repo, "notes/idea.md"), content: "x" } } as never, ctx);
    expect(p.ledger.listEvents({ kind: "skill.wrote" }).map((e) => e.payload)).toEqual([{ skill: "superpowers:brainstorming", file: path.join(repo, "notes/idea.md") }]);
    p.close();
  });

  it("retires a plugin with the owner's OK: its residue is archived, the plugin turned off, mentions filed as a task", () => {
    const { repo, p, report } = world();
    const { request, residue } = requestRetire(p.ledger, repo, report(), { name: "superpowers", reason: "the project plans its own way now", by: "owner" });
    expect(residue.files).toEqual(["docs/superpowers"]);
    expect(residue.references).toEqual(["CLAUDE.md:3"]);
    expect(p.ledger.getQuestion(request.question!)!.text).toMatch(/superpowers@market is turned off for this project/);
    p.ledger.answerQuestion(request.question!, "yes", OWNER);
    applyApproved(p.ledger, repo, { after: (r) => afterRetire(p.ledger, repo, r) }, new Date("2026-12-05T00:00:00Z"));
    expect(existsSync(path.join(repo, ".archive/2026-12-05/docs/superpowers/plans/p1.md"))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(repo, ".claude/settings.json"), "utf8")).enabledPlugins).toEqual({ "superpowers@market": false });
    expect(p.ledger.getTask("T-retire-superpowers")?.title).toMatch(/retired skill superpowers/);
    p.close();
  });

  it("turns one skill off in local settings", () => {
    const { repo, p } = world();
    setSkillOverride(repo, "orchid-add-route", "off");
    expect(JSON.parse(readFileSync(path.join(repo, ".claude/settings.local.json"), "utf8")).skillOverrides).toEqual({ "orchid-add-route": "off" });
    p.close();
  });
});

describe("the daily retire check (#269)", () => {
  /** world() plus an Orchid-managed skill (proposed, approved by the owner, added), a user skill and a user-authored project skill. */
  function managedWorld() {
    // The ledger's clock follows the test's days, so the skill's addition is dated with them.
    const w = world(() => clock);
    clock = start;
    skill(path.join(w.home, ".claude", "skills"), "my-style", "The owner's own writing style");
    skill(path.join(w.repo, ".claude", "skills"), "deploy-notes", "Write deploy notes the owner's way");
    draft(w.repo, "orchid-add-job");
    const prop = proposeSkill(w.p.ledger, w.repo, w.report(), { name: "orchid-add-job", noneFits: "jobs are not routes: different files", by: "w", cap: 10 });
    w.p.ledger.answerQuestion(prop.question, "yes", OWNER);
    applyProposals(w.p.ledger, w.repo, new Date("2026-11-01T00:00:00Z"));
    git(w.repo, "add", "-A");
    git(w.repo, "commit", "-q", "-m", "chore: add the job skill");
    const full = () => listSkills({ root: w.repo, home: w.home, orchidPlugin: path.join(orchidRoot(), "plugin") });
    return { ...w, full };
  }
  const start = new Date("2026-11-01T00:00:00Z");
  const later = new Date("2026-12-05T00:00:00Z");
  let clock = start;
  const retireQuestions = (p: Project) => p.ledger.listQuestions().filter((q) => q.text.includes("Archive"));

  it("offers only skills Orchid made with the owner's approval: never a plugin, a user skill, a hand-written project skill or Orchid's own", () => {
    const { repo, p, full } = managedWorld();
    expect(suggestRetirements(p.ledger, repo, full(), 30, start)).toEqual([]);
    // orchid-add-route has Orchid's prefix but no proposal or approval record: the owner may have written it.
    expect(suggestRetirements(p.ledger, repo, full(), 30, later)).toEqual(["orchid-add-job"]);
    expect(retireQuestions(p).map((q) => q.text).join("\n")).not.toMatch(/superpowers|my-style|deploy-notes|orchid-add-route|orchid-plan/);
    p.close();
  });

  it("shows the skill's purpose, what Orchid saw and what it cannot see, and never calls it unused", () => {
    const { repo, p, full } = managedWorld();
    suggestRetirements(p.ledger, repo, full(), 30, start);
    suggestRetirements(p.ledger, repo, full(), 30, later, { recalled: (n) => (n === "orchid-add-job" ? ["[task] T-9: jobs retried twice with orchid-add-job"] : []) });
    const q = retireQuestions(p)[0]!;
    expect(q.text).toContain("It is for: Add a background job with its queue and retry test");
    expect(q.text).toMatch(/Skill tool calls: none/);
    expect(q.text).toMatch(/type yourself/);
    expect(q.text).toContain("#11");
    expect(q.text).toContain("T-9: jobs retried twice");
    expect(q.text).not.toMatch(/\bunused\b|unnecessary|not been used|nobody used/i);
    // Inactivity alone is no case for archiving: Orchid recommends keeping it.
    expect(q.recommended).toMatch(/^reject/i);
    expect(q.recommend_why).toMatch(/not proof/);
    p.close();
  });

  it("does not ask while there is other sign of use: a file written under the skill", () => {
    const { repo, p, full } = managedWorld();
    suggestRetirements(p.ledger, repo, full(), 30, start);
    clock = new Date("2026-12-01T00:00:00Z");
    p.ledger.setSetting("skill.active:a1", "orchid-add-job");
    recordSkillWrite(p.ledger, "a1", path.join(repo, "src/jobs.ts"));
    expect(suggestRetirements(p.ledger, repo, full(), 30, later)).toEqual([]);
    p.close();
  });

  it("never offers to turn off a plugin that shares a managed skill's name", () => {
    const { repo, p, full } = managedWorld();
    const clash = () => {
      const r = full();
      return { ...r, plugins: [...r.plugins, { id: "orchid-add-job@market", installed: true, enabled: true, required: false, enabledIn: ["user"] }] };
    };
    suggestRetirements(p.ledger, repo, clash(), 30, start);
    expect(suggestRetirements(p.ledger, repo, clash(), 30, later)).toEqual(["orchid-add-job"]);
    const q = retireQuestions(p)[0]!;
    expect(q.text).not.toContain("orchid-add-job@market");
    p.ledger.answerQuestion(q.id, "yes", OWNER);
    applyApproved(p.ledger, repo, { after: (r) => afterRetire(p.ledger, repo, r) }, later);
    const settings = path.join(repo, ".claude/settings.json");
    expect(existsSync(settings) ? JSON.stringify(JSON.parse(readFileSync(settings, "utf8")).enabledPlugins ?? {}) : "{}").not.toContain("orchid-add-job@market");
    p.close();
  });

  it("never asks again once the owner keeps the skill, and the approval flow is unchanged", () => {
    const { repo, p, full } = managedWorld();
    suggestRetirements(p.ledger, repo, full(), 30, start);
    suggestRetirements(p.ledger, repo, full(), 30, later);
    const q = retireQuestions(p)[0]!;
    p.ledger.answerQuestion(q.id, "no", OWNER);
    applyApproved(p.ledger, repo, { after: (r) => afterRetire(p.ledger, repo, r) }, later);
    expect(existsSync(path.join(repo, ".claude/skills/orchid-add-job/SKILL.md"))).toBe(true);
    for (const day of ["2026-12-06", "2027-03-01"]) expect(suggestRetirements(p.ledger, repo, full(), 30, new Date(`${day}T00:00:00Z`))).toEqual([]);
    expect(retireQuestions(p)).toHaveLength(1);
    p.close();
  });
});
