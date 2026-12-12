import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { initProject } from "../../src/init.js";
import { pluginInstallCommands, pluginInstallSteps } from "../../src/plugin/plugin.js";
import { projectChecks } from "../../src/setup/doctor.js";
import { formatSkills, listSkills } from "../../src/skills/skills.js";
import { orchidRoot } from "../../src/update/update.js";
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
    expect(pluginInstallSteps("orchid@orchid").map((a) => `claude ${a.join(" ")}`)).toEqual([ADD, INSTALL]);
    expect(pluginInstallCommands(["pdf@official"])).toBe("claude plugin install pdf@official --scope project");
  });

  it("orchid init's note, doctor's Plugins fix and orchid skills all add the marketplace before installing", () => {
    const repo = tempRepo();
    const report = initProject({ root: repo, lsp: false });
    addsMarketplaceFirst(report.notes.join("\n"));

    const home = tempDir();
    const plugins = projectChecks({ root: repo, home, env: {}, shell: { run: () => ({ code: 1, stdout: "", stderr: "" }) } as never }).find((c) => c.name === "Plugins");
    expect(plugins).toMatchObject({ level: "warn" });
    addsMarketplaceFirst(plugins!.fix!);

    const skills = listSkills({ root: repo, home, orchidPlugin: path.join(orchidRoot(), "plugin"), required: ["orchid@orchid"] });
    expect(skills.missing).toEqual(["orchid@orchid"]);
    addsMarketplaceFirst(formatSkills(skills));
  });

  it("writes the plugin install command only in src/plugin/plugin.ts", () => {
    const src = path.join(orchidRoot(), "src");
    const copies = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && path.normalize(f) !== path.join("plugin", "plugin.ts"))
      .filter((f) => /plugin install|marketplace add|"install", ORCHID_PLUGIN|"marketplace", "add"/.test(readFileSync(path.join(src, f), "utf8")));
    expect(copies).toEqual([]);
  });
});
