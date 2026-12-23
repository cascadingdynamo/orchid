import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, vi } from "vitest";
import { forgetAllSessions, OWNER, worktreesRoot } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import type { ToolPermission } from "../../src/supervisor/session.js";
import { git, tempRepo, testEnv, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

/**
 * #708: the owner stops Orchid, answers in the terminal and starts it again. The class: a decision
 * tied to the worker that asked, lost or misapplied when another takes over. Every command here goes
 * through the session's own canUseTool and, once allowed, really runs.
 */
export async function approvalWorld(config: OrchidConfig = DEFAULT_CONFIG, sandboxed = true, approvalWaitMs = 0) {
  // Native Windows has no sandbox: a worker runs only what workerBash lists, so the owner here listed the deletes these ask about.
  if (process.platform === "win32") config = { ...config, workerBash: [...new Set([...config.workerBash, "rm"])] };
  const repo = tempRepo();
  let project = testProject(repo);
  let { ledger } = project;
  const place = path.join(worktreesRoot(repo), "s1");
  git(repo, "worktree", "add", "-q", "-b", "orchid/s1", place);
  ledger.addStream({ id: "s1", display_name: "Parser", branch: "orchid/s1" });
  ledger.addTask({ id: "T1", title: "Parse it", status: "running", stream_id: "s1" });
  ledger.addTask({ id: "T2", title: "Print it", status: "running", stream_id: "s1" });
  // Each session stays open until it is stopped, as one whose command waits on the owner does.
  const runner = new FakeSessionRunner((_m, s) => (s.options.env.ORCHID_ROLE === "worker" ? new Promise<void>(() => {}) : undefined));
  if (!sandboxed) runner.support = { supported: false, missing: ["bwrap"], reason: "the sandbox needs bwrap, which is not installed" };
  const make = () => testSupervisor({ project, config, runner, idleCheckMs: 10, approvalWaitMs, approvalPollMs: 5, pluginDir: path.resolve("plugin") });
  let supervisor = make();
  await supervisor.start();
  /** The owner stops Orchid, does `whileStopped` in the terminal and starts it again. */
  const restart = async (whileStopped?: () => void) => {
    await supervisor.stop();
    whileStopped?.();
    supervisor = make();
    await supervisor.start();
  };
  /** Orchid is killed: nothing of its run goes on, and the daemon's next start forgets its sessions. */
  const kill = async (whileStopped?: () => void) => {
    project.close();
    project = testProject(repo);
    ({ ledger } = project);
    forgetAllSessions(ledger);
    whileStopped?.();
    supervisor = make();
    await supervisor.start();
  };
  const session = (id: string) => runner.sessions.filter((s) => s.options.env.ORCHID_AGENT_ID === id).at(-1)!;
  const worker = async (id: string, task = "T1") => {
    ledger.registerAgent({ id, role: "worker", task_id: task, stream_id: "s1", worktree_path: place, status: "queued" });
    await supervisor.startWorker({ agent: id, type: "orchid:implementer", prompt: "Do it." });
  };
  const orchid = async (cwd: string, env: NodeJS.ProcessEnv, args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    if ((await runCli(args, { cwd, env, out: (l) => out.push(l), err: (l) => err.push(l) })) !== 0) throw new Error(err.join("\n"));
    return out.join("\n");
  };
  /** The owner's own terminal. */
  const cli = (...args: string[]) => orchid(repo, testEnv(), args);
  /** The agent runs an orchid command, in its place and under its own session. */
  const as = (id: string, ...args: string[]) => orchid(ledger.getAgent(id)!.worktree_path!, testEnv(session(id).options.env), args);
  const reviewer = async (id: string) => {
    await cli("agent", "register", "--id", id, "--role", "worker", "--kind", "reviewer", "--review", "s1");
    await supervisor.startWorker({ agent: id, type: "orchid:blind-reviewer", prompt: "Review it." });
    return ledger.getAgent(id)!.worktree_path!;
  };
  /** The agent runs `command` in its place: allowed, it really runs. */
  const run = async (id: string, command: string): Promise<ToolPermission> => {
    const r = await session(id).options.canUseTool!("Bash", { command }, {});
    if (r.allow) execFileSync("bash", ["-c", command], { cwd: ledger.getAgent(id)!.worktree_path!, stdio: "ignore" });
    return r;
  };
  const open = () => ledger.listQuestions("open").filter((q) => q.agent_id?.startsWith("approval:"));
  const answer = (id: number, a: string) => () => void ledger.answerQuestion(id, a, OWNER);
  /** The session ends by itself, its work done or cut off. */
  const ends = async (id: string, how: () => void = () => session(id).endTurn()) => {
    const times = () => ledger.eventsSince(0, "worker.ended").filter((e) => e.payload.agent === id).length;
    const before = times();
    how();
    await vi.waitFor(() => expect(times()).toBe(before + 1), { timeout: 8000 });
  };
  return { repo, get project() { return project; }, get ledger() { return ledger; }, place, config, restart, kill, ends, worker, reviewer, run, open, answer, session, cli, as, supervisor: () => supervisor };
}

export const said = (r: ToolPermission) => (r.allow ? "" : r.message);
