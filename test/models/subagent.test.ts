import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { DEFAULT_TIERS } from "../../src/models/config.js";
import { SPAWN_MODEL_REFUSAL, spawnModelRefusal } from "../../src/models/pick.js";
import { envModelOverride, settingsModelOverride, subagentModelEnv } from "../../src/models/subagent.js";
import { tempDir } from "../helpers.js";

const models = { tiers: DEFAULT_TIERS, roles: {}, floor: "strong" as const, criticalAreas: [], allowTop: false };
const withModels = { ...DEFAULT_CONFIG, models };

function writeEnv(file: string, env: Record<string, string>): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ env }));
}

/** A home and a project folder with no settings, and the env that names the home. */
function place() {
  const home = tempDir();
  const project = tempDir();
  return { home, project, env: { HOME: home } as NodeJS.ProcessEnv };
}

describe("subagentModelEnv (#256)", () => {
  it("without models, changes nothing", () => {
    expect(subagentModelEnv(DEFAULT_CONFIG)).toEqual({});
  });

  it("with models, forces subagents onto the session's model and clears the variables that would pick another", () => {
    const env = subagentModelEnv(withModels);
    expect(env).toEqual({
      CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
      CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP: "1",
      CLAUDE_CODE_SUBAGENT_MODEL: undefined,
      CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: undefined,
    });
    // The keys are present, so a spread over process.env clears an inherited value.
    expect("CLAUDE_CODE_SUBAGENT_MODEL" in env && "CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL" in env).toBe(true);
  });
});

describe("settingsModelOverride (#256)", () => {
  it("finds nothing when no settings file sets a subagent model variable", () => {
    const p = place();
    writeEnv(path.join(p.home, ".claude", "settings.json"), { OTHER: "1" });
    expect(settingsModelOverride([p.project], p.env, p.home)).toBeUndefined();
  });

  it("names the variable and file when user, project or local settings set a subagent model", () => {
    for (const [where, key, value] of [
      ["user", "CLAUDE_CODE_SUBAGENT_MODEL", "haiku"],
      ["project", "CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL", "sonnet"],
      ["local", "CLAUDE_CODE_SUBAGENT_MODEL", "claude-haiku-5-5"],
    ] as const) {
      const p = place();
      const file = where === "user" ? path.join(p.home, ".claude", "settings.json") : path.join(p.project, ".claude", where === "project" ? "settings.json" : "settings.local.json");
      writeEnv(file, { [key]: value });
      expect(settingsModelOverride([p.project], p.env, p.home), where).toEqual({ key, file });
    }
  });

  it("reads the env of ~/.claude.json and follows CLAUDE_CONFIG_DIR", () => {
    const p = place();
    writeFileSync(path.join(p.home, ".claude.json"), JSON.stringify({ env: { CLAUDE_CODE_SUBAGENT_MODEL: "haiku" } }));
    expect(settingsModelOverride([p.project], p.env, p.home)?.file).toBe(path.join(p.home, ".claude.json"));

    const q = place();
    const configDir = tempDir();
    writeEnv(path.join(configDir, "settings.json"), { CLAUDE_CODE_SUBAGENT_MODEL: "haiku" });
    expect(settingsModelOverride([q.project], { ...q.env, CLAUDE_CONFIG_DIR: configDir }, q.home)?.file).toBe(path.join(configDir, "settings.json"));
  });

  it("counts a settings file that turns the force or the Explore cap off, and not one that keeps them on", () => {
    for (const [key, value, found] of [
      ["CLAUDE_CODE_SUBAGENT_MODEL_FORCE", "0", true],
      ["CLAUDE_CODE_SUBAGENT_MODEL_FORCE", "", true],
      ["CLAUDE_CODE_SUBAGENT_MODEL_FORCE", "true", false],
      ["CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP", "false", true],
      ["CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP", "1", false],
      ["CLAUDE_CODE_SUBAGENT_MODEL", "inherit", false],
      ["CLAUDE_CODE_SUBAGENT_MODEL", "", false],
    ] as const) {
      const p = place();
      writeEnv(path.join(p.project, ".claude", "settings.json"), { [key]: value });
      expect(settingsModelOverride([p.project], p.env, p.home) !== undefined, `${key}=${value}`).toBe(found);
    }
  });

  it("ignores a settings file that doesn't parse, as Claude Code does", () => {
    const p = place();
    mkdirSync(path.join(p.project, ".claude"));
    writeFileSync(path.join(p.project, ".claude", "settings.json"), "{ not json");
    expect(settingsModelOverride([p.project], p.env, p.home)).toBeUndefined();
  });
});

describe("envModelOverride (#256)", () => {
  it("names a variable in the session's own environment that would move a subagent off its model", () => {
    expect(envModelOverride({ CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" })).toBeUndefined();
    expect(envModelOverride({})).toBe("CLAUDE_CODE_SUBAGENT_MODEL_FORCE");
    expect(envModelOverride({ CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1", CLAUDE_CODE_SUBAGENT_MODEL: "haiku" })).toBe("CLAUDE_CODE_SUBAGENT_MODEL");
    expect(envModelOverride({ CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1", CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: "sonnet" })).toBe("CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL");
  });
});

describe("spawnModelRefusal with a place (#256)", () => {
  it("refuses a spawn while a settings file would set a subagent's model, naming the variable and file", () => {
    const p = place();
    const file = path.join(p.project, ".claude", "settings.json");
    writeEnv(file, { CLAUDE_CODE_SUBAGENT_MODEL: "haiku" });
    const where = { dirs: [p.project], env: p.env, home: p.home };
    const reason = spawnModelRefusal(withModels, "Agent", { subagent_type: "feature-dev:code-reviewer", prompt: "x" }, where);
    expect(reason).toContain("CLAUDE_CODE_SUBAGENT_MODEL");
    expect(reason).toContain(file);
    // Its own model is still refused first, with the clear message.
    expect(spawnModelRefusal(withModels, "Agent", { prompt: "x", model: "haiku" }, where)).toBe(SPAWN_MODEL_REFUSAL);
    // Without models, nothing is read and nothing is refused.
    expect(spawnModelRefusal(DEFAULT_CONFIG, "Agent", { prompt: "x" }, where)).toBeUndefined();
    // Other tools pass.
    expect(spawnModelRefusal(withModels, "Bash", { command: "ls" }, where)).toBeUndefined();
  });

  it("passes a spawn when no settings file sets a subagent model", () => {
    const p = place();
    expect(spawnModelRefusal(withModels, "Task", { subagent_type: "claude-code-guide", prompt: "x" }, { dirs: [p.project], env: p.env, home: p.home })).toBeUndefined();
  });
});
