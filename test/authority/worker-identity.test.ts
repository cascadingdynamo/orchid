import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { actor, tagWorkerCommand, untagWorkerCommand } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { independenceProblem } from "../../src/streams/verify.js";
import { addWorktree, tempRepo } from "../helpers.js";

/** The caller as actor() names it from an environment alone (no socket binding). */
// Plain unit calls: Orchid has checked and no supervisor runs, unless the case says otherwise.
const actorEnv = (env: NodeJS.ProcessEnv, where?: Parameters<typeof actor>[1]) => actor({ env }, { supervised: () => false, ...where });

async function hook(cwd: string, payload: Record<string, unknown>, env: NodeJS.ProcessEnv) {
  const out: string[] = [];
  await runCli(["hook", "pre-tool-use"], { cwd, env, out: (t) => out.push(t), err: () => {}, stdin: async () => JSON.stringify({ cwd, session_id: "s1", ...payload }) });
  const text = out.join("\n");
  return text ? JSON.parse(text).hookSpecificOutput : undefined;
}

const ORCH = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "orch-1", ORCHID_SUPERVISED: "1" };

describe("a worker's commands carry its own identity", () => {
  it("tags once and untags exactly Orchid's tag", () => {
    const ids = { session: "sub-1", agent: "w1" };
    const t = tagWorkerCommand("orchid status", ids);
    expect(t).toBe("export ORCHID_ROLE=worker ORCHID_SESSION_ID='sub-1' ORCHID_AGENT_ID='w1'\norchid status");
    expect(tagWorkerCommand(t, ids)).toBe(t);
    expect(untagWorkerCommand(t, ids)).toBe("orchid status");
    // Another agent's tag is not taken off: it is judged (and refused) as written.
    expect(untagWorkerCommand(tagWorkerCommand("x", { session: "sub-2" }), ids)).toContain("sub-2");
  });

  it("the shell runs the tagged command with the worker's variables", () => {
    const t = tagWorkerCommand("echo $ORCHID_ROLE $ORCHID_SESSION_ID $ORCHID_AGENT_ID", { session: "sub-1", agent: "w1" });
    expect(execFileSync("bash", ["-c", t], { env: { ...process.env, ...ORCH }, encoding: "utf8" }).trim()).toBe("worker sub-1 w1");
  });

  it("the PreToolUse hook tags a worker's Bash command", async () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l.registerAgent({ id: "w1", role: "worker", session_id: "sub-1", worktree_path: wt });
    l.close();
    const r = await hook(wt, { agent_id: "sub-1", tool_name: "Bash", tool_input: { command: "orchid status" } }, ORCH);
    expect(r?.updatedInput?.command).toBe("export ORCHID_ROLE=worker ORCHID_SESSION_ID='sub-1' ORCHID_AGENT_ID='w1'\norchid status");
    const o = await hook(repo, { tool_name: "Bash", tool_input: { command: "orchid status" } }, ORCH);
    expect(o?.updatedInput).toBeUndefined();
  });

  it("names the worker from the ledger wherever it runs, so cd to the main checkout does not make it the orchestrator", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    const agents = () => [{ id: "w1", role: "worker", session_id: "sub-1", worktree_path: wt }];
    const env = { ...ORCH, ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "sub-1", ORCHID_AGENT_ID: "w1" };
    expect(actorEnv(env, { agents, root: repo, cwd: repo })).toMatchObject({ kind: "worker", agent: "w1" });
  });

  it("independence refuses a worker Orchid cannot name, and the worker that did the task", () => {
    const repo = tempRepo();
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l.registerAgent({ id: "w1", role: "worker", session_id: "sub-1", task_id: "T1" });
    l.addTask({ id: "T1", title: "x", owner_agent: "w1" });
    const task = l.getTask("T1")!;
    expect(independenceProblem(l, task, { kind: "worker", id: "worker", session: "sub-9" })).toMatch(/cannot tell which agent/);
    expect(independenceProblem(l, task, actorEnv({ ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "sub-1" }, { agents: () => l.listAgents() }))).toMatch(/worked on T1/);
    l.close();
  });
});
