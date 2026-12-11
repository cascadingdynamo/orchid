import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { forceJail } from "../../src/authority/place-jail.js";
import { runThroughDaemon } from "../../src/cli/agent-client.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { agentCliHandler } from "../../src/daemon/agent-call.js";
import { agentSocketPath, serveAgents } from "../../src/daemon/rpc.js";
import { makePlace, mirrorDir, agentPlaceOf } from "../../src/git/daemon-git.js";
import { localExec } from "../../src/jobs/exec.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { WorkerPool } from "../../src/supervisor/workers.js";
import { git, onCleanup, tempDir, tempRepo, testEnv, testProject, testQueue } from "../helpers.js";

/**
 * #537 review, a machine with no OS sandbox (native Windows; Linux without bubblewrap): Orchid never
 * runs git on a worker's clone's folder there; it reads the clone through a checked copy
 * (syncMirror's cloneCopy) and refuses a transport naming the clone. The whole lifecycle on that
 * path, from the worker's commit to the main repository: the worker commits, its `orchid run test`
 * counts as a passing run from a clean tree on that commit, and the commit is brought back into
 * the main repository's branch. The jail is taken out here (forceJail(null)), so every platform
 * runs the path native Windows takes.
 */

afterEach(() => forceJail(undefined));

describe("a worker's whole lifecycle on a machine with no OS sandbox (#537 review)", () => {
  it("a worker's commit runs clean, counts as evidence and reaches the main repository, all through the checked copy", async () => {
    forceJail(null);
    const repo = tempRepo();
    const project = testProject(repo);
    const ledger = project.ledger;
    const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
    const orchestrator = makePlace(repo, "worktrees", ".orchestrator", { from: "HEAD", own: true });
    ledger.addStream({ id: "s1", lane: "feature", branch: "orchid/s1", worktree: place });
    ledger.addTask({ id: "T1", title: "a feature" });
    ledger.registerAgent({ id: "w1", role: "worker", worktree_path: place, status: "queued" });
    const mainHas = () => git(repo, "for-each-ref", "--format=%(objectname)", "refs/heads/orchid/s1").trim();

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

    // The worker commits in its clone, as a worker does.
    writeFileSync(path.join(place, "feature.txt"), "work\n");
    const g = (...args: string[]) => git(place, "-c", "user.name=worker", "-c", "user.email=w@x", "-c", "core.hooksPath=/dev/null", ...args);
    g("add", "feature.txt");
    g("commit", "-qm", "worker's commit");
    const sha = g("rev-parse", "HEAD").trim();
    expect(mainHas()).toBe("");

    // Verification: a passing run on its commit, from a clean tree.
    const ran = await call(worker.socket!, "worker", place, ["run", "test", "--task", "T1", "--", "node", "-e", "console.log('3 tests pass')"]);
    expect(ran.code, ran.text).toBe(0);
    expect(ran.text).not.toMatch(/uncommitted|couldn't read|runs no git|no OS sandbox/);
    const [run] = ledger.listRuns({ task_id: "T1" });
    expect(run).toMatchObject({ exit_code: 0, commit_sha: sha, clean: 1, tree_problem: null });
    expect(ledger.passingRun("T1", sha)?.id).toBe(run!.id);
    // Bring-back: the stream's commit reached the main repository's branch, through the checked copy.
    expect(mainHas()).toBe(sha);
    expect(existsSync(path.join(mirrorDir(agentPlaceOf(place)!), "orchid-clone-copy.git"))).toBe(true);
    const shown = await call(orch.path, "orchestrator", orchestrator, ["task", "show", "T1"]);
    expect(shown.text).toContain(`#${run!.id} test passed on ${sha.slice(0, 10)}: node -e`);
    expect(shown.text).not.toMatch(/dirty tree|couldn't read/);
  });
});
