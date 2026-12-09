import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { fileTask } from "../../src/direction/admit.js";
import { markForgeRun } from "../../src/direction/evidence.js";
import { setGoal } from "../../src/direction/goals.js";
import { recordServes } from "../../src/direction/record.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { git, tempRepo } from "../helpers.js";

/** The ledger whose write lock is watched: every git Orchid runs notes whether it was held. */
const watch: { ledger?: Ledger; underLock: string[][]; total: number } = { underLock: [], total: 0 };

vi.mock("../../src/git/daemon-git.js", async (actual) => {
  const real = await actual<typeof import("../../src/git/daemon-git.js")>();
  const note = (args: string[]) => {
    watch.total++;
    if (watch.ledger?.db.inTransaction) watch.underLock.push(args);
  };
  return {
    ...real,
    spawnGit: (args: string[], options: Parameters<typeof real.spawnGit>[1]) => {
      note(args);
      return real.spawnGit(args, options);
    },
    execGit: ((args: string[], options: Parameters<typeof real.execGit>[1]) => {
      note(args);
      return real.execGit(args, options);
    }) as typeof real.execGit,
    // The evidence's reads go through gate-read, which runs runGit (#364).
    runGit: ((args: string[], options: Parameters<typeof real.runGit>[1]) => {
      note(args);
      return real.runGit(args, options);
    }) as typeof real.runGit,
  };
});

afterEach(() => {
  watch.ledger?.close();
  watch.ledger = undefined;
  watch.underLock = [];
  watch.total = 0;
});

/** Goal M3, parent P1 serving it in stream s1 (its own commit off main), and a red forge run on that commit. */
function admittable() {
  const repo = tempRepo();
  git(repo, "checkout", "-q", "-b", "orchid/s1");
  writeFileSync(path.join(repo, "s1.txt"), "s1\n");
  git(repo, "add", "s1.txt");
  git(repo, "commit", "-q", "-m", "s1");
  const sha = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "main");
  const ledger = new Ledger(":memory:");
  setGoal(ledger, "M3", {}, { owner: true, actor: "owner" });
  ledger.addStream({ id: "s1", branch: "orchid/s1" });
  ledger.addTask({ id: "P1", title: "Parser", status: "planned", milestone: "M3", stream_id: "s1" });
  recordServes(ledger, "P1", { kind: "goal", ref: "M3" });
  const run = ledger.startRun({ task_id: "P1", stream_id: "s1", kind: "ci", command: `github checks on ${sha.slice(0, 10)}`, cwd: repo, commit_sha: sha, clean: true });
  markForgeRun(ledger, run, sha);
  ledger.finishRun(run.id, 1, 0);
  return { repo, ledger, run, ctx: { root: repo, config: DEFAULT_CONFIG } };
}

describe("filing a task runs no git while the ledger's write lock is held (#317)", () => {
  it("judges the evidence with git first, then admits and claims inside the transaction from git's kept answers", () => {
    const { ledger, run, ctx } = admittable();
    watch.ledger = ledger;
    const filed = fileTask(ledger, { task: { id: "X1", title: "Fix the red CI", status: "inbox", parent: "P1" }, by: { agent: true, id: "P1" }, serves: `bug:run:${run.id}`, ctx });
    expect(filed).toMatchObject({ task: { id: "X1", status: "planned" }, admitted: { parent: "P1" } });
    expect(watch.total).toBeGreaterThan(0);
    expect(watch.underLock).toEqual([]);
    // The claim was still checked under the lock: the same evidence admits nothing else.
    const second = fileTask(ledger, { task: { id: "X2", title: "Another", status: "inbox", parent: "P1" }, by: { agent: true, id: "P1" }, serves: `bug:run:${run.id}`, ctx });
    expect(second).toMatchObject({ task: { id: "X2", status: "inbox" } });
    expect((second as { hint?: string }).hint).toContain("already admitted X1");
    expect(watch.underLock).toEqual([]);
  });

  it("admits nothing when a git question appears only inside the transaction: the facts changed, so it cannot tell", () => {
    const { repo, ledger, run, ctx } = admittable();
    watch.ledger = ledger;
    // Between the look and the lock, the parent moves to another stream, on a branch that holds the
    // same commit: run again with git, the rule would admit it; with git's kept answers it cannot tell.
    git(repo, "branch", "orchid/s2", "orchid/s1");
    const begin = ledger.transaction.bind(ledger);
    let moved = false;
    vi.spyOn(ledger, "transaction").mockImplementation((fn) => {
      if (!moved) {
        moved = true;
        ledger.addStream({ id: "s2", branch: "orchid/s2" });
        ledger.updateTask("P1", { stream_id: "s2" });
        ledger.db.prepare("UPDATE runs SET stream_id = 's2' WHERE id = ?").run(run.id);
        ledger.setSetting(`run.forge:${run.id}`, JSON.stringify({ sha: run.commit_sha, stream: "s2" }));
      }
      return begin(fn);
    });
    const filed = fileTask(ledger, { task: { id: "X1", title: "Fix the red CI", status: "inbox", parent: "P1" }, by: { agent: true, id: "P1" }, serves: `bug:run:${run.id}`, ctx });
    expect(filed).toMatchObject({ task: { id: "X1", status: "inbox" } });
    expect((filed as { hint?: string }).hint).toContain("are not proof of a failure");
    expect(watch.underLock).toEqual([]);
  });
});
