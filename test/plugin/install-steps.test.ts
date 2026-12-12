import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { initProject } from "../../src/init.js";
import { pluginInstallCommands, pluginInstallSteps } from "../../src/plugin/plugin.js";
import { projectChecks } from "../../src/setup/doctor.js";
import { formatSkills, listSkills } from "../../src/skills/skills.js";
import { orchidRoot, type Shell } from "../../src/update/update.js";
import { tempDir, tempRepo } from "../helpers.js";

const ADD = "claude plugin marketplace add cascadingdynamo/orchid";
const INSTALL = "claude plugin install orchid@orchid --scope project";

/** The marketplace-add step comes before the install step in `text` (#566). */
function addsMarketplaceFirst(text: string): void {
  expect(text).toContain(ADD);
  expect(text).toContain(INSTALL);
  expect(text.indexOf(ADD)).toBeLessThan(text.indexOf(INSTALL));
}

// Class (#566): one install procedure written out separately in several places, so only setup's copy
// added the marketplace. Guard: every printer and setup's runner read pluginInstallSteps.
describe("printed plugin install instructions add Orchid's marketplace first", () => {
  it("orders the steps: marketplace add, then install; other plugins only install", () => {
    expect(pluginInstallCommands(["orchid@orchid"])).toEqual([ADD, INSTALL]);
    expect(pluginInstallCommands(["pdf@official"])).toEqual(["claude plugin install pdf@official --scope project"]);
    // A checkout path is the marketplace for --plugin-source local, quoted when it has a space.
    expect(pluginInstallCommands(["orchid@orchid"], "/opt/my orchid")).toEqual(['claude plugin marketplace add "/opt/my orchid"', INSTALL]);
  });

  // Windows PowerShell 5.1 rejects `&&` and cmd's `;` runs on after a failure, so no printed procedure joins steps.
  it("prints each step as its own command, never joined by a shell separator", () => {
    const repo = tempRepo();
    const note = initProject({ root: repo, lsp: false }).notes.join("\n");
    expect(note).toContain(`run \`${ADD}\`, then \`${INSTALL}\``);
    const skills = formatSkills(listSkills({ root: repo, home: tempDir(), required: ["orchid@orchid", "pdf@official"] }));
    for (const text of [note, skills]) expect(text).not.toMatch(/&&|; claude/);
    expect(skills).toContain(`\n  ${ADD}\n  ${INSTALL}\n  claude plugin install pdf@official --scope project`);
  });

  it("orchid init's note, doctor's Plugins fix and orchid skills all add the marketplace before installing", () => {
    const repo = tempRepo();
    const report = initProject({ root: repo, lsp: false });
    addsMarketplaceFirst(report.notes.join("\n"));

    const home = tempDir();
    const plugins = projectChecks({ root: repo, home, env: {}, shell: { run: () => ({ code: 1, stdout: "", stderr: "" }) } as never }).find((c) => c.name === "Plugins");
    expect(plugins).toMatchObject({ level: "warn" });
    addsMarketplaceFirst(plugins!.fix!);
    expect(plugins!.fix).not.toMatch(/&&|; claude/);

    const skills = listSkills({ root: repo, home, orchidPlugin: path.join(orchidRoot(), "plugin"), required: ["orchid@orchid"] });
    expect(skills.missing).toEqual(["orchid@orchid"]);
    addsMarketplaceFirst(formatSkills(skills));
  });

  it("orchid init --plugin-source local, doctor and orchid skills add the checkout as the marketplace, not the repo", () => {
    const repo = tempRepo();
    const checkout = tempDir();
    const local = `claude plugin marketplace add ${checkout}`;
    const note = initProject({ root: repo, lsp: false, pluginSource: "local", orchidRoot: checkout }).notes.join("\n");
    expect(note).toContain(`run \`${local}\`, then \`${INSTALL}\``);
    expect(note).not.toContain(ADD);

    const home = tempDir();
    const fix = projectChecks({ root: repo, home, env: {}, shell: { run: () => ({ code: 1, stdout: "", stderr: "" }) } as never }).find((c) => c.name === "Plugins")!.fix!;
    const skills = formatSkills(listSkills({ root: repo, home, required: ["orchid@orchid"] }));
    for (const text of [fix, skills]) {
      expect(text.indexOf(local)).toBeGreaterThanOrEqual(0);
      expect(text.indexOf(local)).toBeLessThan(text.indexOf(INSTALL));
      expect(text).not.toContain(ADD);
    }
  });

  it("writes the plugin install command only in src/plugin/plugin.ts", () => {
    const root = orchidRoot();
    const own = path.join("src", "plugin", "plugin.ts");
    // Spelled out as text, as an args array (any plugin), or in a template string.
    const copy = /plugin install|marketplace add|\[\s*"plugin",\s*"(install|marketplace)"|"install",\s*ORCHID_PLUGIN|"marketplace",\s*"add"/;
    const files = [
      ...readdirSync(path.join(root, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).map((f) => path.join("src", f)),
      ...readdirSync(path.join(root, "plugin"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".md")).map((f) => path.join("plugin", f)),
    ];
    const copies = files.filter((f) => path.normalize(f) !== own && copy.test(readFileSync(path.join(root, f), "utf8")));
    expect(copies).toEqual([]);
    // The scan sees the shared module itself, so a broken pattern can't pass by matching nothing.
    expect(copy.test(readFileSync(path.join(root, own), "utf8"))).toBe(true);
  });
});

/** A machine where claude is on PATH and logged in; `fail` makes the step it starts with exit 1. */
function setupShell(fail?: string): Shell & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run(cmd, args) {
      const key = `${cmd === "where" ? "which" : path.basename(cmd)} ${args.join(" ")}`;
      calls.push(key);
      if (fail && key.startsWith(fail)) return { code: 1, stdout: "", stderr: "network unreachable\n" };
      if (cmd === "which" || cmd === "where") return { code: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: "" };
      if (key === "git --version") return { code: 0, stdout: "git version 2.45.1\n", stderr: "" };
      if (key === "claude --version") return { code: 0, stdout: "2.1.211 (Claude Code)\n", stderr: "" };
      if (key === "claude auth status") return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
}

async function setup(fail?: string): Promise<{ text: string; calls: string[] }> {
  const repo = tempRepo();
  const shell = setupShell(fail);
  const out: string[] = [];
  await runCli(["setup", "--yes", "--no-discord"], { cwd: repo, env: { ORCHID_ENV_FILE: path.join(tempDir(), ".env") }, out: (s) => out.push(s), err: (s) => out.push(s), shell, ask: async () => "", echoRuns: false });
  return { text: out.join("\n"), calls: shell.calls };
}

describe("orchid setup's plugin install says what failed and every step still to run", () => {
  it("installs both steps and says the plugin is installed", async () => {
    const { text, calls } = await setup();
    expect(calls).toEqual(expect.arrayContaining([ADD, INSTALL]));
    expect(text).toContain("Plugin orchid@orchid is installed for this project.");
    expect(text).not.toContain("Could not");
  });

  it("when adding the marketplace fails, prints both steps in order and does not say it is installed", async () => {
    const { text, calls } = await setup(ADD);
    expect(calls).not.toContain(INSTALL);
    expect(text).toContain("Could not add the marketplace (network unreachable). Run these yourself, in order:");
    expect(text).toContain(`  ${ADD}\n  ${INSTALL}`);
    expect(text).not.toContain("is installed");
  });

  it("when installing fails, prints the install step and does not say it is installed", async () => {
    const { text } = await setup(INSTALL);
    expect(text).toContain(`Could not install the plugin (network unreachable). Run these yourself, in order:\n  ${INSTALL}`);
    // The marketplace step already ran, so the steps to run are the install alone.
    const block = text.slice(text.indexOf("Could not install"));
    expect(block.slice(0, block.indexOf("\n\n"))).not.toContain(ADD);
    expect(text).not.toContain("is installed");
  });
});
