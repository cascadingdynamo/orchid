import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { HOOK_EVENTS } from "../../src/hooks/handlers.js";
import { loadConfig } from "../../src/config.js";
import { readFileVersion, versionFiles } from "../../src/release/release.js";
import { initProject } from "../../src/init.js";
import { pluginFingerprint, pluginHookDuplicate } from "../../src/plugin/plugin.js";
import { orchidRoot } from "../../src/update/update.js";
import { tempDir, tempRepo } from "../helpers.js";

const PLUGIN = path.join(orchidRoot(), "plugin");

function frontmatter(file: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(file, "utf8"));
  if (!m) return {};
  return Object.fromEntries(m[1]!.split("\n").map((l) => [l.slice(0, l.indexOf(":")).trim(), l.slice(l.indexOf(":") + 1).trim()]));
}

describe("Orchid's Claude Code plugin", () => {
  it("is a valid plugin in a marketplace at the repository root", () => {
    const manifest = JSON.parse(readFileSync(path.join(PLUGIN, ".claude-plugin", "plugin.json"), "utf8"));
    expect(manifest.name).toBe("orchid");
    const market = JSON.parse(readFileSync(path.join(orchidRoot(), ".claude-plugin", "marketplace.json"), "utf8"));
    expect(market).toMatchObject({ name: "orchid", owner: { name: expect.any(String) } });
    expect(market.plugins[0]).toMatchObject({ name: "orchid", source: "./plugin" });
    expect(manifest.version).toBe(JSON.parse(readFileSync(path.join(orchidRoot(), "package.json"), "utf8")).version);
  });

  it("is bumped by Orchid's own release with package.json and the lockfile (#187)", () => {
    const config = loadConfig(orchidRoot()).release;
    const files = versionFiles(orchidRoot(), config).map((f) => (typeof f === "string" ? f : f.path));
    expect(files).toEqual(expect.arrayContaining(["package.json", "package-lock.json", "plugin/.claude-plugin/plugin.json"]));
    const versions = versionFiles(orchidRoot(), config).map((f) => readFileVersion(orchidRoot(), f));
    expect(versions.filter((v) => v.problem)).toEqual([]);
    expect(new Set(versions.map((v) => v.version)).size).toBe(1);
  });

  it("carries every Orchid hook, marked as the plugin's", () => {
    const hooks = JSON.parse(readFileSync(path.join(PLUGIN, "hooks", "hooks.json"), "utf8")).hooks;
    expect(Object.keys(hooks).sort()).toEqual(Object.values(HOOK_EVENTS).sort());
    for (const [name, event] of Object.entries(HOOK_EVENTS)) {
      expect(hooks[event][0].hooks[0].command).toBe(`orchid hook ${name} --via plugin --plugin-root "\${CLAUDE_PLUGIN_ROOT}"`);
    }
    expect(hooks.PreToolUse[0].matcher).toBe("*");
    expect(hooks.PostToolUse[0].matcher).toBe("Read");
  });

  it("has the plan, handoff, notes, bug and redo-better skills and the role subagents", () => {
    const skills = readdirSync(path.join(PLUGIN, "skills")).sort();
    expect(skills).toEqual(["orchid-bug", "orchid-handoff", "orchid-plan", "orchid-redo-better", "orchid-stream-notes"]);
    for (const s of skills) {
      const fm = frontmatter(path.join(PLUGIN, "skills", s, "SKILL.md"));
      expect(fm.name).toBe(s);
      expect(fm.description!.length).toBeGreaterThan(30);
    }
    const plan = readFileSync(path.join(PLUGIN, "skills", "orchid-plan", "SKILL.md"), "utf8");
    for (const h of ["## Scope", "## Done when", "## Risk", "## Test plan", "## Files", "## Redo-better candidates"]) expect(plan).toContain(h);
    const agents = readdirSync(path.join(PLUGIN, "agents")).sort();
    expect(agents).toEqual(["blind-reviewer.md", "diagnoser.md", "implementer.md", "reviewer.md", "verifier.md"]);
    for (const a of agents) expect(frontmatter(path.join(PLUGIN, "agents", a)).name).toBe(a.replace(/\.md$/, ""));
  });

  it("changes its fingerprint when a file changes", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "a.md"), "a");
    const before = pluginFingerprint(dir);
    expect(pluginFingerprint(dir)).toBe(before);
    writeFileSync(path.join(dir, "a.md"), "b");
    expect(pluginFingerprint(dir)).not.toBe(before);
  });
});

describe("hooks from two places", () => {
  it("a plugin hook stands down when settings.json runs the same hook, or another plugin copy is the supervisor's", () => {
    const repo = tempRepo();
    expect(pluginHookDuplicate("pre-tool-use", repo, {}, "/p")).toBe(false);
    mkdirSync(path.join(repo, ".claude"));
    writeFileSync(path.join(repo, ".claude", "settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "orchid hook pre-tool-use" }] }] } }));
    expect(pluginHookDuplicate("pre-tool-use", repo, {}, "/p")).toBe(true);
    // Only the hook the settings run stands down.
    expect(pluginHookDuplicate("session-start", repo, {}, "/p")).toBe(false);
    expect(pluginHookDuplicate("session-start", repo, { ORCHID_PLUGIN_DIR: "/own" }, "/own")).toBe(false);
    expect(pluginHookDuplicate("session-start", repo, { ORCHID_PLUGIN_DIR: "/own" }, "/cache/orchid")).toBe(true);
    // The plugin's own handler copied into settings (`--via plugin`) is not the settings' hook.
    writeFileSync(path.join(repo, ".claude", "settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "orchid hook pre-tool-use --via plugin" }] }] } }));
    expect(pluginHookDuplicate("pre-tool-use", repo, {}, "/p")).toBe(false);
  });

  it("orchid hook --via plugin does nothing when it is the duplicate", async () => {
    const repo = tempRepo();
    initProject({ root: repo });
    const out: string[] = [];
    const run = (args: string[]) =>
      runCli(args, { cwd: repo, env: {}, out: (t) => out.push(t), err: () => {}, stdin: async () => JSON.stringify({ cwd: repo, session_id: "s1", source: "startup" }) });
    expect(await run(["hook", "session-start", "--via", "plugin", "--plugin-root", PLUGIN])).toBe(0);
    expect(out).toEqual([]);
    expect(await run(["hook", "session-start"])).toBe(0);
    expect(out.join("")).toContain("Orchid");
  });
});

describe("orchid init and the plugin", () => {
  it("enables Orchid's plugin from GitHub, keeps hooks in settings by default, and adds required plugins", () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ requiredPlugins: ["security-guidance@claude-plugins-official"] }));
    const report = initProject({ root: repo, lsp: false });
    const settings = JSON.parse(readFileSync(path.join(repo, ".claude", "settings.json"), "utf8"));
    expect(settings.enabledPlugins).toEqual({ "orchid@orchid": true, "security-guidance@claude-plugins-official": true });
    expect(settings.extraKnownMarketplaces.orchid).toEqual({ source: { source: "github", repo: "cascadingdynamo/orchid" } });
    expect(settings.hooks.PreToolUse).toBeDefined();
    expect(report.notes.join("\n")).toContain("claude plugin install orchid@orchid --scope project");
  });

  it("moves the hooks into the plugin with --hooks plugin, and a local source goes in settings.local.json", () => {
    const repo = tempRepo();
    initProject({ root: repo });
    initProject({ root: repo, hooks: "plugin", pluginSource: "local", orchidRoot: "/opt/orchid" });
    const settings = JSON.parse(readFileSync(path.join(repo, ".claude", "settings.json"), "utf8"));
    expect(settings.hooks).toBeUndefined();
    const local = JSON.parse(readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8"));
    expect(local.extraKnownMarketplaces.orchid).toEqual({ source: { source: "directory", path: "/opt/orchid" } });
    expect(local.enabledPlugins).toEqual({ "orchid@orchid": true });
    expect(existsSync(path.join(repo, ".claude", "settings.json"))).toBe(true);
  });
});
