import { writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Guard (#256 review, Windows CI time): the model checks run on every PreToolUse hook and every
 * permission decision, so they must cost nothing on calls they don't apply to. Only a spawn (Agent,
 * Task) while `models` is set reaches them: the hook's call site and spawnModelRefusal are both
 * gated on the call before any read of settings files or the environment. Removing either gate
 * makes a spy below run for a non-spawn tool.
 */
const calls = vi.hoisted(() => ({ refusal: 0, settings: 0, env: 0 }));

vi.mock("../../src/models/pick.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/models/pick.js")>();
  return { ...real, spawnModelRefusal: (...a: Parameters<typeof real.spawnModelRefusal>) => (calls.refusal++, real.spawnModelRefusal(...a)) };
});
vi.mock("../../src/models/subagent.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/models/subagent.js")>();
  return {
    ...real,
    settingsModelOverride: (...a: Parameters<typeof real.settingsModelOverride>) => (calls.settings++, real.settingsModelOverride(...a)),
    envModelOverride: (...a: Parameters<typeof real.envModelOverride>) => (calls.env++, real.envModelOverride(...a)),
  };
});

const { loadConfig } = await import("../../src/config.js");
const { preToolUse } = await import("../../src/hooks/handlers.js");
const { spawnModelRefusal } = await import("../../src/models/pick.js");
const { decidePermission } = await import("../../src/supervisor/permissions.js");
const { tempRepo, testProject } = await import("../helpers.js");

function setup(models: boolean) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(models ? { models: {}, requireLedgerEntryForAgents: false } : { requireLedgerEntryForAgents: false }));
  const project = testProject(repo);
  const config = loadConfig(repo);
  const ctx = { project, config, env: { ORCHID_SUPERVISED: "1", ORCHID_ROLE: "orchestrator", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" }, cwd: repo };
  return { repo, project, config, ctx };
}

const NOT_SPAWNS: [string, Record<string, unknown>][] = [
  ["Read", { file_path: "a.md" }],
  ["Grep", { pattern: "x" }],
  ["Bash", { command: "ls" }],
  ["Edit", { file_path: "ROADMAP.md", old_string: "a", new_string: "b" }],
  ["WebFetch", { url: "https://example.com/", prompt: "x" }],
];

describe("model checks cost nothing on calls they don't judge (#256 review)", () => {
  beforeEach(() => {
    calls.refusal = calls.settings = calls.env = 0;
  });

  it("the PreToolUse hook reaches no model check for a tool that isn't a spawn, with models set", () => {
    const t = setup(true);
    for (const [tool_name, tool_input] of NOT_SPAWNS) preToolUse({ tool_name, tool_input, cwd: t.repo, session_id: "o1" }, t.ctx);
    expect(calls).toEqual({ refusal: 0, settings: 0, env: 0 });
  });

  it("the hook reaches no model check for a spawn without models set", () => {
    const t = setup(false);
    preToolUse({ tool_name: "Agent", tool_input: { subagent_type: "Explore", prompt: "look" }, cwd: t.repo, session_id: "o1" }, t.ctx);
    expect(calls).toEqual({ refusal: 0, settings: 0, env: 0 });
  });

  it("spawnModelRefusal reads nothing for a tool that isn't a spawn, and the permission callback never asks it", () => {
    const t = setup(true);
    for (const [tool, input] of NOT_SPAWNS) {
      expect(spawnModelRefusal(t.config, tool, input, { dirs: [t.repo], env: {} })).toBeUndefined();
      decidePermission(tool, input, { root: t.repo, cwd: t.repo, env: {} }, t.config);
    }
    expect(calls.settings).toBe(0);
    expect(calls.env).toBe(0);
    expect(calls.refusal).toBe(NOT_SPAWNS.length);
  });

  it("a spawn with models set is judged: the checks still run where they apply", () => {
    const t = setup(true);
    preToolUse({ tool_name: "Agent", tool_input: { subagent_type: "Explore", prompt: "look" }, cwd: t.repo, session_id: "o1" }, t.ctx);
    expect(calls.refusal).toBe(1);
    expect(calls.settings).toBe(1);
    expect(calls.env).toBe(1);
    // The Task tool name is a spawn as well.
    preToolUse({ tool_name: "Task", tool_input: { subagent_type: "Explore", prompt: "look" }, cwd: t.repo, session_id: "o1" }, t.ctx);
    expect(calls).toEqual({ refusal: 2, settings: 2, env: 2 });
  });
});
