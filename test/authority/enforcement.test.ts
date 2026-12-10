import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { enterIdle } from "../../src/actors/idle.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { askOwnerOverride } from "../../src/ledger/override.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { addWorktree, tempRepo } from "../helpers.js";

async function hook(cwd: string, payload: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  await runCli(["hook", "pre-tool-use"], { cwd, env, out: (t) => out.push(t), err: () => {}, stdin: async () => JSON.stringify({ cwd, session_id: "s1", ...payload }) });
  const text = out.join("\n");
  return text ? JSON.parse(text).hookSpecificOutput : undefined;
}

describe("finding 6: the protected paths are enforced for both roles", () => {
  it("the supervisor's permission callback denies a worker's edit outside its worktree or of the owner's files", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    const asWorker = (file: string) => decidePermission("Write", { file_path: file, content: "x" }, { agentId: "sub-1", worktree: wt, root: repo }, DEFAULT_CONFIG);
    expect(asWorker(path.join(wt, "src/a.ts"))).toEqual({ allow: true });
    expect(asWorker(path.join(repo, "orchid.config.json"))).toMatchObject({ allow: false });
    expect(asWorker(path.join(wt, ".claude/settings.local.json"))).toMatchObject({ allow: false });
    const asOrchestrator = decidePermission("Write", { file_path: path.join(repo, "orchid.config.json"), content: "{}" }, { root: repo }, DEFAULT_CONFIG);
    expect(asOrchestrator).toMatchObject({ allow: false });
  });

  it("the PreToolUse hook denies a worker's edit of the main checkout's config", async () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    writeFileSync(path.join(repo, "orchid.config.json"), "{}");
    const denied = await hook(wt, { agent_id: "sub-1", tool_name: "Edit", tool_input: { file_path: path.join(repo, "orchid.config.json"), old_string: "{}", new_string: '{"gates":{}}' } });
    expect(denied?.permissionDecision).toBe("deny");
    const ok = await hook(wt, { agent_id: "sub-1", tool_name: "Write", tool_input: { file_path: path.join(wt, "src/a.ts"), content: "x" } });
    expect(ok?.permissionDecision).not.toBe("deny");
  });
});

describe("finding 10: no worker starts in Idle, even past canUseTool", () => {
  it("the spawn hook refuses in Idle", async () => {
    const repo = tempRepo();
    const out: string[] = [];
    await runCli(["agent", "register", "--role", "worker", "--task", "T1"], { cwd: repo, env: {}, out: (t) => out.push(t), err: () => {} });
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    enterIdle(l, "owner");
    l.close();
    const r = await hook(repo, { tool_name: "Agent", tool_input: { prompt: `[orchid:${out[0]}] go` } });
    expect(r?.permissionDecision).toBe("deny");
    expect(r?.permissionDecisionReason).toMatch(/[Ii]dle/);
  });
});

describe("question volume: close_verify asks once per issue", () => {
  it("a new set of unchecked points cancels the open question and asks one new one (its key never changes, #451)", () => {
    const ledger = new Ledger(":memory:");
    const a = askOwnerOverride(ledger, "closecheck:T1", "k1", "Close #7 with 2 points unchecked?", "reject", "Keep it open.");
    const b = askOwnerOverride(ledger, "closecheck:T1", "k2", "Close #7 with 1 point unchecked?", "reject", "Keep it open.");
    expect(b.id).not.toBe(a.id);
    expect(ledger.listQuestions("open").map((q) => q.id)).toEqual([b.id]);
    expect(ledger.getQuestion(a.id)).toMatchObject({ status: "cancelled", override_key: "k1" });
    expect(b.override_key).toBe("k2");
  });
});
