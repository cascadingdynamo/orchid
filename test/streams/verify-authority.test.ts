import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { checkMove } from "../../src/ledger/gates.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { taskLanding } from "../../src/streams/landed.js";
import { issueAuthor, needsReproduction, ownerFiled, parseVerification, recordCantReproduce, uncheckedPoints } from "../../src/streams/verify.js";
import { recordLanding, recordVerification, workState } from "../../src/streams/work-state.js";
import { runCli } from "../../src/cli/app.js";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { tempDir, tempRepo } from "../helpers.js";

const BODY = "- tabs count as one column\n- errors name the column\n";

function landedTask(ledger: Ledger) {
  ledger.setSetting("github.body:7", BODY);
  const t = ledger.addTask({ id: "GH-7", title: "Tabs", status: "done", issue: 7 });
  recordLanding(ledger, "GH-7", { commit: "c1" });
  return t;
}

describe("finding 2: verified means something was checked", () => {
  it("a verification that checked no point is not verified", () => {
    const ledger = new Ledger(":memory:");
    const t = landedTask(ledger);
    recordVerification(ledger, "GH-7", { commit: "c1", proof: "npm test => ok", points: [], actor: "v1" });
    expect(workState(ledger, t)).toBe("landed");
  });

  it("verified needs every point of the issue covered and a proof", () => {
    const ledger = new Ledger(":memory:");
    const t = landedTask(ledger);
    recordVerification(ledger, "GH-7", { commit: "c1", proof: "npm test => ok", points: [{ text: "tabs count as one column", ok: true, evidence: "t.test.ts" }], actor: "v1" });
    expect(workState(ledger, t)).toBe("landed");
    const both = [
      { text: "tabs count as one column", ok: true, evidence: "t.test.ts" },
      { text: "errors name the column", ok: true, evidence: "e.test.ts" },
    ];
    recordVerification(ledger, "GH-7", { commit: "c1", proof: "", points: both, actor: "v1" });
    expect(workState(ledger, t)).toBe("landed");
    recordVerification(ledger, "GH-7", { commit: "c1", proof: "npm test => ok", points: both, actor: "v1" });
    expect(workState(ledger, t)).toBe("verified");
  });

  it("a ticked line with an empty or very short claim checks no point", () => {
    const ledger = new Ledger(":memory:");
    const t = landedTask(ledger);
    const report = parseVerification("## Proof\n- npm test => ok\n## Checklist\n- [x] => fine\n- [x] the => yes\n");
    recordVerification(ledger, "GH-7", { commit: "c1", proof: report.proof, points: report.points, actor: "v1" });
    expect(uncheckedPoints(ledger, t, ["tabs count as one column", "errors name the column"])).toHaveLength(2);
    expect(workState(ledger, t)).toBe("landed");
  });
});

describe("finding 3: the implementer does not verify its own task", () => {
  it("task verify refuses an agent that worked on the task", async () => {
    const repo = tempRepo();
    const run = async (argv: string[], env: NodeJS.ProcessEnv) => {
      const err: string[] = [];
      const code = await runCli(argv, { cwd: repo, env: { PATH: process.env.PATH, ...env }, out: () => {}, err: (t) => err.push(t) });
      return { code, err: err.join("\n") };
    };
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l.registerAgent({ id: "w1", role: "worker", task_id: "GH-7", session_id: "sub-w1" });
    l.registerAgent({ id: "v1", role: "worker", session_id: "sub-v1", kind: "reviewer" });
    l.setSetting("github.body:7", BODY);
    l.addTask({ id: "GH-7", title: "Tabs", status: "done", issue: 7, owner_agent: "w1" });
    l.close();
    // Inside the project: an agent's --file outside it and its worktrees is refused.
    const report = path.join(repo, "report.md");
    writeFileSync(report, "## Proof\n- npm test => ok\n## Checklist\n- [x] tabs count as one column => t.test.ts\n- [x] errors name the column => e.test.ts\n");
    const own = await run(["task", "verify", "GH-7", "--file", report, "--commit", "c1"], { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "sub-w1" });
    expect(own.code).toBe(1);
    expect(own.err).toMatch(/worked on GH-7/);
    const fresh = await run(["task", "verify", "GH-7", "--file", report, "--commit", "c1"], { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "sub-v1" });
    expect(fresh.code).toBe(0);
  });
});

describe("finding 7: reproduce bugs, not features; unknown authors are not the owner", () => {
  it("the repro gate holds only bug-kind tasks", () => {
    const ledger = new Ledger(":memory:");
    const feature = ledger.addTask({ id: "GH-1", title: "Add export", status: "planned", issue: 1, lane: "feature" });
    const fix = ledger.addTask({ id: "GH-2", title: "Export crashes", status: "planned", issue: 2, lane: "fix" });
    const labelled = ledger.addTask({ id: "GH-3", title: "Odd", status: "planned", issue: 3, lane: "feature" });
    ledger.setSetting("github.labels:3", JSON.stringify(["orchid", "bug"]));
    expect(needsReproduction(ledger, feature)).toBe(false);
    expect(needsReproduction(ledger, fix)).toBe(true);
    expect(needsReproduction(ledger, labelled)).toBe(true);
    const dir = tempDir();
    const gate = checkMove({ ledger, orchidDir: dir, root: dir, config: DEFAULT_CONFIG }, feature, "ready");
    expect(gate.gate).not.toBe("repro");
  });

  it("an unknown author, or an issue Orchid filed, is not owner-filed; it is labelled and noted, not dropped silently", () => {
    const ledger = new Ledger(":memory:");
    expect(issueAuthor(ledger, 9)).toBe("unknown");
    expect(ownerFiled(ledger, 9)).toBe(false);
    ledger.setSetting("github.access", JSON.stringify({ login: "marc" }));
    ledger.setSetting("github.author:9", "marc");
    expect(ownerFiled(ledger, 9)).toBe(true);
    ledger.setSetting("github.created:9", "orchid");
    expect(ownerFiled(ledger, 9)).toBe(false);
    const t = ledger.addTask({ id: "GH-10", title: "Who?", status: "planned", issue: 10, lane: "fix" });
    const r = recordCantReproduce(ledger, t, "no steps", "v1", ownerFiled(ledger, 10));
    expect(r.dropped).toBe(true);
    expect(ledger.listEvents({ kind: "task.cant_reproduce", limit: 5 })[0]!.payload).toMatchObject({ author: "unknown" });
  });
});

describe("finding 9: a squash-merged PR lands its tasks", () => {
  it("lands a task whose commits are not on main when its stream's PR merged, with the merge commit", () => {
    const ledger = new Ledger(":memory:");
    ledger.addStream({ id: "web", branch: "orchid/web" });
    const t = ledger.addTask({ id: "T1", title: "Login", status: "done", stream_id: "web" });
    const run = ledger.startRun({ task_id: "T1", command: "npm test", kind: "test", cwd: "/tmp", commit_sha: "aaa" });
    ledger.finishRun(run.id, 0, 5);
    const probe = { onBranch: () => true, onBase: () => false };
    expect(taskLanding(ledger, t, { probe, pr: { number: 4, merged: true, mergeCommitSha: "squash1" } })).toEqual({ landed: true, commit: "squash1" });
    expect(taskLanding(ledger, t, { probe, pr: { number: 4, merged: false } }).landed).toBe(false);
  });
});
