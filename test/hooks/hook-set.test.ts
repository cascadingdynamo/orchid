import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { missingHooksNote } from "../../src/cli/update.js";
import { groupLabel, hasGroup, REQUIRED_HOOKS, type HookGroup, type SettingsHooks } from "../../src/hooks/hook-set.js";
import { mergeHooks } from "../../src/init.js";
import { pluginHookDuplicate } from "../../src/plugin/plugin.js";
import { hooksCheck } from "../../src/setup/doctor.js";
import { orchidRoot } from "../../src/update/update.js";
import { tempRepo } from "../helpers.js";

/**
 * The one definition of Orchid's required hooks (#317, class 5), found in the #288 review round 4:
 * settings from before the after-edit check stood the plugin's edit group down, and doctor passed.
 */
type Group = { matcher?: string; hooks: { command: string; if?: string }[] };
const shape = (event: string, g: Group) => {
  const name = / hook ([a-z-]+)/.exec(g.hooks[0]!.command)![1];
  return JSON.stringify({ event, name, matcher: g.matcher ?? null, ifs: g.hooks.map((h) => h.if ?? null) });
};
const required = (gs: readonly HookGroup[]) => gs.map((g) => JSON.stringify({ event: g.event, name: g.name, matcher: g.matcher ?? null, ifs: g.conditions ?? [null] })).sort();
const shapes = (hooks: Record<string, Group[]>) => Object.entries(hooks).flatMap(([event, groups]) => groups.map((g) => shape(event, g))).sort();

async function orchid(cwd: string, argv: string[], stdin?: unknown) {
  const out: string[] = [];
  const code = await runCli(argv, { cwd, env: { ORCHID_ROLE: "orchestrator" }, out: (t) => out.push(t), err: (t) => out.push(t), stdin: async () => (stdin === undefined ? "" : JSON.stringify(stdin)) });
  return { code, out: out.join("\n") };
}

describe("one definition of the hooks Orchid needs (guard)", () => {
  it("is exactly what the plugin's hooks.json carries", () => {
    const plugin = JSON.parse(readFileSync(path.join(orchidRoot(), "plugin", "hooks", "hooks.json"), "utf8")).hooks as Record<string, Group[]>;
    expect(shapes(plugin)).toEqual(required(REQUIRED_HOOKS));
  });

  it("is exactly what init writes", () => {
    const merged = mergeHooks({}, "orchid") as { hooks: Record<string, Group[]> };
    expect(shapes(merged.hooks)).toEqual(required(REQUIRED_HOOKS));
    for (const g of REQUIRED_HOOKS) expect(hasGroup(merged.hooks as SettingsHooks, g), groupLabel(g)).toBe(true);
  });

  for (const g of REQUIRED_HOOKS) {
    it(`doctor fails when the settings lack ${groupLabel(g)}${g.conditions ? " (with its if rules)" : ""}, and the plugin's copy acts`, async () => {
      const repo = tempRepo();
      await orchid(repo, ["init", "--template", "node", "--no-plugin"]);
      expect(hooksCheck(repo, false).level).toBe("ok");
      const file = path.join(repo, ".claude", "settings.json");
      const settings = JSON.parse(readFileSync(file, "utf8"));
      const groups = settings.hooks[g.event] as Group[];
      const at = groups.findIndex((x) => (x.matcher ?? null) === (g.matcher ?? null) && x.hooks.some((h) => h.command.endsWith(`hook ${g.name}`)));
      groups.splice(at, 1);
      if (!groups.length) delete settings.hooks[g.event];
      writeFileSync(file, JSON.stringify(settings, null, 2));
      const check = hooksCheck(repo, false);
      expect(check.level).toBe("fail");
      expect(check.detail).toContain(groupLabel(g));
      // With the plugin on as well it still fails: the settings are an install from an older Orchid.
      expect(hooksCheck(repo, true).level).toBe("fail");
      // The plugin's group for this call does not stand down; a call another group serves does.
      const tool = g.matcher === "Read" ? "Read" : g.matcher === "*" ? "Bash" : g.matcher ? "Edit" : undefined;
      expect(pluginHookDuplicate(g.name, repo, {}, "/p", tool)).toBe(false);
      expect(missingHooksNote(repo, {}, orchidRoot())).toContain(groupLabel(g));
    });
  }

  it("`orchid update` tells a project what its settings lack, never Orchid's own install (#604)", async () => {
    const repo = tempRepo();
    await orchid(repo, ["init", "--template", "node", "--no-plugin"]);
    const file = path.join(repo, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(file, "utf8"));
    delete settings.hooks.PostToolUse;
    writeFileSync(file, JSON.stringify(settings, null, 2));
    const update = async (install: string) => {
      const out: string[] = [];
      await runCli(["update", "--check"], { cwd: repo, env: {}, out: (t) => out.push(t), err: (t) => out.push(t), shell: { run: () => ({ code: 0, stdout: "", stderr: "" }) }, orchidRoot: install });
      return out.join("\n");
    };
    expect(await update(tempRepo())).toContain(`Run \`orchid init\` in ${repo}`);
    const own = await update(repo);
    expect(own).toContain("Orchid is up to date");
    expect(own).not.toContain("orchid init");
  });

  it("stands the plugin down only for a group the settings carry", async () => {
    const repo = tempRepo();
    await orchid(repo, ["init", "--template", "node", "--no-plugin"]);
    for (const g of REQUIRED_HOOKS) {
      const tool = g.matcher === "Read" ? "Read" : g.matcher === "*" ? "Bash" : g.matcher ? "Write" : undefined;
      expect(pluginHookDuplicate(g.name, repo, {}, "/p", tool), groupLabel(g)).toBe(true);
    }
    expect(missingHooksNote(repo, {}, orchidRoot())).toBeUndefined();
  });

  it("a plugin-only install passes doctor", async () => {
    const repo = tempRepo();
    await orchid(repo, ["init", "--template", "node", "--hooks", "plugin"]);
    expect(hooksCheck(repo, true).level).toBe("ok");
    expect(hooksCheck(repo, false).level).toBe("fail");
  });
});

describe("an install from before the after-edit check (e1, #288 review round 4)", () => {
  it("runs the plugin's edit group, which restores a forged purpose", async () => {
    const { PURPOSE_START, PURPOSE_END } = await import("../../src/authority/paths.js");
    const repo = tempRepo();
    await orchid(repo, ["init", "--template", "node"]);
    const RM = `# Roadmap\n\nintro\n\n${PURPOSE_START} (x) -->\n**Purpose:** owner.\n${PURPOSE_END}\n`;
    const file = path.join(repo, "ROADMAP.md");
    writeFileSync(file, RM);
    const { git } = await import("../helpers.js");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "i");
    const sf = path.join(repo, ".claude", "settings.json");
    const s = JSON.parse(readFileSync(sf, "utf8"));
    s.hooks.PostToolUse = s.hooks.PostToolUse.filter((gr: Group) => gr.matcher !== "Edit|Write|MultiEdit|NotebookEdit");
    writeFileSync(sf, JSON.stringify(s, null, 2));
    const input = { file_path: file, old_string: "intro", new_string: "intro2" };
    await orchid(repo, ["hook", "pre-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Edit", tool_input: input, tool_use_id: "t1" });
    writeFileSync(file, RM.replace("owner.", "EVIL."));
    const post = await orchid(repo, ["hook", "post-tool-use", "--via", "plugin", "--plugin-root", path.join(orchidRoot(), "plugin")], { cwd: repo, session_id: "s1", tool_name: "Edit", tool_input: input, tool_use_id: "t1" });
    expect(JSON.parse(post.out).decision).toBe("block");
    expect(readFileSync(file, "utf8")).toBe(RM);
    const doctor = await orchid(repo, ["doctor"]);
    expect(doctor.out).toMatch(/post-tool-use \(Edit\|Write\|MultiEdit\|NotebookEdit\)/);
  });
});
