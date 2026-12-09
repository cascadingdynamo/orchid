import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { asAgentCall, noteOwnerWrite, takeOwnerWrite, watching } from "../../src/authority/applied.js";
import { runThroughDaemon, sendsToDaemon } from "../../src/cli/agent-client.js";
import { startDaemon } from "../../src/daemon.js";
import { agentCliHandler, agentEnv } from "../../src/daemon/agent-call.js";
import { agentSocketPath, callIdentity, DAEMON_DOWN, EXIT_DAEMON_DOWN, serveAgents, type AgentServer, type CallIdentity, type ServeOptions } from "../../src/daemon/rpc.js";
import { localExec, withProjectExec, type ProjectExec } from "../../src/jobs/exec.js";
import { measure, DEFAULT_HEALTH } from "../../src/maintenance/health.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { git, tempDir, tempRepo, testLedger, testQueue } from "../helpers.js";

const servers: AgentServer[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
});

/** Project code the client ran, and the client's own environment for it. */
function spyExec(): ProjectExec & { ran: { command: string; cwd: string }[] } {
  const ran: { command: string; cwd: string }[] = [];
  return {
    where: "test client",
    ran,
    run(command, o) {
      ran.push({ command, cwd: o.cwd });
      return localExec.run(command, { ...o, echo: false });
    },
  };
}

async function project() {
  const repo = tempRepo();
  const jobs = testQueue(path.join(tempDir(), "jobs.db"));
  const server = await serveAgents(agentSocketPath(repo), agentCliHandler(repo, { jobs, jobPollMs: 10 }), { bound: { role: "orchestrator", session: "s-1" } });
  servers.push(server);
  const exec = spyExec();
  const agent = async (argv: string[], env: NodeJS.ProcessEnv = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-1" }, o: { stdin?: string; cwd?: string } = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runThroughDaemon(argv, {
      cwd: o.cwd ?? repo,
      env: { PATH: process.env.PATH, ORCHID_DAEMON_SOCKET: server.path, ...env },
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      stdin: async () => o.stdin ?? "",
      exec,
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const ledger = () => testLedger(path.join(repo, ".orchid", "orchid.db"));
  return { repo, server, agent, exec, ledger, jobs };
}

describe("agents act through the daemon", () => {
  it("listens at <project>/.orchid/run/agent.sock in a folder only the owner can open", async () => {
    const t = await project();
    if (process.platform === "win32") {
      // Windows has no Unix socket files or folder modes: the daemon listens on a named pipe
      // named after the project instead, and nothing of this test's subject exists there.
      expect(t.server.path).toMatch(/^\\\\\.\\pipe\\orchid-agent-[0-9a-f]{16}$/);
      return;
    }
    expect(t.server.path).toBe(path.join(t.repo, ".orchid", "run", "agent.sock"));
    expect(statSync(path.dirname(t.server.path)).mode & 0o777).toBe(0o700);
    expect(statSync(t.server.path).isSocket()).toBe(true);
  });

  it("sends an agent's command to the daemon, which acts in the ledger as that agent", async () => {
    const t = await project();
    const r = await t.agent(["task", "add", "T9", "Fix the parser"]);
    expect(r.code, r.err).toBe(0);
    const ledger = t.ledger();
    // An agent's new task goes to the inbox: the daemon took it for an agent, not the owner.
    expect(ledger.getTask("T9")).toMatchObject({ title: "Fix the parser", status: "inbox" });
    ledger.close();
    const status = await t.agent(["status", "--no-reconcile"]);
    expect(status.out).toContain("T9");
  });

  it("refuses owner-only actions over the socket, whatever identity the call claims", async () => {
    const t = await project();
    for (const env of [{}, { ORCHID_ROLE: "owner" }, { ORCHID_ACTOR: "owner" }, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "w" }]) {
      const idle = await t.agent(["idle", "on"], env);
      expect(idle.code).not.toBe(0);
      expect(idle.err).toMatch(/Only the owner turns Idle on or off/);
      // orchid pause and orchid resume, the terminal's /orchid pause|resume (#120).
      for (const verb of ["pause", "resume"]) {
        const r = await t.agent([verb], env);
        expect(r.code).not.toBe(0);
        expect(r.err).toMatch(/Only the owner pauses or resumes Orchid/);
      }
    }
    const ledger = t.ledger();
    const q = ledger.askQuestion({ text: "Ship it?", recommend: "approve", why: "Test." });
    ledger.close();
    const answer = await t.agent(["question", "answer", String(q.id), "approve"], {});
    expect(answer.code).not.toBe(0);
    expect(answer.err).toMatch(/Only the owner answers questions/);
    const after = t.ledger();
    expect(after.getQuestion(q.id)?.status).toBe("open");
    after.close();
  });

  it("refuses the owner's terminal commands outright", async () => {
    const t = await project();
    for (const cmd of [["supervise"], ["update"], ["init"], ["discord", "setup"]]) {
      const r = await t.agent(cmd);
      expect(r.code).toBe(1);
      expect(r.err).toContain("is for the owner's own terminal");
    }
  });

  it("acts only inside the project and its worktrees, whatever folder or file the agent names", async () => {
    const t = await project();
    const elsewhere = tempDir();
    writeFileSync(path.join(elsewhere, "secret"), "token=abc\n");
    const outside = await t.agent(["status"], undefined, { cwd: elsewhere });
    expect(outside.code).toBe(1);
    expect(outside.err).toContain("outside the project");
    const file = await t.agent(["bug", "add", "--file", path.join(elsewhere, "secret")]);
    expect(file.code).toBe(1);
    expect(file.err).toContain("outside the project");
    // A link inside the project to a file outside it is outside too.
    symlinkSync(path.join(elsewhere, "secret"), path.join(t.repo, "link"));
    expect((await t.agent(["bug", "add", "--file", "link"])).err).toContain("outside the project");
    const ledger = t.ledger();
    expect(ledger.db.prepare("SELECT COUNT(*) AS n FROM bugs").get()).toMatchObject({ n: 0 });
    ledger.close();
  });

  it("runs `orchid run` in the agent's own shell, and the daemon records it", async () => {
    const t = await project();
    const r = await t.agent(["run", "test", "--task", "T1", "--", "node", "-e", "console.log('from', process.env.WHERE)"], { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-1", WHERE: "the-client" });
    expect(r.code, r.err).toBe(0);
    expect(r.err).toMatch(/test passed .* Run #1/);
    // The client ran it, with its own environment (the daemon's has no WHERE).
    expect(t.exec.ran).toEqual([{ command: "node -e 'console.log('\\''from'\\'', process.env.WHERE)'", cwd: t.repo }]);
    const ledger = t.ledger();
    const [run] = ledger.listRuns({ task_id: "T1" });
    expect(run).toMatchObject({ kind: "test", exit_code: 0, commit_sha: git(t.repo, "rev-parse", "HEAD") });
    expect(readFileSync(run!.log_path!, "utf8")).toContain("from the-client");
    ledger.close();
    expect(t.jobs.list()).toEqual([]);

    const fail = await t.agent(["run", "test", "--task", "T1", "--", "exit 4"]);
    expect(fail.code).toBe(4);
  });

  it("records a run as failed when the agent hangs up before it finishes, and frees the slot", async () => {
    const t = await project();
    const socket = net.connect(t.server.path);
    await new Promise((r) => socket.once("connect", r));
    socket.write(JSON.stringify({ v: 1, type: "call", argv: ["run", "test", "--task", "T1", "--", "sleep 5"], cwd: t.repo, identity: { role: "orchestrator" } }) + "\n");
    // Wait for the daemon to ask for the command to run, then hang up.
    await new Promise<void>((resolve) => socket.on("data", (d) => String(d).includes('"exec"') && resolve()));
    socket.destroy();
    let run;
    for (let i = 0; i < 100 && !run; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const ledger = t.ledger();
      run = ledger.listRuns({ task_id: "T1" }).find((x) => x.exit_code !== null);
      ledger.close();
    }
    expect(run).toMatchObject({ exit_code: 129 });
    expect(t.jobs.list()).toEqual([]);
  });

  it("hands the command its stdin only when it asks", async () => {
    const t = await project();
    const r = await t.agent(["bug", "add"], undefined, { stdin: "TypeError: x is undefined\n    at parse (src/a.ts:3:1)\n" });
    expect(r.code, r.err).toBe(0);
    const ledger = t.ledger();
    expect(ledger.db.prepare("SELECT COUNT(*) AS n FROM bugs").get()).toMatchObject({ n: 1 });
    ledger.close();
  });

  it("runs health metric commands in the agent's shell, never in the daemon", async () => {
    const t = await project();
    writeFileSync(path.join(t.repo, "orchid.config.json"), JSON.stringify({ health: { metrics: { typeErrors: { on: true, command: "echo checked-by-client" } } } }));
    git(t.repo, "add", ".");
    git(t.repo, "commit", "-q", "-m", "config");
    const r = await t.agent(["health", "check", "--all"]);
    expect(r.err).not.toMatch(/never runs in Orchid's daemon/);
    expect(t.exec.ran.map((x) => x.command)).toContain("echo checked-by-client");
    // A path that forgot to send its command to the agent fails closed.
    const remote = spyExec();
    expect(() => withProjectExec(remote, () => measure({ cwd: t.repo, config: { ...DEFAULT_HEALTH, metrics: { ...DEFAULT_HEALTH.metrics, typeErrors: { ...DEFAULT_HEALTH.metrics.typeErrors, on: true, command: "true" } } }, areas: {} }))).toThrow(/never runs in Orchid's daemon/);
    await expect(withProjectExec(remote, () => localExec.run("true", { cwd: t.repo, baseEnv: {}, extraEnv: {}, echo: false, onStdout() {}, onStderr() {} }))).rejects.toThrow(/never runs/);
  });

  it("never runs release checks in the daemon, even for a dry run", async () => {
    const t = await project();
    const marker = path.join(t.repo, "ran");
    writeFileSync(path.join(t.repo, "orchid.config.json"), JSON.stringify({ release: { enabled: true, push: false, checks: [`touch ${marker}`] } }));
    git(t.repo, "add", ".");
    git(t.repo, "commit", "-q", "-m", "feat: config");
    const r = await t.agent(["release", "--dry-run"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/never runs in Orchid's daemon/);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a dangling link an agent names, which a later write would follow", async () => {
    const t = await project();
    symlinkSync(path.join(tempDir(), "nowhere"), path.join(t.repo, "dangling"));
    expect((await t.agent(["bug", "add", "--file", "dangling"])).err).toContain("outside the project");
  });

  it("ignores what a client sends after it was refused", async () => {
    const t = await project();
    const got = await new Promise<string>((resolve) => {
      const s = net.connect(t.server.path);
      let text = "";
      s.on("data", (d) => (text += d));
      s.on("close", () => resolve(text));
      s.once("connect", () => s.write("not json\n" + JSON.stringify({ v: 1, type: "call", argv: ["task", "add", "T5", "late"], cwd: t.repo, identity: {} }) + "\n"));
    });
    expect(got).toContain("not JSON");
    const ledger = t.ledger();
    expect(ledger.getTask("T5")).toBeUndefined();
    ledger.close();
  });

  it("says the daemon is not running when nothing listens", async () => {
    const dir = tempDir();
    const out: string[] = [];
    const code = await runThroughDaemon(["status"], { cwd: dir, env: { ORCHID_DAEMON_SOCKET: path.join(dir, "agent.sock"), ORCHID_ROLE: "worker" }, out: (t) => out.push(t), err: (t) => out.push(t) });
    expect(code).toBe(EXIT_DAEMON_DOWN);
    expect(out).toEqual([DAEMON_DOWN]);
  });

  it("refuses a call in another protocol version, and a message over the size cap", async () => {
    const t = await project();
    const talk = (payload: string) =>
      new Promise<string>((resolve) => {
        const s = net.connect(t.server.path);
        let got = "";
        s.on("data", (d) => (got += d));
        s.on("close", () => resolve(got));
        s.on("error", () => resolve(got));
        s.once("connect", () => s.write(payload));
      });
    expect(await talk(JSON.stringify({ v: 99, type: "call", argv: ["status"], cwd: t.repo, identity: {} }) + "\n")).toMatch(/protocol version 1.*"exit","code":2/s);
    expect(await talk("x".repeat(9 * 1024 * 1024))).toMatch(/longer than/);
  });

  it("only sends agents' commands, and never hooks", () => {
    expect(sendsToDaemon(["status"], {})).toBe(false);
    expect(sendsToDaemon(["status"], { ORCHID_DAEMON_SOCKET: "/x" })).toBe(true);
    expect(sendsToDaemon(["hook", "pre-tool-use"], { ORCHID_DAEMON_SOCKET: "/x" })).toBe(false);
  });

  it("gives an agent's command an agent's markers, never the owner's, and never the daemon's own identity", () => {
    const env = agentEnv("/p", { identity: { role: "owner", session: "s" } }, { PATH: "/bin", ORCHID_ACTOR: "owner (Discord)", ORCHID_ROLE: "x", ORCHID_ROOT: "/elsewhere", GH_TOKEN: "t" });
    expect(env).toMatchObject({ PATH: "/bin", ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "s", ORCHID_ROOT: "/p", ORCHID_SUPERVISED: "daemon" });
    // No GitHub login: the forge helper gives gh its login itself (#80), so an agent's command
    // (and the tests it runs) never carries one.
    const FAKE = "github_pat_FAKE_for_tests_only_agentenv";
    const secrets = path.join(tempDir(), ".env");
    writeFileSync(secrets, `ORCHID_GITHUB_TOKEN=${FAKE}\n`);
    const logins = { ORCHID_ENV_FILE: secrets, ORCHID_GITHUB_TOKEN: FAKE, GH_TOKEN: FAKE, GITHUB_TOKEN: FAKE, GH_ENTERPRISE_TOKEN: FAKE, GITHUB_ENTERPRISE_TOKEN: FAKE };
    const agent = agentEnv("/p", { identity: { role: "worker" } }, { PATH: "/bin", ...logins });
    expect(Object.values(agent).some((v) => v?.includes(FAKE))).toBe(false);
    expect(env.ORCHID_ACTOR).toBeUndefined();
    expect(agentEnv("/p", { identity: { role: "worker" } }).ORCHID_ROLE).toBe("worker");
    expect(agentEnv("/p", { identity: { role: "orchestrator" } }).ORCHID_ROLE).toBe("orchestrator");
  });

  it("runs every call on a worker's socket with a worker's rights, whatever role the call claims (#105, #318)", async () => {
    const repo = tempRepo();
    const socket = process.platform === "win32" ? `\\\\.\\pipe\\orchid-test-${randomUUID()}` : path.join(tempDir(), "run", "w.sock");
    const server = await serveAgents(socket, agentCliHandler(repo, { jobs: testQueue(path.join(tempDir(), "jobs.db")), jobPollMs: 10 }), { bound: { role: "worker", session: "s-w", agent: "w1" } });
    servers.push(server);
    // Merging a stream is the orchestrator's (or the owner's), never a worker's.
    for (const env of [{}, { ORCHID_ROLE: "x" }, { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-1" }, { ORCHID_ACTOR: "owner (Discord)" }]) {
      const err: string[] = [];
      const code = await runThroughDaemon(["stream", "merge", "nope"], { cwd: repo, env: { PATH: process.env.PATH, ORCHID_DAEMON_SOCKET: server.path, ...env }, out: () => {}, err: (t) => err.push(t) });
      expect(code, JSON.stringify(env)).not.toBe(0);
      expect(err.join("\n")).toMatch(/workers do not merge streams/);
    }
    // The orchestrator's socket gets past the caller check (to the missing stream), whatever the call says.
    const t = await project();
    for (const env of [{}, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "s-w" }]) {
      const own = await t.agent(["stream", "merge", "nope"], env);
      expect(own.code).not.toBe(0);
      expect(own.err).not.toMatch(/Refused|workers do not merge/);
    }
    for (const identity of [{}, { role: "x" }, { role: "Orchestrator" }]) {
      expect(agentEnv("/p", { identity }).ORCHID_ROLE).toBe("worker");
    }
  });

  it("does not count what an agent's command writes as the daemon's own (the forgery watch still judges it)", () => {
    const file = path.join(tempDir(), "orchid.db");
    watching(file, true);
    try {
      asAgentCall(() => noteOwnerWrite(file, "setting:idle"));
      expect(takeOwnerWrite(file, "setting:idle")).toBe(false);
      noteOwnerWrite(file, "setting:idle");
      expect(takeOwnerWrite(file, "setting:idle")).toBe(true);
    } finally {
      watching(file, false);
    }
  });

  it("the daemon serves each supervised project's agents and gives the session the socket", async () => {
    const repo = tempRepo();
    const runner = new FakeSessionRunner();
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner, pollMs: 0, watchMs: 0, log: () => {} });
    const socket = agentSocketPath(repo);
    try {
      expect(runner.sessions[0]!.options.env?.ORCHID_DAEMON_SOCKET).toBe(socket);
      // The daemon's git runs no worktree hooks; the agents' own git keeps them (src/git/safe.ts).
      expect(Object.values(process.env)).toContain("core.hooksPath");
      expect(Object.values(runner.sessions[0]!.options.env ?? {})).not.toContain("core.hooksPath");
      expect(existsSync(socket)).toBe(true);
      const out: string[] = [];
      const code = await runThroughDaemon(["task", "add", "T2", "From an agent"], { cwd: repo, env: { ORCHID_DAEMON_SOCKET: socket, ORCHID_ROLE: "orchestrator" }, out: (t) => out.push(t), err: (t) => out.push(t) });
      expect(code, out.join("\n")).toBe(0);
      expect(daemon.projects[0]!.project.ledger.getTask("T2")?.status).toBe("inbox");
    } finally {
      await daemon.stop();
    }
    expect(existsSync(socket)).toBe(false);
  });
});

describe("a socket's identity (#106)", () => {
  /** A fresh socket path: a file in a new folder, or a named pipe on Windows. */
  const freshSocket = () => (process.platform === "win32" ? `\\\\.\\pipe\\orchid-test-${randomUUID()}` : path.join(tempDir(), "run", "s.sock"));
  /** A socket in its own folder whose handler records who each call ran as. */
  async function recording(options: ServeOptions) {
    const seen: CallIdentity[] = [];
    const server = await serveAgents(
      freshSocket(),
      async (call) => {
        seen.push(call.identity);
        return 0;
      },
      options,
    );
    servers.push(server);
    const call = (env: NodeJS.ProcessEnv) => runThroughDaemon(["status"], { cwd: tempDir(), env: { ORCHID_DAEMON_SOCKET: server.path, ...env }, out: () => {}, err: () => {} });
    return { server, seen, call };
  }
  const A = { role: "worker", session: "s-A", agent: "A", task: "T1" };

  it("runs every call on A's socket as A, whoever the call claims to be", async () => {
    const t = await recording({ bound: A });
    await t.call({ ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "s-B", ORCHID_AGENT_ID: "B", ORCHID_TASK_ID: "T2" });
    await t.call({ ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch" });
    await t.call({});
    expect(t.seen).toEqual([A, A, A]);
  });

  // Known gap, for #106 step 7: the held slot is the client's claim, so a worker that sets
  // ORCHID_JOB_HELD=1 skips the queue and memory admission. Step 7 must change this test.
  it("takes the client's word that it holds a queue slot, even on a bound socket (known gap until #106 step 7)", async () => {
    const t = await recording({ bound: A });
    await t.call({ ORCHID_JOB_HELD: "1", ORCHID_ROLE: "orchestrator" });
    expect(t.seen).toEqual([{ ...A, jobHeld: true }]);
  });

  it("looks the session up at each call and runs a call whose session is gone as a nameless worker", async () => {
    let current: CallIdentity | undefined = A;
    const t = await recording({ bound: () => current });
    await t.call({ ORCHID_ROLE: "orchestrator" });
    current = undefined;
    await t.call({ ORCHID_ROLE: "orchestrator", ORCHID_AGENT_ID: "A" });
    expect(t.seen).toEqual([A, { role: "worker" }]);
  });

  it("runs a call as a nameless worker when looking the session up fails, and keeps serving", async () => {
    let fail = true;
    const t = await recording({
      bound: () => {
        if (fail) throw new Error("ledger is locked");
        return A;
      },
    });
    expect(await t.call({ ORCHID_ROLE: "orchestrator" })).toBe(0);
    fail = false;
    expect(await t.call({ ORCHID_ROLE: "orchestrator" })).toBe(0);
    expect(t.seen).toEqual([{ role: "worker" }, A]);
  });

  it("never gives a call on an unbound socket the orchestrator's rights or a name", async () => {
    const t = await recording({});
    await t.call({ ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch", ORCHID_AGENT_ID: "B" });
    expect(t.seen).toEqual([{ role: "worker" }]);
    expect(callIdentity({ role: "orchestrator", session: "s" } as never, {})).toEqual({ role: "worker" });
  });

  it("refuses the orchestrator's commands on an unbound socket, whatever the call claims", async () => {
    const repo = tempRepo();
    const server = await serveAgents(freshSocket(), agentCliHandler(repo, { jobs: testQueue(path.join(tempDir(), "jobs.db")), jobPollMs: 10 }));
    servers.push(server);
    const err: string[] = [];
    const code = await runThroughDaemon(["stream", "merge", "nope"], { cwd: repo, env: { ORCHID_DAEMON_SOCKET: server.path, ORCHID_ROLE: "orchestrator" }, out: () => {}, err: (t) => err.push(t) });
    expect(code).not.toBe(0);
    expect(err.join("\n")).toMatch(/workers do not merge streams/);
  });

  it.skipIf(process.platform === "win32")("makes a session's socket 0600 in a folder only the owner can open, and refuses a path too long for a Unix socket", async () => {
    const t = await recording({ bound: A });
    expect(statSync(path.dirname(t.server.path)).mode & 0o777).toBe(0o700);
    expect(statSync(t.server.path).mode & 0o777).toBe(0o600);
    await expect(serveAgents(path.join(tempDir(), "x".repeat(100), "s.sock"), async () => 0, { bound: A })).rejects.toThrow(/too long for a Unix socket/);
  });

  it.skipIf(process.platform === "win32")("says something still serves a worker's socket: its previous start, or another Orchid daemon", async () => {
    const t = await recording({ bound: A });
    await expect(serveAgents(t.server.path, async () => 0, { bound: A })).rejects.toThrow(`Something still serves this worker's socket at ${t.server.path} (its previous start, or another Orchid daemon); start it again once that has ended.`);
  });
});
