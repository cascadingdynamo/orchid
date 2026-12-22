import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { enterIdle } from "../../src/actors/index.js";
import { worktreesRoot } from "../../src/authority/index.js";
import { runCli, type CliDeps } from "../../src/cli/app.js";
import { WorkerRefused, WorkerStartStopped, type WorkerStart } from "../../src/supervisor/workers.js";
import { tempRepo, testProject } from "../helpers.js";

const ORCHESTRATOR = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "orch-session" };

function setup() {
  const repo = tempRepo();
  const place = path.join(worktreesRoot(repo), "s1");
  mkdirSync(place, { recursive: true });
  const project = testProject(repo);
  const started: WorkerStart[] = [];
  let fail: Error | undefined;
  const workers: CliDeps["workers"] = {
    start: async (req) => {
      if (fail) throw fail;
      started.push(req);
      return { agent: req.agent, type: req.type, session: "w-session", place, sandbox: "sandboxed", startedAt: "now" };
    },
  };
  const orchid = async (env: Record<string, string>, argv: string[], o: { stdin?: string; workers?: CliDeps["workers"] | null } = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, { cwd: repo, env, out: (t) => out.push(t), err: (t) => err.push(t), stdin: async () => o.stdin ?? "", ...(o.workers === null ? {} : { workers: o.workers ?? workers }) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { repo, place, project, ledger: project.ledger, started, orchid, failWith: (e: Error) => (fail = e) };
}

describe("orchid agent start (#106)", () => {
  it("starts a registered worker with its brief from stdin", async () => {
    const t = setup();
    t.ledger.registerAgent({ id: "w1", role: "worker", worktree_path: t.place, status: "queued" });
    const r = await t.orchid(ORCHESTRATOR, ["agent", "start", "w1", "--type", "orchid:implementer", "--prompt", "-"], { stdin: "Build the lexer.\n" });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(t.started).toEqual([{ agent: "w1", type: "orchid:implementer", prompt: "Build the lexer.\n" }]);
    expect(r.out).toBe(`w1 started as orchid:implementer in ${t.place}. Its result comes to you as a message when it finishes.`);
  });

  it.each(["ready", "running", "planned"] as const)("needs a reason in warn mode before starting a %s task ahead of its prerequisite", async (status) => {
    const t = setup();
    t.ledger.addTask({ id: "base", title: "Lexer", status: "running" });
    t.ledger.addTask({ id: "next", title: "Parser", status, depends_on: ["base"] });
    t.ledger.registerAgent({ id: "w1", role: "worker", task_id: "next", worktree_path: t.place, status: "queued" });
    const start = ["agent", "start", "w1", "--type", "orchid:implementer", "--prompt", "Build the parser."];
    const refused = await t.orchid(ORCHESTRATOR, start);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/depends on base.*--reason/);
    expect(t.ledger.getTask("next")!.status).toBe(status);
    expect(t.started).toHaveLength(0);
    const reason = "The parser can use a fixture until the lexer lands.";
    expect((await t.orchid(ORCHESTRATOR, [...start, "--reason", reason])).code).toBe(0);
    expect(t.started).toHaveLength(1);
    expect(t.ledger.getTask("next")!.status).toBe("running");
    expect(t.ledger.listEvents({ kind: "warning.overridden" }).at(-1)?.payload).toMatchObject({ rule: "deps", task: "next", reason });
  });

  it("a reason never overrides a blocking prerequisite, and a finished prerequisite needs no reason", async () => {
    const t = setup();
    writeFileSync(path.join(t.repo, "orchid.config.json"), JSON.stringify({ gates: { deps: "block" } }));
    t.ledger.addTask({ id: "base", title: "Lexer", status: "running" });
    t.ledger.addTask({ id: "next", title: "Parser", status: "ready", depends_on: ["base"] });
    t.ledger.registerAgent({ id: "w1", role: "worker", task_id: "next", worktree_path: t.place, status: "queued" });
    const start = ["agent", "start", "w1", "--type", "orchid:implementer", "--prompt", "Build the parser."];
    expect((await t.orchid(ORCHESTRATOR, [...start, "--reason", "I can use a fixture"])).code).toBe(1);
    expect(t.started).toHaveLength(0);
    t.ledger.updateTask("base", { status: "done" });
    expect((await t.orchid(ORCHESTRATOR, start)).code).toBe(0);
    expect(t.started).toHaveLength(1);
  });

  it("is the orchestrator's: a worker cannot start one", async () => {
    const t = setup();
    t.ledger.registerAgent({ id: "w1", role: "worker", worktree_path: t.place, status: "queued" });
    const r = await t.orchid({ ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "x" }, ["agent", "start", "w1", "--type", "orchid:implementer", "--prompt", "go"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/Workers do not start workers/);
    expect(t.started).toEqual([]);
  });

  it("needs the daemon, which runs worker sessions", async () => {
    const t = setup();
    t.ledger.registerAgent({ id: "w1", role: "worker", worktree_path: t.place, status: "queued" });
    const r = await t.orchid(ORCHESTRATOR, ["agent", "start", "w1", "--type", "orchid:implementer", "--prompt", "go"], { workers: null });
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/only while Orchid supervises this project/);
  });

  it("passes the same gate as a spawn: a worker that is not queued does not start", async () => {
    const t = setup();
    t.ledger.registerAgent({ id: "w1", role: "worker", worktree_path: t.place, status: "running" });
    const r = await t.orchid(ORCHESTRATOR, ["agent", "start", "w1", "--type", "orchid:implementer", "--prompt", "go"]);
    expect(r.code).toBe(1);
    expect(r.err).toBe("Refused: agent w1 is running, not queued. Register a new worker for a new start.");
    expect(t.started).toEqual([]);
    expect(t.ledger.listEvents({ kind: "worker.refused" }).map((e) => e.payload)).toEqual([{ agent: "w1", type: "orchid:implementer", reason: "agent w1 is running, not queued. Register a new worker for a new start." }]);
  });

  it.each(["Idle", "worker pool"])("never prints Refused: Refused when %s holds a start (#334)", async (source) => {
    const t = setup();
    t.ledger.registerAgent({ id: "w1", role: "worker", worktree_path: t.place, status: "queued" });
    if (source === "Idle") enterIdle(t.ledger, "owner");
    else t.failWith(new WorkerRefused("Refused: No worker available."));
    const r = await t.orchid(ORCHESTRATOR, ["agent", "start", "w1", "--type", "orchid:implementer", "--prompt", "go"]);
    expect(r.code).toBe(1);
    expect(r.err).not.toContain("Refused: Refused");
    expect(r.err).toMatch(source === "Idle" ? /^Refused: Orchid is idle, so starting a worker waits/ : /^Refused: No worker available\.$/);
    expect(t.started).toEqual([]);
  });

  it("refuses an empty brief", async () => {
    const t = setup();
    t.ledger.registerAgent({ id: "w1", role: "worker", worktree_path: t.place, status: "queued" });
    const r = await t.orchid(ORCHESTRATOR, ["agent", "start", "w1", "--type", "orchid:implementer", "--prompt", "-"], { stdin: "  \n" });
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/The brief is empty/);
  });

  it("puts the task back when the session cannot start", async () => {
    const t = setup();
    t.ledger.addTask({ id: "T1", title: "Lexer", status: "ready" });
    t.ledger.registerAgent({ id: "w1", role: "worker", task_id: "T1", worktree_path: t.place, status: "queued" });
    t.failWith(new WorkerRefused("No worker type orchid:nope."));
    const r = await t.orchid(ORCHESTRATOR, ["agent", "start", "w1", "--type", "orchid:nope", "--prompt", "go"]);
    expect(r.code).toBe(1);
    expect(r.err).toBe("Refused: No worker type orchid:nope.");
    // The gate moved it to running; the failed start moved it back.
    expect(t.ledger.listEvents({ kind: "task.updated" }).map((e) => (e.payload.to as { status?: string }).status)).toEqual(["running", "ready"]);
    expect(t.ledger.getTask("T1")!.status).toBe("ready");
  });

  it("says a start Orchid stopped midway was not started, once", async () => {
    const t = setup();
    t.ledger.registerAgent({ id: "wa", role: "worker", worktree_path: t.place, status: "queued" });
    t.failWith(new WorkerStartStopped("wa"));
    const r = await t.orchid(ORCHESTRATOR, ["agent", "start", "wa", "--type", "orchid:implementer", "--prompt", "go"]);
    expect(r.code).toBe(1);
    expect(r.err).toBe("Not started: Orchid stopped while wa was starting.");
  });

  it("says a start that failed after it was let through was not started, with the reason", async () => {
    const t = setup();
    t.ledger.registerAgent({ id: "wa", role: "worker", worktree_path: t.place, status: "queued" });
    t.failWith(new Error("the socket folder is full"));
    const r = await t.orchid(ORCHESTRATOR, ["agent", "start", "wa", "--type", "orchid:implementer", "--prompt", "go"]);
    expect(r.code).toBe(1);
    expect(r.err).toBe("Not started: the socket folder is full");
  });
});
