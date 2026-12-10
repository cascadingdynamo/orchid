import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { recordSelection } from "../../src/models/record.js";
import { addWorktree, tempRepo, testProject } from "../helpers.js";

async function orchid(cwd: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    cwd,
    env: {},
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("orchid CLI", () => {
  it("prints its version, with the commit in a git checkout", async () => {
    const r = await orchid(tempRepo(), "--version");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^\d+\.\d+\.\d+( \([0-9a-f]{4,}\))?$/);
  });

  it("registers and updates an agent, and keeps STATE.md current", async () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");

    const reg = await orchid(repo, "agent", "register", "--role", "worker", "--task", "T1", "--worktree", wt, "--branch", "feat/wt-a");
    expect(reg).toMatchObject({ code: 0, out: "worker-1" });

    const state = path.join(repo, ".orchid", "STATE.md");
    expect(readFileSync(state, "utf8")).toContain("| worker-1 | worker | queued | T1 | feat/wt-a |");

    const upd = await orchid(repo, "agent", "update", "worker-1", "--status", "running", "--summary", "writing schema");
    expect(upd.out).toBe("worker-1: running");
    expect(readFileSync(state, "utf8")).toContain("writing schema");
  });

  it("shares one ledger across worktrees", async () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    await orchid(wt, "agent", "register", "--role", "worker", "--id", "from-worktree", "--worktree", ".");
    expect(existsSync(path.join(repo, ".orchid", "orchid.db"))).toBe(true);
    expect(existsSync(path.join(wt, ".orchid"))).toBe(false);
    const status = await orchid(repo, "status", "--json");
    const parsed = JSON.parse(status.out);
    expect(parsed.agents[0]).toMatchObject({ id: "from-worktree", worktree_path: wt });
  });

  it("status shows the orchestrator's model and each working stream's (#256)", async () => {
    const repo = tempRepo();
    expect((await orchid(repo, "status")).out).not.toContain("Models:");
    const p = testProject(repo);
    p.ledger.addStream({ id: "parser", display_name: "Parser" });
    p.ledger.addTask({ id: "T1", title: "Lex", status: "running", stream_id: "parser" });
    p.ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", stream_id: "parser", status: "running" });
    recordSelection(p.ledger, { session: "o1", role: "orchestrator" }, { model: "claude-opus-5-5", tier: "strong", reason: "role default (orchestrator: strong)", why: "the orchestrator default" });
    recordSelection(p.ledger, { session: "w-s1", role: "implementer", agent: "w1", task: "T1", stream: "parser" }, { model: "claude-sonnet-5", tier: "standard", reason: "role default (implementer: standard)", why: "the implementer default" });
    const out = (await orchid(repo, "status", "--no-reconcile")).out;
    expect(out).toContain("Models: orchestrator Opus 5.5, Parser Sonnet 5.");
    const json = JSON.parse((await orchid(repo, "status", "--json", "--no-reconcile")).out);
    expect(json.models).toEqual({
      orchestrator: { model: "claude-opus-5-5", reason: "role default (orchestrator: strong)", why: "the orchestrator default" },
      streams: [{ id: "parser", name: "Parser", model: { model: "claude-sonnet-5", reason: "role default (implementer: standard)", why: "the implementer default" } }],
    });
  });

  it("rejects bad input with a clear error and a non-zero exit", async () => {
    const repo = tempRepo();
    const bad = await orchid(repo, "agent", "register", "--role", "boss");
    expect(bad.code).not.toBe(0);
    expect(bad.err).toMatch(/boss/);

    const missing = await orchid(repo, "agent", "update", "nobody", "--status", "done");
    expect(missing).toMatchObject({ code: 1 });
    expect(missing.err).toMatch(/No agent with id nobody/);
  });

  it("tracks tasks and questions", async () => {
    const repo = tempRepo();
    await orchid(repo, "task", "add", "T1", "Build the ledger", "--ref", "Phase 2");
    const q = await orchid(repo, "question", "ask", "Merge T1?", "--options", "yes,no", "--recommend", "yes", "--why", "Test reason.");
    expect(q.out).toBe("1");
    let status = await orchid(repo, "status");
    expect(status.out).toContain("| T1 | ready | Build the ledger |");
    expect(status.out).toContain("- #1: Merge T1? (options: yes / no)");
    await orchid(repo, "question", "answer", "1", "yes");
    status = await orchid(repo, "status");
    expect(status.out).toContain("## Open questions\n\nNone.");
  });

  it("after everything is killed, status shows every agent and worktree correctly", async () => {
    const repo = tempRepo();
    const wtLive = addWorktree(repo, "wt-live");
    const wtKilled = addWorktree(repo, "wt-killed");
    const wtGone = addWorktree(repo, "wt-gone");
    const wtStray = addWorktree(repo, "wt-stray");

    // Two stand-in worker processes; one will be killed.
    const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const killed = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      const reg = (id: string, wt: string, pid?: number) =>
        orchid(repo, "agent", "register", "--role", "worker", "--id", id, "--worktree", wt, "--status", "running", ...(pid ? ["--pid", String(pid)] : []));
      await reg("w-live", wtLive, live.pid);
      await reg("w-killed", wtKilled, killed.pid);
      await reg("w-gone", wtGone);
      await orchid(repo, "agent", "register", "--role", "orchestrator", "--id", "orch-1", "--worktree", repo, "--status", "running");

      killed.kill("SIGKILL");
      await new Promise((r) => killed.once("exit", r));
      rmSync(wtGone, { recursive: true, force: true });

      const status = await orchid(repo, "status");
      expect(status.code).toBe(0);
      expect(status.out).toContain("Marked w-gone abandoned");
      expect(status.out).toContain("Marked w-killed stalled");
      expect(status.out).toContain(`Orphan worktree ${wtStray} (feat/wt-stray)`);
      expect(status.out).toContain("Could not check sessions for orch-1");

      const json = JSON.parse((await orchid(repo, "status", "--json", "--all")).out);
      const byId = Object.fromEntries(json.agents.map((a: { id: string; status: string }) => [a.id, a.status]));
      expect(byId).toEqual({ "w-live": "running", "w-killed": "stalled", "w-gone": "abandoned", "orch-1": "running" });

      const worktrees = Object.fromEntries(
        json.worktrees.map((w: { path: string; agentIds: string[]; orphan: boolean; prunable: boolean }) => [
          w.path,
          w.prunable ? "missing" : w.orphan ? "orphan" : w.agentIds.join(","),
        ]),
      );
      expect(worktrees).toEqual({
        [repo]: "orch-1",
        [wtLive]: "w-live",
        [wtKilled]: "w-killed",
        [wtStray]: "orphan",
        [wtGone]: "missing",
      });

      // Nothing was deleted.
      expect(existsSync(wtStray)).toBe(true);
      const stateMd = readFileSync(path.join(repo, ".orchid", "STATE.md"), "utf8");
      expect(stateMd).toContain("ORPHAN");
      expect(stateMd).toContain("MISSING (was w-gone)");
    } finally {
      live.kill("SIGKILL");
    }
  });

  it("status --no-reconcile changes nothing", async () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    await orchid(repo, "agent", "register", "--role", "worker", "--id", "w1", "--worktree", wt, "--status", "running");
    rmSync(wt, { recursive: true, force: true });
    await orchid(repo, "status", "--no-reconcile");
    const json = JSON.parse((await orchid(repo, "agent", "show", "w1")).out);
    expect(json.status).toBe("running");
  });
  it("refuses a place name with a leading dash, or one that is another stream's or the orchestrator's place", async () => {
    const repo = tempRepo();
    const places = `${repo}-worktrees`;
    const dash = await orchid(repo, "stream", "open", "s0", "--branch", "feat0", "--worktree=-x");
    expect(dash.code).toBe(1);
    expect(existsSync(path.join(places, "-x"))).toBe(false);
    expect((await orchid(repo, "stream", "open", "s1", "--branch", "feat1", "--worktree", "s1")).code).toBe(0);
    const taken = await orchid(repo, "stream", "open", "s3", "--branch", "feat3", "--worktree", "s1");
    expect(taken.code).toBe(1);
    expect(taken.err).toMatch(/stream s1's/);
    expect(JSON.parse((await orchid(repo, "stream", "list", "--json")).out).map((s: { id: string }) => s.id)).toEqual(["s1"]);
    mkdirSync(path.join(places, ".orchestrator"), { recursive: true });
    const orch = await orchid(repo, "stream", "open", "s4", "--worktree", path.join(places, ".orchestrator"));
    expect(orch.code).toBe(1);
    expect(orch.err).toMatch(/orchestrator's/);
  });
  it("stream update --worktree refuses another stream's place or the orchestrator's, and keeps its own", async () => {
    const repo = tempRepo();
    const places = `${repo}-worktrees`;
    expect((await orchid(repo, "stream", "open", "s1", "--branch", "feat1", "--worktree", "s1")).code).toBe(0);
    expect((await orchid(repo, "stream", "open", "s2")).code).toBe(0);
    const taken = await orchid(repo, "stream", "update", "s2", "--worktree", path.join(places, "s1"));
    expect(taken.code).toBe(1);
    expect(taken.err).toMatch(/stream s1's/);
    mkdirSync(path.join(places, ".orchestrator"), { recursive: true });
    const orch = await orchid(repo, "stream", "update", "s2", "--worktree", path.join(places, ".orchestrator"));
    expect(orch.code).toBe(1);
    expect(orch.err).toMatch(/orchestrator's/);
    const streams = JSON.parse((await orchid(repo, "stream", "list", "--json")).out) as { id: string; worktree: string | null }[];
    expect(streams.find((s) => s.id === "s2")?.worktree ?? null).toBeNull();
    // A stream's own place is not someone else's.
    expect((await orchid(repo, "stream", "update", "s1", "--worktree", path.join(places, "s1"))).code).toBe(0);
  });
  it("stream open and update refuse a worktree inside another stream's place, the orchestrator's, or the main checkout", async () => {
    const repo = tempRepo();
    const places = `${repo}-worktrees`;
    expect((await orchid(repo, "stream", "open", "s1", "--branch", "feat1", "--worktree", "s1")).code).toBe(0);
    mkdirSync(path.join(places, "s1", "sub"), { recursive: true });
    mkdirSync(path.join(places, ".orchestrator", "sub"), { recursive: true });
    mkdirSync(path.join(repo, "sub"), { recursive: true });
    const cases: [string, RegExp][] = [
      [path.join(places, "s1", "sub"), /stream s1's/],
      [path.join(places, ".orchestrator", "sub"), /orchestrator's/],
      [repo, /main checkout/],
      [path.join(repo, "sub"), /main checkout/],
    ];
    for (const [dir, why] of cases) {
      const opened = await orchid(repo, "stream", "open", "s9", "--worktree", dir);
      expect(opened.code, dir).toBe(1);
      expect(opened.err).toMatch(why);
    }
    expect((await orchid(repo, "stream", "open", "s2")).code).toBe(0);
    for (const [dir, why] of cases) {
      const updated = await orchid(repo, "stream", "update", "s2", "--worktree", dir);
      expect(updated.code, dir).toBe(1);
      expect(updated.err).toMatch(why);
    }
    const streams = JSON.parse((await orchid(repo, "stream", "list", "--json")).out) as { id: string; worktree: string | null }[];
    expect(streams.map((s) => s.id).sort()).toEqual(["s1", "s2"]);
    expect(streams.find((s) => s.id === "s2")?.worktree ?? null).toBeNull();
    // An unrelated worktree outside the project, and a stream's own place, are fine.
    const outside = addWorktree(repo, "wt-outside");
    expect((await orchid(repo, "stream", "update", "s2", "--worktree", outside)).code).toBe(0);
    expect((await orchid(repo, "stream", "update", "s1", "--worktree", path.join(places, "s1"))).code).toBe(0);
  });

  it("a refused stream open makes nothing on disk, and a retry gets a fresh clone on its own branch (#317)", async () => {
    const repo = tempRepo();
    const places = `${repo}-worktrees`;
    expect((await orchid(repo, "stream", "open", "s1", "--branch", "orchid/s1", "--worktree", "s1")).code).toBe(0);
    const taken = await orchid(repo, "stream", "open", "s9", "--branch", "orchid/s1", "--worktree", "s9");
    expect(taken.code).toBe(1);
    expect(taken.err).toMatch(/stream s1's/);
    expect(existsSync(path.join(places, "s9"))).toBe(false);
    // The same check, case and refs/heads/ aside.
    const upper = await orchid(repo, "stream", "open", "s9", "--branch", "refs/heads/Orchid/S1", "--worktree", "s9");
    expect(upper.code).toBe(1);
    expect(existsSync(path.join(places, "s9"))).toBe(false);
    // An existing stream name is refused before its place is made too.
    const again = await orchid(repo, "stream", "open", "s1", "--branch", "orchid/other", "--worktree", "s1b");
    expect(again.code).not.toBe(0);
    expect(existsSync(path.join(places, "s1b"))).toBe(false);
    const retry = await orchid(repo, "stream", "open", "s9", "--branch", "orchid/s9", "--worktree", "s9");
    expect(retry.code, retry.err).toBe(0);
    expect(execFileSync("git", ["-C", path.join(places, "s9"), "symbolic-ref", "--short", "HEAD"], { encoding: "utf8" }).trim()).toBe("orchid/s9");
  });
  it("stream open refuses to reuse a place that has another branch checked out (#317)", async () => {
    const repo = tempRepo();
    const places = `${repo}-worktrees`;
    expect((await orchid(repo, "stream", "open", "s1", "--branch", "orchid/s1", "--worktree", "s1")).code).toBe(0);
    expect((await orchid(repo, "stream", "update", "s1", "--status", "dropped")).code).toBe(0);
    const mismatched = await orchid(repo, "stream", "open", "s2", "--branch", "orchid/s2", "--worktree", "s1");
    expect(mismatched.code).toBe(1);
    expect(mismatched.err).toContain(path.join(places, "s1"));
    expect(mismatched.err).toMatch(/orchid\/s1/);
    expect(JSON.parse((await orchid(repo, "stream", "list", "--json")).out).map((s: { id: string }) => s.id)).toEqual(["s1"]);
    // The place's own branch is fine to reuse.
    const same = await orchid(repo, "stream", "open", "s3", "--branch", "orchid/s1", "--worktree", "s1");
    expect(same.code, same.err).toBe(0);
  });

  it("says this month's API spend in status for API billing only (#142)", async () => {
    const repo = tempRepo();
    const { ledger } = testProject(repo);
    ledger.addApiSpent(new Date().toISOString().slice(0, 7), 4.5);
    ledger.setSetting("billing.kind", "subscription");
    expect((await orchid(repo, "status")).out).not.toContain("API $");
    ledger.setSetting("billing.kind", "api");
    expect((await orchid(repo, "status")).out).toContain("API $4.50 of $0 this month.");
  });
});
