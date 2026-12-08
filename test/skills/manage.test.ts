import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { OWNER } from "../../src/authority/index.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyApproved } from "../../src/archive/archive.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { preToolUse } from "../../src/hooks/handlers.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { afterRetire, applyProposals, recordSkillUse, DRAFTS, proposeSkill, requestRetire, setSkillOverride, skillUse, suggestRetirements } from "../../src/skills/manage.js";
import { listSkills } from "../../src/skills/skills.js";
import { FakeSessionProbe, git, tempDir, tempRepo } from "../helpers.js";

function skill(dir: string, name: string, description: string) {
  mkdirSync(path.join(dir, name), { recursive: true });
  writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nSteps\n`);
}

function world() {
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
  const p = new Project(projectPaths(repo, {}), new FakeSessionProbe());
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

  it("asks once about a skill nobody used for the retire window, and turns one skill off in local settings", () => {
    const { repo, p, report } = world();
    const start = new Date("2026-11-01T00:00:00Z");
    expect(suggestRetirements(p.ledger, repo, report(), 30, start)).toEqual([]);
    const later = new Date("2026-12-05T00:00:00Z");
    // A plugin skill used lately (the Skill tool calls it plugin:skill) keeps its plugin.
    recordSkillUse(p.ledger, "superpowers:brainstorming", "a1", new Date("2026-12-04T00:00:00Z"));
    expect(suggestRetirements(p.ledger, repo, report(), 30, later).sort()).toEqual(["orchid-add-route"]);
    expect(suggestRetirements(p.ledger, repo, report(), 30, later)).toEqual([]);
    setSkillOverride(repo, "orchid-add-route", "off");
    expect(JSON.parse(readFileSync(path.join(repo, ".claude/settings.local.json"), "utf8")).skillOverrides).toEqual({ "orchid-add-route": "off" });
    p.close();
  });
});
