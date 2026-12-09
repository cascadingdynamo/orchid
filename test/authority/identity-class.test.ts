import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { actor, forgetAllSessions, isAgentLabel, isReservedTag, recordSession, sessionRecord, type BoundCaller } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { runThroughDaemon } from "../../src/cli/agent-client.js";
import { runCli } from "../../src/cli/app.js";
import { agentCliHandler } from "../../src/daemon/agent-call.js";
import { serveAgents, type AgentServer } from "../../src/daemon/rpc.js";
import { FakeIssueSource, syncIssues } from "../../src/github/issues.js";
import { agentIdProblem, Ledger } from "../../src/ledger/ledger.js";
import { streamLane, taskLane } from "../../src/streams/lane.js";
import { tempDir, tempRepo, testLedger, testQueue } from "../helpers.js";

/**
 * #317 class 5, as one class (docs/decisions/2026-12-09-identity-from-orchids-records.md): who
 * calls and which lane a stream works in come from Orchid's records, never from what the caller
 * says. Each test is a caller claiming more than it is; each must act as the real caller or be
 * refused.
 */

const servers: AgentServer[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
});

const RUNNING = { running: true as const, pid: process.pid, token: null, discord: false, at: new Date().toISOString(), cgroup: null };
const ledgerOf = (repo: string) => testLedger(path.join(repo, ".orchid", "orchid.db"));

/** A project with workers A and B registered, each on its own task. */
function world() {
  const repo = tempRepo();
  const l = ledgerOf(repo);
  l.addTask({ id: "T1", title: "Parse", status: "running" });
  l.addTask({ id: "T2", title: "Lex", status: "running" });
  l.registerAgent({ role: "worker", id: "A", task_id: "T1", session_id: "s-A", status: "running" });
  l.registerAgent({ role: "worker", id: "B", task_id: "T2", session_id: "s-B", status: "running" });
  l.close();
  return repo;
}

/** A call on a socket the daemon bound to `bound`, with `env` as the calling agent's environment. */
async function onSocket(repo: string, bound: BoundCaller | (() => BoundCaller | undefined), argv: string[], env: NodeJS.ProcessEnv) {
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\orchid-test-${randomUUID()}` : path.join(tempDir(), "run", "s.sock");
  const server = await serveAgents(socket, agentCliHandler(repo, { jobs: testQueue(path.join(tempDir(), "jobs.db")), jobPollMs: 10 }), { bound });
  servers.push(server);
  const out: string[] = [];
  const err: string[] = [];
  const code = await runThroughDaemon(argv, { cwd: repo, env: { PATH: process.env.PATH, ORCHID_DAEMON_SOCKET: server.path, ...env }, out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A process of an agent session run in place (a hook, say), while a supervisor runs. */
async function inSession(repo: string, argv: string[], env: NodeJS.ProcessEnv) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd: repo, env: { PATH: process.env.PATH, ORCHID_SUPERVISED: "1", ...env }, out: (t) => out.push(t), err: (t) => err.push(t), supervision: () => RUNNING });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** Who a checkpoint's carried-over question was asked as: the caller, as Orchid named it. */
const lastAsker = (repo: string) => {
  const l = ledgerOf(repo);
  try {
    return l.listQuestions().at(-1)?.agent_id;
  } finally {
    l.close();
  }
};

const CLAIMS_ORCHESTRATOR = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch", ORCHID_ACTOR: "orchestrator" };
const CLAIMS_B = { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "s-B", ORCHID_AGENT_ID: "B", ORCHID_TASK_ID: "T2", ORCHID_ACTOR: "B" };

describe("a worker claiming to be the orchestrator acts as itself", () => {
  it("through the daemon: a call on A's socket is A's, whatever it claims", async () => {
    const repo = world();
    const A = { role: "worker", session: "s-A", agent: "A", task: "T1" };
    const start = await onSocket(repo, A, ["agent", "start", "B", "--type", "orchid:implementer", "--prompt", "go"], CLAIMS_ORCHESTRATOR);
    expect(start.code).not.toBe(0);
    expect(start.err).toMatch(/Workers do not start workers/);
    const merge = await onSocket(repo, A, ["stream", "merge", "nope"], CLAIMS_ORCHESTRATOR);
    expect(merge.err).toMatch(/workers do not merge streams/);
    // The checkpoint asks under the caller's own id, never "orchestrator" (#318 item 4).
    const cp = await onSocket(repo, A, ["checkpoint", "--note", "n", "--question", "Ship the parser?"], CLAIMS_ORCHESTRATOR);
    expect(cp.code, cp.err).toBe(0);
    expect(lastAsker(repo)).toBe("A");
  });

  it("through the shared agent.sock: with no orchestrator session running, a call is a nameless worker's", async () => {
    const repo = world();
    const merge = await onSocket(repo, () => undefined, ["stream", "merge", "nope"], CLAIMS_ORCHESTRATOR);
    expect(merge.err).toMatch(/workers do not merge streams/);
  });

  it("in its own process: the orchestrator's role and session id without the session's key name no one (#309)", async () => {
    const repo = world();
    const l = ledgerOf(repo);
    l.startSession("s-orch", "startup");
    const orchKey = recordSession(l, { session: "s-orch", role: "orchestrator" });
    const aKey = recordSession(l, { session: "s-A", role: "worker", agent: "A" });
    l.close();
    // The session id is readable in the ledger; the key is not.
    await inSession(repo, ["checkpoint", "--note", "n", "--question", "Forged one?"], CLAIMS_ORCHESTRATOR);
    expect(lastAsker(repo)).toBe("worker");
    // A's own key with the orchestrator's role: the record says worker A.
    await inSession(repo, ["checkpoint", "--note", "n", "--question", "Forged two?"], { ...CLAIMS_ORCHESTRATOR, ORCHID_SESSION_ID: "s-A", ORCHID_SESSION_KEY: aKey });
    expect(lastAsker(repo)).toBe("A");
    // A made-up session, from anywhere: no record, so a nameless worker.
    await inSession(repo, ["checkpoint", "--note", "n", "--question", "Forged three?"], { ...CLAIMS_ORCHESTRATOR, ORCHID_SESSION_ID: "made-up" });
    expect(lastAsker(repo)).toBe("worker");
    // The orchestrator's own hook holds its key.
    await inSession(repo, ["checkpoint", "--note", "n", "--question", "Real one?"], { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch", ORCHID_SESSION_KEY: orchKey });
    expect(lastAsker(repo)).toBe("orchestrator");
  });
});

describe("a worker claiming to be another worker acts as itself", () => {
  it("through the daemon: a call on A's socket naming B is A's", async () => {
    const repo = world();
    const A = { role: "worker", session: "s-A", agent: "A", task: "T1" };
    const asked = await onSocket(repo, A, ["question", "ask", "Which parser?", "--recommend", "approve", "--why", "y"], CLAIMS_B);
    expect(asked.code, asked.err).toBe(0);
    expect(lastAsker(repo)).toBe("A");
    // Its own task, not the one it names in ORCHID_TASK_ID.
    const posted = await onSocket(repo, A, ["image", "shot.png", "--task", "T2"], CLAIMS_B);
    expect(posted.err).toMatch(/you work on T1/);
  });

  it("in its own process: B's session with A's key names no one", async () => {
    const repo = world();
    const l = ledgerOf(repo);
    const aKey = recordSession(l, { session: "s-A", role: "worker", agent: "A" });
    const bKey = recordSession(l, { session: "s-B", role: "worker", agent: "B" });
    l.close();
    await inSession(repo, ["checkpoint", "--note", "n", "--question", "As B?"], { ...CLAIMS_B, ORCHID_SESSION_KEY: aKey });
    expect(lastAsker(repo)).toBe("worker");
    await inSession(repo, ["checkpoint", "--note", "n", "--question", "As B, really?"], { ...CLAIMS_B, ORCHID_SESSION_KEY: bKey });
    expect(lastAsker(repo)).toBe("B");
  });

  it("names a legacy row under a reserved or malformed id as a plain worker, and says so once (#318 items 1 and 6)", async () => {
    const repo = world();
    const l = ledgerOf(repo);
    l.db.prepare("INSERT INTO agents (id, role, task_id, session_id, status, started_at, updated_at) VALUES ('heal:T7', 'worker', 'T1', 's-tag', 'running', '2026-01-01', '2026-01-01')").run();
    l.close();
    const tagged = await onSocket(repo, { role: "worker", session: "s-tag", agent: "heal:T7" }, ["checkpoint", "--note", "n", "--question", "Tagged?"], {});
    expect(tagged.code, tagged.err).toBe(0);
    expect(tagged.err).toMatch(/note: the agent id "heal:T7" is reserved or not a plain name, so this command runs as "worker"/);
    expect(lastAsker(repo)).toBe("worker");
    const after = ledgerOf(repo);
    expect(after.listEvents({ kind: "authority.reserved_id_declined" })).toHaveLength(1);
    after.close();
    // The same legacy row with an inherited orchestrator role, no supervisor: a worker, not the orchestrator.
    expect(actor({ env: { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-tag" } }, { agents: () => [{ id: "heal:T7", role: "worker", session_id: "s-tag", worktree_path: null }], supervised: () => false })).toMatchObject({
      kind: "worker",
      id: "worker",
      declined: "heal:T7",
    });
  });
});

describe("agent labels are plain, and Orchid's tags fold the way a reader sees them (#318 item 2)", () => {
  it("refuses lookalikes, empty and huge labels, and the role names", () => {
    for (const id of ["heal：T7", "ｈｅａｌ:T7", "ｏｗｎｅｒ", "own​er", "sup‍ervisor", "Owner"]) expect(isReservedTag(id), id).toBe(true);
    for (const id of ["", " ", "w​1", "ｗ1", "оwner", "a".repeat(65), "x".repeat(100_000), "heal:T7"]) expect(isAgentLabel(id), JSON.stringify(id.slice(0, 20))).toBe(false);
    for (const id of ["w1", "worker-3", "impl.T7_b"]) expect(isAgentLabel(id), id).toBe(true);
    for (const id of ["orchestrator", "worker", "Worker"]) expect(agentIdProblem(id), id).toMatch(/the name Orchid gives an agent with no id/);
  });
});

describe("the lane comes from the task, not the caller (#315)", () => {
  it("streamLane takes the tasks' lane and refuses a different --lane or mixed lanes", () => {
    expect(streamLane([{ id: "F", lane: "feature" }], undefined)).toBe("feature");
    expect(streamLane([{ id: "X", lane: "fix" }], "fix")).toBe("fix");
    expect(() => streamLane([{ id: "F", lane: "feature" }], "fix")).toThrow(/--lane fix does not match the lane of F, which is feature/);
    expect(() => streamLane([{ id: "F", lane: "feature" }, { id: "X", lane: "fix" }], undefined)).toThrow(/different lanes/);
    expect(() => streamLane([], "fix")).toThrow(/names none/);
    expect(streamLane([], "feature")).toBe("feature");
    expect(streamLane([], undefined)).toBe("feature");
  });

  it("under fix-only pacing, --lane fix does not get a feature task a stream", async () => {
    const repo = tempRepo();
    const l = ledgerOf(repo);
    l.addTask({ id: "F", title: "Add an export button", status: "ready", lane: "feature" });
    l.addTask({ id: "X", title: "Fix the crash on save", status: "ready", lane: "fix" });
    // 87% of the week used with 4.2 days left: ahead of pace, so only fixes start.
    l.setSetting("usage.window.seven_day", JSON.stringify({ status: "allowed", utilization: 0.87, window: "seven_day", resetsAt: Date.now() + 4.2 * 86_400_000, at: new Date().toISOString(), from: "app" }));
    l.close();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ gates: { slots: "block" } }));
    const orch = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch" };
    const run = async (...argv: string[]) => {
      const err: string[] = [];
      const code = await runCli(argv, { cwd: repo, env: { PATH: process.env.PATH, ...orch }, out: () => {}, err: (t) => err.push(t) });
      return { code, err: err.join("\n") };
    };
    const claimed = await run("stream", "open", "s1", "--lane", "fix", "--task", "F");
    expect(claimed.code).not.toBe(0);
    expect(claimed.err).toMatch(/--lane fix does not match the lane of F, which is feature/);
    // Without the flag, the task's own lane is paced: no slot for feature work.
    const plain = await run("stream", "open", "s1", "--task", "F");
    expect(plain.code).not.toBe(0);
    expect(plain.err).toMatch(/no stream slot for lane feature/);
    const fix = await run("stream", "open", "s2", "--task", "X");
    expect(fix.code, fix.err).toBe(0);
    const after = ledgerOf(repo);
    expect(after.getStream("s2")?.lane).toBe("fix");
    expect(after.getStream("s1")).toBeUndefined();
    after.close();
  });

  it("an unknown lane:<x> issue label falls back to the default lane, logged once", async () => {
    const ledger = new Ledger(":memory:");
    const source = new FakeIssueSource();
    source.add({ number: 5, title: "Add a dark theme", labels: ["orchid", "lane:express"] });
    await syncIssues(ledger, source, "orchid", { fix: {}, feature: {} });
    await syncIssues(ledger, source, "orchid", { fix: {}, feature: {} });
    expect(ledger.getTask("GH-5")?.lane).toBe("feature");
    expect(ledger.listEvents({ kind: "task.lane_label_unknown" })).toHaveLength(1);
    ledger.close();
  });
});

describe("fails closed where Orchid can't tell (review of #351)", () => {
  it("names an agent environment a nameless worker when there is no project to ask, whatever role it claims", async () => {
    expect(actor({ env: { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch" } }, {})).toEqual({ kind: "worker", id: "worker" });
    // Without knowing whether a supervisor runs, the ledger's rows and the place decide nothing either.
    expect(actor({ env: { ORCHID_ROLE: "orchestrator" } }, { agents: () => [], root: "/r", cwd: "/r" })).toEqual({ kind: "worker", id: "worker" });
    const err: string[] = [];
    await runCli(["agent", "start", "B", "--type", "orchid:implementer", "--prompt", "go"], {
      cwd: tempDir(),
      env: { PATH: process.env.PATH, ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch", ORCHID_ROOT: path.join(tempDir(), "no", "such", "project") },
      out: () => {},
      err: (t) => err.push(t),
    });
    expect(err.join("\n")).toMatch(/Workers do not start workers/);
  });

  it("a session record stops naming its session once the session ends, and the daemon forgets every record as it starts", () => {
    const l = new Ledger(":memory:");
    l.startSession("s-orch", "startup");
    recordSession(l, { session: "s-orch", role: "orchestrator" });
    l.registerAgent({ role: "worker", id: "A", session_id: "s-A", status: "running" });
    recordSession(l, { session: "s-A", role: "worker", agent: "A" });
    expect(sessionRecord(l, "s-orch")).toMatchObject({ role: "orchestrator" });
    expect(sessionRecord(l, "s-A")).toMatchObject({ role: "worker", agent: "A" });
    // Ended without anyone forgetting the record: it names no one.
    l.endSession("s-orch", "crash");
    l.updateAgent("A", { status: "done" });
    expect(sessionRecord(l, "s-orch")).toBeUndefined();
    expect(sessionRecord(l, "s-A")).toBeUndefined();
    // A row that moved to another session does not revive the old one.
    l.updateAgent("A", { status: "running", session_id: "s-A2" });
    expect(sessionRecord(l, "s-A")).toBeUndefined();
    expect(forgetAllSessions(l)).toBe(2);
    expect(l.settingsWithPrefix("session.record:")).toEqual([]);
    l.close();
  });

  it("keeps the read tools out of other processes' environments and memory (/proc)", () => {
    const root = tempDir();
    const ctx = { root, cwd: root, agentId: "sub-1" };
    for (const [tool, input] of [
      ["Read", { file_path: "/proc/1/environ" }],
      ["Read", { file_path: "/proc/self/environ" }],
      ["Read", { file_path: "/proc/thread-self/cmdline" }],
      ["Read", { file_path: "/proc/4242/task/4243/environ" }],
      ["Read", { file_path: "/proc//1/mem" }],
      ["Grep", { pattern: "ORCHID_SESSION_KEY", path: "/proc" }],
      ["Grep", { pattern: "x", path: "/proc/1" }],
      ["Glob", { pattern: "/proc/*/environ" }],
      ["LS", { path: "/proc/self" }],
    ] as const) {
      const d = decidePermission(tool, input, ctx, DEFAULT_CONFIG);
      expect(d.allow, `${tool} ${JSON.stringify(input)}`).toBe(false);
      expect(d.allow ? "" : d.reason).toMatch(/another process's memory, command line or environment/);
    }
    expect(decidePermission("Read", { file_path: "/proc/cpuinfo" }, ctx, DEFAULT_CONFIG).allow).toBe(true);
  });
});

describe("no lane an agent chooses (review of #351, #315)", () => {
  it("an agent's --lane needs tasks to take it from, and names only tasks in the ledger; the owner may choose", async () => {
    const repo = tempRepo();
    const l = ledgerOf(repo);
    l.addTask({ id: "F", title: "Add an export button", status: "ready", lane: "feature" });
    l.close();
    const run = async (env: NodeJS.ProcessEnv, ...argv: string[]) => {
      const err: string[] = [];
      const code = await runCli(argv, { cwd: repo, env: { PATH: process.env.PATH, ...env }, out: () => {}, err: (t) => err.push(t) });
      return { code, err: err.join("\n") };
    };
    const orch = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch" };
    const none = await run(orch, "stream", "open", "s1", "--lane", "fix");
    expect(none.code).not.toBe(0);
    expect(none.err).toMatch(/takes its lane from its tasks, and this one names none/);
    const unknown = await run(orch, "stream", "open", "s1", "--lane", "fix", "--task", "NOPE");
    expect(unknown.code).not.toBe(0);
    expect(unknown.err).toMatch(/no task NOPE/);
    // The owner chooses, and the choice is logged.
    const owner = await run({}, "stream", "open", "s2", "--lane", "fix", "--task", "F");
    expect(owner.code, owner.err).toBe(0);
    const after = ledgerOf(repo);
    expect(after.getStream("s2")?.lane).toBe("fix");
    expect(after.listEvents({ kind: "stream.lane_chosen" })).toHaveLength(1);
    expect(after.getStream("s1")).toBeUndefined();
    after.close();
    expect(streamLane([], "fix", { owner: true })).toBe("fix");
    expect(() => streamLane([], "fix")).toThrow(/names none/);
  });

  it("an agent's task add takes its lane from the task, not --lane; the owner's --lane stands", async () => {
    expect(() => taskLane({ wording: ["Add an export button"] }, "fix", { owner: false })).toThrow(/this one is feature work/);
    expect(taskLane({ wording: ["Fix the crash on save"] }, "fix", { owner: false })).toBe("fix");
    expect(taskLane({ wording: ["Add an export button"], serves: { kind: "bug" } }, "fix", { owner: false })).toBe("fix");
    expect(taskLane({ wording: ["Add an export button"] }, "fix", { owner: true })).toBe("fix");
    const repo = tempRepo();
    const err: string[] = [];
    const code = await runCli(["task", "add", "F9", "Add an export button", "--lane", "fix"], { cwd: repo, env: { PATH: process.env.PATH, ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch" }, out: () => {}, err: (t) => err.push(t) });
    expect(code).not.toBe(0);
    expect(err.join("\n")).toMatch(/takes its lane from what it is/);
    const l = ledgerOf(repo);
    expect(l.getTask("F9")).toBeUndefined();
    l.close();
  });
});
