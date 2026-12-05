import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { formatSkills, listSkills, readSkill, skillsEmbeds } from "../../src/skills/skills.js";
import { orchidRoot } from "../../src/update/update.js";
import { FakeSessionProbe, tempDir, tempRepo } from "../helpers.js";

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
    const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const bot = new ControlBot(client, { ownerId: "o", project, pollMs: 0 });
    await bot.start();
    await client.command("skills", "o", {});
    const reply = client.replies.at(-1)!;
    expect(reply.embeds![0]!.title).toBe("Skills");
    expect(reply.embeds![0]!.fields.map((f) => f.name)).toContain("Project (.claude/skills) · 1");
    await bot.stop();
  });
});
