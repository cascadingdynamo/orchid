import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { orchestratorPlace } from "../../src/git/admin.js";
import { describe, expect, it } from "vitest";
import { GitWorktreeSource } from "../../src/git/worktrees.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { PidSessionProbe, reconcile } from "../../src/ledger/reconcile.js";
import { addWorktree, FakeSessionProbe, NO_SUCH_PID, tempRepo } from "../helpers.js";

function setup() {
  const repo = tempRepo();
  const ledger = new Ledger(":memory:");
  const source = new GitWorktreeSource(repo);
  const probe = new FakeSessionProbe();
  return { repo, ledger, source, probe };
}

describe("reconcile", () => {
  it("never reports Orchid's own orchestrator place as an orphan (#521)", () => {
    const { repo, ledger, source, probe } = setup();
    const place = orchestratorPlace(repo);
    mkdirSync(path.dirname(place), { recursive: true });
    execFileSync("git", ["-C", repo, "worktree", "add", "-q", "--detach", place], { stdio: "ignore" });
    const stray = addWorktree(repo, "stray");
    const result = reconcile(ledger, source, probe);
    expect(result.orphans.map((o) => o.path)).toEqual([stray]);
    expect(ledger.listEvents({ kind: "worktree.orphan" }).map((e) => e.payload.path)).toEqual([stray]);
  });


  it("reports a worktree with no agent as an orphan, never deletes it, and logs it once", () => {
    const { repo, ledger, source, probe } = setup();
    const wt = addWorktree(repo, "stray");

    const first = reconcile(ledger, source, probe);
    expect(first.orphans.map((o) => o.path)).toEqual([wt]);
    expect(source.list().map((w) => w.path)).toContain(wt);

    reconcile(ledger, source, probe);
    expect(ledger.listEvents({ kind: "worktree.orphan" })).toHaveLength(1);
  });

  it("never treats the main worktree as an orphan", () => {
    const { ledger, source, probe } = setup();
    expect(reconcile(ledger, source, probe).orphans).toEqual([]);
  });

  it("marks a started agent abandoned when its worktree is gone", () => {
    const { repo, ledger, source, probe } = setup();
    const wt = addWorktree(repo, "wt-a");
    ledger.registerAgent({ role: "worker", id: "w1", worktree_path: wt, status: "running" });
    probe.set("w1", "live");
    rmSync(wt, { recursive: true, force: true });

    const result = reconcile(ledger, source, probe);
    expect(result.abandoned.map((a) => a.id)).toEqual(["w1"]);
    expect(ledger.getAgent("w1")!.status).toBe("abandoned");
    expect(ledger.listEvents({ kind: "agent.updated" })[0]!.actor).toBe("reconcile");
  });

  it("leaves a queued agent alone while its worktree does not exist yet", () => {
    const { repo, ledger, source, probe } = setup();
    ledger.registerAgent({ role: "worker", id: "w1", worktree_path: `${repo}-future` });
    reconcile(ledger, source, probe);
    expect(ledger.getAgent("w1")!.status).toBe("queued");
  });

  it("leaves finished agents alone even when their worktree is gone", () => {
    const { repo, ledger, source, probe } = setup();
    ledger.registerAgent({ role: "worker", id: "w1", worktree_path: `${repo}-merged`, status: "done" });
    reconcile(ledger, source, probe);
    expect(ledger.getAgent("w1")!.status).toBe("done");
  });

  it("marks a running agent with a dead session stalled, and reports unknown ones", () => {
    const { repo, ledger, source, probe } = setup();
    const a = addWorktree(repo, "wt-a");
    const b = addWorktree(repo, "wt-b");
    const c = addWorktree(repo, "wt-c");
    ledger.registerAgent({ role: "worker", id: "dead", worktree_path: a, status: "running" });
    ledger.registerAgent({ role: "worker", id: "live", worktree_path: b, status: "running" });
    ledger.registerAgent({ role: "worker", id: "unknown", worktree_path: c, status: "running" });
    probe.set("dead", "dead");
    probe.set("live", "live");

    const result = reconcile(ledger, source, probe);
    expect(result.stalled.map((x) => x.id)).toEqual(["dead"]);
    expect(result.unchecked.map((x) => x.id)).toEqual(["unknown"]);
    expect(ledger.getAgent("live")!.status).toBe("running");
    expect(result.orphans).toEqual([]);
  });

  it("is idempotent", () => {
    const { repo, ledger, source, probe } = setup();
    const wt = addWorktree(repo, "wt-a");
    ledger.registerAgent({ role: "worker", id: "w1", worktree_path: wt, status: "running" });
    probe.set("w1", "dead");
    reconcile(ledger, source, probe);
    const eventsAfterFirst = ledger.listEvents().length;
    const second = reconcile(ledger, source, probe);
    expect(second.stalled).toEqual([]);
    expect(ledger.listEvents().length).toBe(eventsAfterFirst);
  });
});

describe("PidSessionProbe", () => {
  const probe = new PidSessionProbe();
  const agent = (pid: number | null) =>
    ({ id: "x", pid }) as Parameters<PidSessionProbe["liveness"]>[0];

  it("is live for this process, dead for a pid that does not exist, unknown without a pid", () => {
    expect(probe.liveness(agent(process.pid))).toBe("live");
    expect(probe.liveness(agent(NO_SUCH_PID))).toBe("dead");
    expect(probe.liveness(agent(null))).toBe("unknown");
  });
});
