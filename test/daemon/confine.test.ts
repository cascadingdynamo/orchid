import { existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { asAgentCall } from "../../src/authority/applied.js";
import { insidePlaces, projectPlaces } from "../../src/authority/places.js";
import { runThroughDaemon } from "../../src/cli/agent-client.js";
import { loadConfig } from "../../src/config.js";
import { agentCliHandler } from "../../src/daemon/agent-call.js";
import { agentGitEnv, safeGitEnv, withoutAgentGitEnv, withoutSafeGitEnv } from "../../src/git/safe.js";
import { agentSocketPath, serveAgents, type AgentServer } from "../../src/daemon/rpc.js";
import { localExec } from "../../src/jobs/exec.js";
import { addWorktree, bashPath, git, tempDir, tempRepo, testLedger, testProject, testQueue, testEnv } from "../helpers.js";
import { execFileSync } from "node:child_process";

const servers: AgentServer[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
});

async function project() {
  const repo = tempRepo();
  const server = await serveAgents(agentSocketPath(repo), agentCliHandler(repo, { jobs: testQueue(path.join(tempDir(), "jobs.db")), jobPollMs: 10 }), { bound: { role: "orchestrator", session: "s-1" } });
  servers.push(server);
  const agent = async (argv: string[], cwd = repo) => {
    const out: string[] = [];
    const code = await runThroughDaemon(argv, {
      cwd,
      env: testEnv({ ORCHID_DAEMON_SOCKET: server.path, ORCHID_ROLE: "orchestrator" }),
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      stdin: async () => "",
      exec: { where: "test", run: (c, o) => localExec.run(c, { ...o, echo: false }) },
    });
    return { code, text: out.join("\n") };
  };
  return { repo, agent };
}

describe("an agent's paths stay inside the project", () => {
  it("refuses a --worktree outside the project and its worktrees, for every command that records one", async () => {
    const t = await project();
    const outside = tempDir();
    for (const argv of [
      ["stream", "open", "s1", "--worktree", outside],
      ["agent", "register", "--role", "worker", "--worktree", outside],
      ["agent", "register", "--role", "worker", "--worktree", path.join(t.repo, "link-out")],
    ]) {
      if (argv.at(-1)!.endsWith("link-out") && !existsSync(argv.at(-1)!)) symlinkSync(outside, argv.at(-1)!);
      const r = await t.agent(argv);
      expect(r.code, argv.join(" ")).toBe(1);
      expect(r.text).toContain("outside the project");
    }
    const ledger = testLedger(path.join(t.repo, ".orchid", "orchid.db"));
    expect(ledger.listAgents()).toEqual([]);
    expect(ledger.getStream("s1")).toBeUndefined();
    ledger.close();
  });

  it("accepts a git worktree of the project and the places in <project>-checks, never the areas themselves", async () => {
    const t = await project();
    const wt = addWorktree(t.repo, "wt");
    expect((await t.agent(["agent", "register", "--role", "worker", "--worktree", wt])).code).toBe(0);
    mkdirSync(path.join(`${t.repo}-checks`, "v1"), { recursive: true });
    expect(projectPlaces(wt)).toContain(path.join(`${t.repo}-checks`, "v1"));
    expect(projectPlaces(wt)).not.toContain(`${t.repo}-checks`);
    expect(insidePlaces(`${t.repo}-checks`, projectPlaces(t.repo))).toBe(false);
    expect(insidePlaces(path.join(`${t.repo}-worktrees`, "new"), projectPlaces(t.repo))).toBe(false);
  });

  it("refuses config paths that point outside the project, in an agent's command", () => {
    const repo = tempRepo();
    const outside = tempDir();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ roadmap: path.join(outside, "ROADMAP.md") }));
    expect(loadConfig(repo).roadmap).toContain(outside); // the owner's own config may say anything
    expect(() => asAgentCall(() => loadConfig(repo))).toThrow(/roadmap .*outside the project/);
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ roadmap: "../x/ROADMAP.md", release: { changelog: { file: "/etc/passwd" } } }));
    expect(() => asAgentCall(() => loadConfig(repo))).toThrow(/outside the project/);
    symlinkSync(outside, path.join(repo, "docs-out"));
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ health: { baseline: "docs-out/h.json" } }));
    expect(() => asAgentCall(() => loadConfig(repo))).toThrow(/health.baseline .*outside the project/);
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ roadmap: "ROADMAP.md", docs: { scan: ["docs/**/*.md"] } }));
    expect(asAgentCall(() => loadConfig(repo)).roadmap).toBe("ROADMAP.md");
  });
});

describe("the daemon's git runs no code from a worktree", () => {
  it("turns off hooks and fsmonitor for every git it runs, and gives agents their own back", () => {
    const repo = tempRepo();
    const marker = path.join(tempDir(), "ran");
    mkdirSync(path.join(repo, ".hooks"));
    const script = path.join(repo, ".hooks", "pre-commit");
    writeFileSync(script, `#!/bin/sh\ntouch ${bashPath(marker)}\n`);
    chmodSync(script, 0o755);
    git(repo, "config", "core.hooksPath", ".hooks");
    const monitor = path.join(repo, "monitor.sh");
    writeFileSync(monitor, `#!/bin/sh\ntouch ${bashPath(marker)}\n`);
    chmodSync(monitor, 0o755);
    git(repo, "config", "core.fsmonitor", monitor);
    // Its own environment, none of the host's GIT_CONFIG_* (a GIT_CONFIG_GLOBAL the developer set, #317 class 4).
    const own = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_CONFIG")));
    const env = safeGitEnv(own);
    execFileSync("git", ["status", "--porcelain"], { cwd: repo, env, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "x"], { cwd: repo, env, stdio: "ignore" });
    expect(existsSync(marker)).toBe(false);
    // Without it, the hook runs: the test would catch a git that ignored the override.
    const agents = withoutSafeGitEnv(env);
    expect(Object.keys(agents).filter((k) => k.startsWith("GIT_CONFIG_"))).toEqual([]);
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "y"], { cwd: repo, env: agents, stdio: "ignore" });
    expect(existsSync(marker)).toBe(true);
  });

  it("agents' git does not discover a bare repository planted as plain files (#164)", () => {
    const dir = tempDir();
    const plant = path.join(dir, "plant");
    execFileSync("git", ["init", "-q", "--bare", plant]);
    const run = (env: NodeJS.ProcessEnv) => {
      try {
        execFileSync("git", ["rev-parse", "--git-dir"], { cwd: plant, env, stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    };
    const agents = agentGitEnv(safeGitEnv({ ...process.env }));
    expect(run(withoutSafeGitEnv(safeGitEnv({ ...process.env })))).toBe(true);
    expect(run(agents)).toBe(false);
    // Named explicitly it still works (explicit is git's own meaning of the setting).
    expect(Object.keys(agents).filter((k) => /^GIT_CONFIG_KEY_/.test(k)).map((k) => agents[k])).toEqual(["safe.bareRepository"]);
    // A test suite an agent runs takes it off again: its fixtures use bare remotes by folder.
    expect(run(withoutAgentGitEnv(agents))).toBe(true);
  });

  it("keeps the owner's own git -c settings from the environment", () => {
    const env = safeGitEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "Me" });
    expect(env.GIT_CONFIG_KEY_0).toBe("user.name");
    expect(Number(env.GIT_CONFIG_COUNT)).toBeGreaterThan(1);
    expect(withoutSafeGitEnv(env)).toEqual({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "Me" });
  });

  it("makes places over the agent socket: stream open by path or by name, and checking agents' places", async () => {
    const t = await project();
    const byPath = path.join(`${t.repo}-worktrees`, "s1");
    const r1 = await t.agent(["stream", "open", "s1", "--branch", "feat1", "--worktree", byPath]);
    expect(r1.code, r1.text).toBe(0);
    expect(lstatSync(path.join(byPath, ".git")).isDirectory()).toBe(true);
    const r2 = await t.agent(["stream", "open", "s2", "--branch", "feat2", "--worktree", "s2"]);
    expect(r2.code, r2.text).toBe(0);
    expect(lstatSync(path.join(`${t.repo}-worktrees`, "s2", ".git")).isDirectory()).toBe(true);
    // Not a place name, or not in the area: refused before anything is made.
    for (const bad of [path.join(`${t.repo}-worktrees`, "a", "b"), path.join(tempDir(), "x")]) expect((await t.agent(["stream", "open", "s3", "--branch", "feat3", "--worktree", bad])).code).toBe(1);
    git(t.repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    expect((await t.agent(["task", "add", "T1", "Check"])).code).toBe(0);
    const r3 = await t.agent(["agent", "register", "--role", "worker", "--verify", "T1", "--json"]);
    expect(r3.code, r3.text).toBe(0);
    expect(lstatSync(path.join(`${t.repo}-checks`, "verify-T1", ".git")).isDirectory()).toBe(true);
  });

  it("every orchid command the orchestrator's prompt quotes runs over the agent socket", async () => {
    const t = await project();
    const { buildOrchestratorPrompt } = await import("../../src/orchestrator/prompt.js");
    const prompt = buildOrchestratorPrompt(testProject(t.repo), loadConfig(t.repo), { discord: true });
    const quoted = [...prompt.matchAll(/`orchid (stream open [^`]+)`/g)].map((m) => m[1]!);
    expect(quoted.length).toBeGreaterThan(0);
    for (const q of quoted) {
      const argv = q.replace(/<name>/g, "p1").replace(/<b>/g, "orchid/p1").split(/\s+/);
      const r = await t.agent(argv);
      expect(r.code, `${q}: ${r.text}`).toBe(0);
    }
  });
});
