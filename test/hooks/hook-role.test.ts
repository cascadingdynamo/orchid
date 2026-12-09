import { describe, expect, it } from "vitest";
// The CLI first: it settles the config/handlers import order, as the app does.
import "../../src/cli/app.js";
import { hookRole, type HookContext } from "../../src/hooks/handlers.js";
import { addWorktree, tempRepo } from "../helpers.js";

const ctx = (root: string, env: NodeJS.ProcessEnv) => ({ env, cwd: root, project: { paths: { root } } }) as unknown as HookContext;

describe("hookRole", () => {
  it("takes the supervisor's role as it is, and an unknown role as a worker's, wherever it runs (#105)", () => {
    const repo = tempRepo();
    expect(hookRole({ cwd: repo }, ctx(repo, { ORCHID_ROLE: "orchestrator" }))).toBe("orchestrator");
    expect(hookRole({ cwd: repo }, ctx(repo, { ORCHID_ROLE: "worker" }))).toBe("worker");
    for (const role of ["x", "owner", "Orchestrator"]) expect(hookRole({ cwd: repo }, ctx(repo, { ORCHID_ROLE: role }))).toBe("worker");
  });

  it("tells a session with no role by its folder", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    expect(hookRole({ cwd: repo }, ctx(repo, {}))).toBe("orchestrator");
    expect(hookRole({ cwd: wt }, ctx(repo, {}))).toBe("worker");
    expect(hookRole({ cwd: repo, agent_id: "sub-1" }, ctx(repo, {}))).toBe("worker");
  });
});
