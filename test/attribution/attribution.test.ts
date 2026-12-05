import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyClaudeAttribution, attributionConfig, branchCreditLines, claudeAttributionProblem, creditLines, withViaOrchid } from "../../src/attribution/attribution.js";
import { loadConfig } from "../../src/config.js";
import { initProject } from "../../src/init.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { reviewGates } from "../../src/ledger/review.js";
import { openWarnings } from "../../src/ledger/warnings.js";
import { projectChecks } from "../../src/setup/doctor.js";
import { FakeSessionProbe, git, tempRepo } from "../helpers.js";

const OFF = { claude: false, orchid: false };
const CLAUDE_TRAILER = "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>";

describe("attribution switches", () => {
  it("default to on, and take only true or false", () => {
    expect(loadConfig(tempRepo()).attribution).toEqual({ claude: true, orchid: true });
    expect(attributionConfig({ claude: false })).toEqual({ claude: false, orchid: true });
    expect(() => attributionConfig({ orchid: "no" })).toThrow(/attribution.orchid must be true or false/);
  });

  it("set Claude Code's own attribution setting: none when off, its default (no key) when on", () => {
    const settings = { hooks: {}, attribution: { commit: "x" } };
    expect(applyClaudeAttribution(settings, { claude: false })).toEqual({ hooks: {}, attribution: { commit: "", pr: "", sessionUrl: false } });
    expect(applyClaudeAttribution(settings, { claude: true })).toEqual({ hooks: {} });
  });

  it("are written by init to .claude/settings.json and checked by doctor", () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ attribution: { claude: false, orchid: true } }));
    initProject({ root: repo });
    const settings = () => JSON.parse(readFileSync(path.join(repo, ".claude", "settings.json"), "utf8"));
    expect(settings().attribution).toEqual({ commit: "", pr: "", sessionUrl: false });
    expect(claudeAttributionProblem(repo, { claude: false })).toBeUndefined();
    expect(projectChecks({ root: repo, env: {}, shell: { run: () => ({ code: 1, stdout: "", stderr: "" }) } as never }).find((c) => c.name === "Attribution")).toMatchObject({ level: "ok" });

    // Switched back on: the next init removes the key, so Claude Code's default applies again.
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ attribution: { claude: true, orchid: true } }));
    expect(projectChecks({ root: repo, env: {}, shell: { run: () => ({ code: 1, stdout: "", stderr: "" }) } as never }).find((c) => c.name === "Attribution")).toMatchObject({ level: "warn", fix: expect.stringMatching(/orchid init/) });
    initProject({ root: repo });
    expect(settings()).not.toHaveProperty("attribution");
  });

  it("add \"via Orchid\" once, only while attribution.orchid is on", () => {
    expect(withViaOrchid("Reverts PR #4.", { orchid: true })).toBe("Reverts PR #4.\n\nvia Orchid");
    expect(withViaOrchid("Reverts PR #4.\n\nvia Orchid", { orchid: true })).toBe("Reverts PR #4.\n\nvia Orchid");
    expect(withViaOrchid("Reverts PR #4.", { orchid: false })).toBe("Reverts PR #4.");
  });

  it("find credit lines whose switch is off", () => {
    const text = `feat: x\n\n${CLAUDE_TRAILER}\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nClaude-Session: https://claude.ai/code/session_1\nvia Orchid\nCo-Authored-By: Sam <sam@example.com>`;
    expect(creditLines(text, OFF).map((c) => [c.switch, c.line])).toEqual([
      ["claude", 3],
      ["claude", 4],
      ["claude", 5],
      ["orchid", 6],
    ]);
    expect(creditLines(text, { claude: true, orchid: false }).map((c) => c.switch)).toEqual(["orchid"]);
    expect(creditLines(text, { claude: true, orchid: true })).toEqual([]);
  });

  it("flag credit lines in the branch's commits as warnings at done (gate attribution)", () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ attribution: { claude: false, orchid: true } }));
    mkdirSync(path.join(repo, ".orchid"), { recursive: true });
    git(repo, "checkout", "-q", "-b", "orchid/parser");
    git(repo, "commit", "-q", "--allow-empty", "-m", `feat: tokens\n\n${CLAUDE_TRAILER}`);
    expect(branchCreditLines(repo, OFF)).toMatchObject([{ switch: "claude", subject: "feat: tokens", text: CLAUDE_TRAILER }]);
    const ledger = new Project(projectPaths(repo, {}), new FakeSessionProbe()).ledger;
    const task = ledger.addTask({ id: "T1", title: "Tokens", status: "verifying" });
    expect(reviewGates(ledger, loadConfig(repo), task, repo)).toBeUndefined();
    const warnings = openWarnings(ledger, "T1").filter((w) => w.rule === "attribution");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toMatch(/is a Claude Code credit line in commit [0-9a-f]{7} \("feat: tokens"\)/);
    // Reworded without the line: the warning drops out.
    git(repo, "commit", "-q", "--amend", "--allow-empty", "-m", "feat: tokens");
    reviewGates(ledger, loadConfig(repo), task, repo);
    expect(openWarnings(ledger, "T1").filter((w) => w.rule === "attribution")).toEqual([]);
  });
});
