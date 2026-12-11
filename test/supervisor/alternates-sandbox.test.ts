import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { SandboxSettings } from "../../src/authority/index.js";
import { runThroughDaemon } from "../../src/cli/agent-client.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { agentCliHandler } from "../../src/daemon/agent-call.js";
import { agentSocketPath, serveAgents } from "../../src/daemon/rpc.js";
import { orchestratorPlace } from "../../src/git/admin.js";
import { ALTERNATES_FILES } from "../../src/git/alternates.js";
import { makePlace } from "../../src/git/daemon-git.js";
import { localExec } from "../../src/jobs/exec.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { planSandbox } from "../../src/supervisor/sandboxing.js";
import { WorkerPool } from "../../src/supervisor/workers.js";
import { git, onCleanup, tempDir, tempRepo, testEnv, testProject, testQueue } from "../helpers.js";
import { noRealRun, realSandboxMissing, runSandboxed, startRuntime, type Runtime } from "../real-sandbox.js";

/**
 * #537, the whole lifecycle in the real OS sandbox (sandbox-runtime: bubblewrap on Linux, Seatbelt
 * on macOS). Claude Code's sandbox protects `.git/objects/info/alternates` (and http-alternates) in
 * the repository it runs in; where the file does not exist, the protection's mount point is an
 * empty file left behind in the clone. Orchid used to refuse every clone holding one, so a worker's
 * passing run counted as a dirty tree, its commits never reached the main repository, and the
 * orchestrator's own git reads failed.
 *
 * Here a worker's sandbox, as the worker pool plans it, plus the alternates protection Claude Code
 * adds itself (not in the plan Orchid hands over, so added the way Claude Code adds it), runs a
 * process that commits in the worker's clone; the same sandbox protects the orchestrator's
 * checkout's alternates too, as the orchestrator's own session does. Then, on the production path
 * (the worker's and the orchestrator's sockets, served by the daemon's agent handler):
 * - the worker's `orchid run test` records a passing run, clean, on the commit it made, which the
 *   done gate's evidence lookup finds;
 * - the stream's commit is brought back into the main repository's branch before that command;
 * - the orchestrator's `orchid docs find` reads git in its checkout.
 * And an alternates file that names a path is still refused, on the same path: the run says why.
 *
 * Not reached without a model: Claude Code itself starting the session (the fake session runner
 * stands in, as in every sandbox test) and the worker typing the commands; the commands run here
 * are the ones a worker and the orchestrator run.
 */

/**
 * Runs in the sandbox: a commit in the worker's clone when `place` is given, as a worker makes one;
 * then it stays, as a session's command is in flight while Orchid reads git there (a worker's
 * `orchid run` is itself a sandboxed command), until the `go` file appears.
 */
const IN_FLIGHT = `
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const a = JSON.parse(process.argv[1]);
if (a.place) {
  const g = (...args) => execFileSync("git", ["-c", "user.name=worker", "-c", "user.email=w@x", "-c", "core.hooksPath=/dev/null", ...args], { cwd: a.place, encoding: "utf8" });
  fs.writeFileSync(a.place + "/feature.txt", "work\\n");
  g("add", "feature.txt");
  g("commit", "-qm", "worker's commit");
  fs.writeFileSync(a.ready, g("rev-parse", "HEAD").trim());
}
const end = Date.now() + 60000;
while (!fs.existsSync(a.go) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
`;

/** Wait until `test` holds, up to a minute. */
async function until(test: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 60_000;
  while (!test()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("the sandbox's empty alternates placeholder, through a worker's whole lifecycle (#537)", () => {
  const missing = realSandboxMissing();
  let runtime: Runtime | undefined;
  afterAll(async () => {
    await runtime?.SandboxManager.reset();
  });

  it("a sandboxed worker's commit runs clean, counts as evidence and reaches the main repository; the orchestrator's git reads work", async (ctx) => {
    if (missing) return noRealRun(ctx, missing);
    const repo = tempRepo();
    writeFileSync(path.join(repo, "README.md"), "# Project\n\n## Lexer tokens\n\nHow the lexer splits tokens.\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-qm", "readme");
    const project = testProject(repo);
    const ledger = project.ledger;
    const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
    const orchestrator = makePlace(repo, "worktrees", ".orchestrator", { from: "HEAD", own: true });
    expect(orchestrator).toBe(orchestratorPlace(repo));
    ledger.addStream({ id: "s1", lane: "feature", branch: "orchid/s1", worktree: place });
    ledger.addTask({ id: "T1", title: "a feature" });
    ledger.registerAgent({ id: "w1", role: "worker", worktree_path: place, status: "queued" });
    const mainHas = () => git(repo, "for-each-ref", "--format=%(objectname)", "refs/heads/orchid/s1").trim();
    expect(mainHas()).toBe("");

    const jobs = testQueue(path.join(tempDir(), "jobs.db"));
    const handler = agentCliHandler(repo, { jobs, jobPollMs: 10 });
    const runner = new FakeSessionRunner(() => new Promise(() => {}));
    const pool = new WorkerPool({
      project,
      config: DEFAULT_CONFIG,
      runner,
      pluginDir: () => path.resolve("plugin"),
      serve: (socket, bound) => serveAgents(socket, handler, { bound }),
      hooks: () => ({ canUseTool: async () => ({ allow: true }), onSkill: () => {}, afterBash: () => undefined }),
    });
    onCleanup(async () => {
      await pool.stopAll();
    });
    const orch = await serveAgents(agentSocketPath(repo), handler, { bound: { role: "orchestrator", session: "s-1" } });
    onCleanup(() => orch.close());
    const worker = await pool.start({ agent: "w1", type: "orchid:implementer", prompt: "x" });
    const plan = runner.sessions.at(-1)!.options.sandbox! as SandboxSettings;

    // The protection Claude Code adds in the repository a session runs in (none of these files
    // exists yet): the worker's clone under the worker's plan, then the orchestrator's checkout
    // under the orchestrator's plan, as the supervisor makes it.
    const placeholdersOf = (p: string) => ALTERNATES_FILES.map((f) => path.join(p, ".git", f));
    for (const f of [...placeholdersOf(place), ...placeholdersOf(orchestrator)]) expect(() => lstatSync(f)).toThrow(/ENOENT/);
    const withProtection = (s: SandboxSettings, p: string): SandboxSettings => ({ ...s, filesystem: { ...s.filesystem, denyWrite: [...s.filesystem.denyWrite, ...placeholdersOf(p)] } });
    /** The placeholder the real sandbox left: an empty regular file at the clone's alternates. */
    const leftIn = (p: string) => {
      const st = lstatSync(path.join(p, ".git", "objects", "info", "alternates"), { throwIfNoEntry: false });
      return !!st?.isFile() && st.size === 0;
    };

    const call = async (socket: string, role: string, cwd: string, argv: string[]) => {
      const out: string[] = [];
      const code = await runThroughDaemon(argv, {
        cwd,
        env: testEnv({ ORCHID_DAEMON_SOCKET: socket, ORCHID_ROLE: role }),
        out: (t) => out.push(t),
        err: (t) => out.push(t),
        stdin: async () => "",
        exec: { where: "test", run: (c, o) => localExec.run(c, { ...o, echo: false }) },
      });
      return { code, text: out.join("\n") };
    };

    // The worker's sandbox, its command in flight: a commit, then Orchid reads git there meanwhile.
    const started = await startRuntime(withProtection(plan, place));
    if ("error" in started) return noRealRun(ctx, started.error);
    runtime = started.runtime;
    const handshake = tempDir();
    const ready = path.join(runner.sessions.at(-1)!.options.env.TMPDIR!, "ready");
    const workerGo = path.join(handshake, "go-worker");
    const inWorker = runSandboxed(runtime, IN_FLIGHT, { place, ready, go: workerGo });
    await until(() => existsSync(ready), "the worker's commit");
    const sha = readFileSync(ready, "utf8").trim();
    // bubblewrap mounts its protection on an empty file it leaves behind (#537); Seatbelt (macOS) denies
    // by rule and leaves none. The lifecycle below must work either way.
    if (process.platform === "linux") expect(leftIn(place), "the sandbox left no empty placeholder in the worker's clone; this test no longer reproduces #537").toBe(true);
    expect(mainHas()).toBe("");

    // The worker verifies its work: a passing run on its commit, from a clean tree.
    const ran = await call(worker.socket!, "worker", place, ["run", "test", "--task", "T1", "--", "node", "-e", "console.log('3 tests pass')"]);
    expect(ran.code, ran.text).toBe(0);
    expect(ran.text).not.toMatch(/uncommitted|couldn't read|runs no git/);
    const [run] = ledger.listRuns({ task_id: "T1" });
    expect(run).toMatchObject({ exit_code: 0, commit_sha: sha, clean: 1, tree_problem: null });
    expect(ledger.passingRun("T1", sha)?.id).toBe(run!.id);
    // Integration: before that command the stream's commit was brought into the main repository.
    expect(mainHas()).toBe(sha);
    expect(git(repo, "merge-base", "--is-ancestor", sha, "refs/heads/orchid/s1")).toBe("");
    // The owner's view of the task: no "dirty tree".
    const shown = await call(orch.path, "orchestrator", orchestrator, ["task", "show", "T1"]);
    expect(shown.text).toContain(`#${run!.id} test passed on ${sha.slice(0, 10)}: node -e`);
    expect(shown.text).not.toMatch(/dirty tree|couldn't read/);

    writeFileSync(workerGo, "");
    const w = await inWorker;
    expect(w.code, w.stderr).toBe(0);
    await runtime.SandboxManager.reset();

    // The orchestrator's sandbox, its command in flight, while it reads git in its own checkout.
    const orchPlan = planSandbox(repo, DEFAULT_CONFIG, { supported: true, missing: [] }, undefined).settings!;
    const orchStarted = await startRuntime(withProtection(orchPlan, orchestrator));
    if ("error" in orchStarted) return noRealRun(ctx, orchStarted.error);
    runtime = orchStarted.runtime;
    const orchGo = path.join(handshake, "go-orchestrator");
    const inOrchestrator = runSandboxed(runtime, IN_FLIGHT, { go: orchGo });
    if (process.platform === "linux") await until(() => leftIn(orchestrator), "the sandbox's placeholder in the orchestrator's checkout");
    const found = await call(orch.path, "orchestrator", orchestrator, ["docs", "find", "lexer", "tokens", "--list"]);
    expect(found.code, found.text).toBe(0);
    expect(found.text).toContain("README.md:3-5 (Lexer tokens)");
    writeFileSync(orchGo, "");
    const oc = await inOrchestrator;
    expect(oc.code, oc.stderr).toBe(0);
    await runtime.SandboxManager.reset();

    // Still refused on the same path: an alternates file that names a path is not a placeholder.
    writeFileSync(path.join(place, ".git", "objects", "info", "alternates"), "/elsewhere/.git/objects\n");
    const refused = await call(worker.socket!, "worker", place, ["run", "test", "--task", "T1", "--", "node", "-e", "0"]);
    expect(refused.text).toMatch(/Orchid couldn't read the tree: .*borrows objects from elsewhere/);
    const again = ledger.listRuns({ task_id: "T1" }).at(-1)!;
    expect(again).toMatchObject({ clean: null, commit_sha: null });
    expect(again.tree_problem).toMatch(/borrows objects from elsewhere/);
  });
});
