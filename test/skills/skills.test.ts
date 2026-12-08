import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { formatSkills, listSkills, readSkill, saveLoaded, skillRunsCode, skillsEmbeds, type SessionLoaded } from "../../src/skills/skills.js";
import { orchidRoot } from "../../src/update/update.js";
import { tempDir, tempRepo, testProject } from "../helpers.js";

function skill(dir: string, name: string, description: string) {
  mkdirSync(path.join(dir, name), { recursive: true });
  writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nBody\n`);
}

/** A project and a home with one skill each, and one installed plugin with a skill. */
function world() {
  const repo = tempRepo();
  const home = tempDir();
  skill(path.join(repo, ".claude", "skills"), "release-notes", "Write the release notes from merged PRs");
  skill(path.join(home, ".claude", "skills"), "my-style", "Marc's writing style");
  const pluginDir = path.join(home, ".claude", "plugins", "cache", "official", "pdf", "1.0.0");
  skill(path.join(pluginDir, "skills"), "pdf", "Read and fill PDF forms");
  mkdirSync(path.join(home, ".claude", "plugins"), { recursive: true });
  writeFileSync(
    path.join(home, ".claude", "plugins", "installed_plugins.json"),
    JSON.stringify({ version: 2, plugins: { "pdf@official": [{ scope: "user", installPath: pluginDir }], "off@official": [{ installPath: pluginDir }] } }),
  );
  writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "pdf@official": true } }));
  return { repo, home };
}

describe("skills", () => {
  it("reads a SKILL.md's name and description, or falls back to the folder and first line", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "SKILL.md"), "# Title\n\nDoes a thing.\n");
    expect(readSkill(path.join(dir, "SKILL.md"), "folder")).toEqual({ name: "folder", description: "Does a thing." });
  });

  it("lists Orchid's, the project's, the user's and enabled plugins' skills, and flags a missing required plugin", () => {
    const { repo, home } = world();
    const r = listSkills({ root: repo, home, orchidPlugin: path.join(orchidRoot(), "plugin"), required: ["typescript-lsp@claude-plugins-official", "pdf@official"] });
    const by = (src: string) => r.skills.filter((s) => s.source === src).map((s) => s.name);
    expect(by("orchid")).toContain("orchid-plan");
    expect(by("project")).toEqual(["release-notes"]);
    expect(by("user")).toEqual(["my-style"]);
    expect(r.skills.find((s) => s.name === "pdf")).toMatchObject({ source: "plugin", plugin: "pdf@official" });
    expect(r.plugins.find((p) => p.id === "off@official")).toMatchObject({ installed: true, enabled: false });
    expect(r.missing).toEqual(["typescript-lsp@claude-plugins-official"]);
    const text = formatSkills(r);
    expect(text).toContain("Project (.claude/skills) (1)");
    expect(text).toContain("release-notes: Write the release notes from merged PRs");
    expect(text).toContain("Missing required plugins: typescript-lsp@claude-plugins-official");
    expect(listSkills({ root: repo, home, filter: "notes" }).skills.map((s) => s.name)).toEqual(["release-notes"]);
  });

  it("pages long lists into compact embeds", () => {
    const repo = tempRepo();
    const home = tempDir();
    for (let i = 0; i < 120; i++) skill(path.join(repo, ".claude", "skills"), `skill-${String(i).padStart(3, "0")}`, "A skill with a description long enough to fill the page quickly, line after line");
    const pages = skillsEmbeds(listSkills({ root: repo, home }));
    expect(pages.length).toBeGreaterThan(1);
    for (const p of pages) {
      expect(p.fields.every((f) => f.value.length <= 1024)).toBe(true);
      expect(p.fields.reduce((n, f) => n + f.name.length + f.value.length, 0)).toBeLessThanOrEqual(4500);
    }
    expect(pages[0]!.footer).toContain(`page 1 of ${pages.length}`);
  });

  it("orchid skills and /orchid skills show the same list", async () => {
    const { repo, home } = world();
    const out: string[] = [];
    const code = await runCli(["skills", "--filter", "release"], { cwd: repo, env: { HOME: home }, out: (t) => out.push(t), err: () => {} });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("release-notes");

    const client = new FakeChatClient({ inbox: "c1", orchestrator: "c2", alerts: "c3", activity: "c4" }, ["tasks"]);
    const project = testProject(repo);
    const bot = new ControlBot(client, { ownerId: "o", project, pollMs: 0 });
    await bot.start();
    await client.command("skills", "o", {});
    const reply = client.replies.at(-1)!;
    expect(reply.embeds![0]!.title).toBe("Skills");
    expect(reply.embeds![0]!.fields.map((f) => f.name)).toContain("Project (.claude/skills) · 1");
    await bot.stop();
  });

  // #266: the session's own list, from its init message, is the source; the disk read is a guess.
  const loaded = (pluginDir: string): SessionLoaded => ({
    session: "s1",
    at: "2026-12-08T10:00:00.000Z",
    skills: ["release-notes", "pdf:pdf", "update-config", "orchid:orchid-plan", "synced-tool:helper"],
    plugins: [{ name: "pdf", path: pluginDir }, { name: "synced-tool", path: "/x/synced/tool" }],
    mcpServers: [{ name: "docs", status: "connected" }, { name: "tracker", status: "failed" }],
    pluginErrors: [{ plugin: "broken@official", type: "path-not-found", message: "folder missing" }],
  });

  it("lists what the last session loaded, and says when the list is only read from disk", () => {
    const { repo, home } = world();
    const pluginDir = path.join(home, ".claude", "plugins", "cache", "official", "pdf", "1.0.0");
    const r = listSkills({ root: repo, home, orchidPlugin: path.join(orchidRoot(), "plugin"), required: ["pdf@official", "missing@official"], loaded: loaded(pluginDir) });
    expect(r.from).toEqual({ session: "s1", at: "2026-12-08T10:00:00.000Z" });
    expect(r.skills.map((s) => s.name).sort()).toEqual(["helper", "orchid-plan", "pdf", "release-notes", "update-config"]);
    // Matched to disk for the description and source; the rest named as the session reported them.
    expect(r.skills.find((s) => s.name === "release-notes")).toMatchObject({ source: "project", description: "Write the release notes from merged PRs" });
    expect(r.skills.find((s) => s.name === "pdf")).toMatchObject({ source: "plugin", plugin: "pdf@official" });
    expect(r.skills.find((s) => s.name === "helper")).toMatchObject({ source: "plugin", plugin: "synced-tool" });
    expect(r.skills.find((s) => s.name === "update-config")).toMatchObject({ source: "other" });
    // The user's my-style did not load in that session: not listed as available.
    expect(r.skills.some((s) => s.name === "my-style")).toBe(false);
    expect(r.missing).toEqual(["missing@official"]);
    const text = formatSkills(r);
    expect(text.split("\n")[0]).toMatch(/^As the last session loaded them \(2026-12-08 10:00 UTC\)/);
    expect(text).toContain("update-config");
    expect(formatSkills(listSkills({ root: repo, home })).split("\n")[0]).toMatch(/^Read from disk, a guess: no supervised session has reported its own list yet/);
  });

  it("leaves a skill turned off by skillOverrides out of the disk guess", () => {
    const { repo, home } = world();
    writeFileSync(path.join(repo, ".claude", "settings.local.json"), JSON.stringify({ skillOverrides: { "release-notes": "off" } }));
    expect(listSkills({ root: repo, home }).skills.map((s) => s.name)).not.toContain("release-notes");
  });

  it("orchid skills prints the list the last session reported", async () => {
    const { repo, home } = world();
    const project = testProject(repo);
    saveLoaded(project.ledger, loaded("/nowhere"));
    const out: string[] = [];
    expect(await runCli(["skills"], { cwd: repo, env: { HOME: home }, out: (t) => out.push(t), err: () => {} })).toBe(0);
    expect(out.join("\n")).toContain("As the last session loaded them");
    expect(out.join("\n")).toContain("update-config");
  });
});

describe("which skill folder a Skill tool name means (skillRunsCode)", () => {
  /** A skill folder; `code` adds a script beside SKILL.md. */
  function at(dir: string, name: string, code: boolean) {
    skill(dir, name, name);
    if (code) writeFileSync(path.join(dir, name, "run.sh"), "echo\n");
  }
  function place() {
    const root = tempRepo();
    const home = tempDir();
    const orchidPlugin = tempDir();
    const project = path.join(root, ".claude", "skills");
    const user = path.join(home, ".claude", "skills");
    // Same name in the user's and the project's folders: only the user's bundles code.
    at(user, "dup", true);
    at(project, "dup", false);
    // Same name in Orchid's plugin and the project: only Orchid's bundles code.
    at(path.join(orchidPlugin, "skills"), "os", true);
    at(project, "os", false);
    // A plugin the session loaded, outside the installed list.
    const lp = tempDir();
    at(path.join(lp, "skills"), "k", true);
    return { root, home, orchidPlugin, project, lp, env: {} };
  }

  it("prefers the user's skill over the project's for a bare name, as Claude Code does", () => {
    const o = place();
    expect(skillRunsCode("dup", o)).toBe(true);
    // The listing puts the user's first too.
    expect(listSkills({ root: o.root, home: o.home }).skills.find((s) => s.name === "dup")!.source).toBe("user");
  });

  it("matches Orchid's skill only by its namespaced name", () => {
    const o = place();
    expect(skillRunsCode("orchid:os", o)).toBe(true);
    expect(skillRunsCode("os", o)).toBe(false);
  });

  it("treats a name the session did not report loading as a skill with no code", () => {
    const o = place();
    const loaded: SessionLoaded = { session: "s", at: "", skills: ["dup", "lp:k"], plugins: [{ name: "lp", path: o.lp }], mcpServers: [], pluginErrors: [] };
    expect(skillRunsCode("dup", { ...o, loaded })).toBe(true);
    expect(skillRunsCode("lp:k", { ...o, loaded })).toBe(true);
    expect(skillRunsCode("orchid:os", { ...o, loaded })).toBe(false);
    // A name that climbs out of a plugin's skills folder never resolves to a folder, loaded or not.
    at(o.project, "coded", true);
    expect(skillRunsCode("lp:../../proj/.claude/skills/coded", { ...o, loaded })).toBe(false);
    const trav = `lp:${path.relative(path.join(o.lp, "skills"), path.join(o.project, "coded"))}`;
    expect(skillRunsCode(trav, { ...o, loaded })).toBe(false);
    expect(skillRunsCode(trav, { ...o, loaded: { ...loaded, skills: [...loaded.skills, trav] } })).toBe(false);
  });
});
