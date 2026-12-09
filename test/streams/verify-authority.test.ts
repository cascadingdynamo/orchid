import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { checkMove } from "../../src/ledger/gates.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { taskLanding } from "../../src/streams/landed.js";
import { bindChecker, issueAuthor, needsReproduction, ownerFiled, parseVerification, recordCantReproduce, uncheckedPoints } from "../../src/streams/verify.js";
import { recordLanding, workState } from "../../src/streams/work-state.js";
import { recordVerification } from "../../src/streams/verify.js";
import { runCli } from "../../src/cli/app.js";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
    recordVerification(ledger, ledger.getTask("GH-7")!, { commit: "c1", proof: "npm test => ok", points: [], actor: "v1" }, { id: "owner", kind: "owner" });
    expect(workState(ledger, t)).toBe("landed");
  });

  it("verified needs every point of the issue covered and a proof", () => {
    const ledger = new Ledger(":memory:");
    const t = landedTask(ledger);
    recordVerification(ledger, ledger.getTask("GH-7")!, { commit: "c1", proof: "npm test => ok", points: [{ text: "tabs count as one column", ok: true, evidence: "t.test.ts" }], actor: "v1" }, { id: "owner", kind: "owner" });
    expect(workState(ledger, t)).toBe("landed");
    const both = [
      { text: "tabs count as one column", ok: true, evidence: "t.test.ts" },
      { text: "errors name the column", ok: true, evidence: "e.test.ts" },
    ];
    recordVerification(ledger, ledger.getTask("GH-7")!, { commit: "c1", proof: "", points: both, actor: "v1" }, { id: "owner", kind: "owner" });
    expect(workState(ledger, t)).toBe("landed");
    recordVerification(ledger, ledger.getTask("GH-7")!, { commit: "c1", proof: "npm test => ok", points: both, actor: "v1" }, { id: "owner", kind: "owner" });
    expect(workState(ledger, t)).toBe("verified");
  });

  it("a ticked line with an empty or very short claim checks no point", () => {
    const ledger = new Ledger(":memory:");
    const t = landedTask(ledger);
    const report = parseVerification("## Proof\n- npm test => ok\n## Checklist\n- [x] => fine\n- [x] the => yes\n");
    recordVerification(ledger, ledger.getTask("GH-7")!, { commit: "c1", proof: report.proof, points: report.points, actor: "v1" }, { id: "owner", kind: "owner" });
    expect(uncheckedPoints(ledger, t, ["tabs count as one column", "errors name the column"])).toHaveLength(2);
    expect(workState(ledger, t)).toBe("landed");
  });
});

describe("finding 3, #433: only the verifier Orchid registered for the task, or the owner, records its verification", () => {
  it("task verify takes one rule: the orchestrator, an implementer and a --kind reviewer are refused; the bound verifier and the owner record", async () => {
    const repo = tempRepo();
    const run = async (argv: string[], env: NodeJS.ProcessEnv) => {
      const err: string[] = [];
      const code = await runCli(argv, { cwd: repo, env: { PATH: process.env.PATH, ...env }, out: () => {}, err: (t) => err.push(t) });
      return { code, err: err.join("\n") };
    };
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l.registerAgent({ id: "w1", role: "worker", task_id: "GH-7", session_id: "sub-w1" });
    // A reviewer by its own say: no binding.
    l.registerAgent({ id: "r1", role: "worker", session_id: "sub-r1", kind: "reviewer", task_id: "GH-7", worktree_path: path.join(repo, "x") });
    // Bound as GH-7's verifier, as `agent register --verify GH-7` binds it; and one bound to reproduce only.
    l.registerAgent({ id: "v1", role: "worker", session_id: "sub-v1", kind: "reviewer", task_id: "GH-7", worktree_path: path.join(repo, "verify-GH-7") });
    bindChecker(l, "v1", "GH-7", "verify");
    l.registerAgent({ id: "p1", role: "worker", session_id: "sub-p1", kind: "reviewer", task_id: "GH-7", worktree_path: path.join(repo, "repro-GH-7") });
    bindChecker(l, "p1", "GH-7", "reproduce");
    // A verifier bound to the task that also worked on it.
    l.registerAgent({ id: "v2", role: "worker", session_id: "sub-v2", kind: "reviewer", task_id: "GH-7", worktree_path: path.join(repo, "verify-GH-7-b") });
    bindChecker(l, "v2", "GH-7", "verify");
    l.setSetting("github.body:7", BODY);
    l.addTask({ id: "GH-7", title: "Tabs", status: "done", issue: 7, owner_agent: "v2" });
    l.close();
    // Inside the project: an agent's --file outside it and its worktrees is refused.
    const report = path.join(repo, "report.md");
    writeFileSync(report, "## Proof\n- npm test => ok\n## Checklist\n- [x] tabs count as one column => t.test.ts\n- [x] errors name the column => e.test.ts\n");
    const verify = (env: NodeJS.ProcessEnv) => run(["task", "verify", "GH-7", "--file", report, "--commit", "c1"], env);
    const orch = await verify({ ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch" });
    expect(orch.code).toBe(1);
    expect(orch.err).toMatch(/Only you or a checking agent Orchid registered for GH-7 \(`orchid agent register --role worker --verify GH-7`\) records its verification; orchestrator is not one\./);
    for (const session of ["sub-w1", "sub-r1", "sub-p1"]) expect((await verify({ ORCHID_ROLE: "worker", ORCHID_SESSION_ID: session })).err, session).toMatch(/is not one/);
    expect((await verify({ ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "sub-v2" })).err).toMatch(/worked on GH-7/);
    const fresh = await verify({ ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "sub-v1" });
    expect(fresh.err).toBe("");
    expect(fresh.code).toBe(0);
    // The owner records one too.
    expect((await verify({})).code).toBe(0);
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
    const r = recordCantReproduce(ledger, t, "no steps", "v1", ownerFiled(ledger, 10), { id: "owner", kind: "owner" });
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

// #433, one class: every record of a check result is written by writeCheckRecord, after checkRecorderProblem.
describe("check results have one writer (#433)", () => {
  const sources = (dir = "src"): { file: string; text: string }[] =>
    readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return sources(full);
      return full.endsWith(".ts") ? [{ file: full.split(path.sep).join("/"), text: readFileSync(full, "utf8") }] : [];
    });

  it("no file names a check record's key but its definition, and only writeCheckRecord stores one, after asking checkRecorderProblem", () => {
    const all = sources();
    for (const { file, text } of all) {
      for (const key of ["task.repro:", "task.cantrepro:", "work.verified:"]) {
        const n = text.split(key).length - 1;
        expect(n, `${file}: ${key}`).toBe((file === "src/streams/verify.ts" && key !== "work.verified:") || (file === "src/streams/work-state.ts" && key === "work.verified:") ? 1 : 0);
      }
      for (const m of text.matchAll(/setSetting\(\s*(reproKey|cantKey|verifiedKey)\([^)]*\)\s*,\s*([^)]*)\)/g)) {
        // Only forgetting one (a reverted landing) writes the key directly, and it writes nothing.
        expect(`${file}: ${m[0]}`).toMatch(/^src\/streams\/work-state\.ts: setSetting\(verifiedKey\(taskId\), ""\)$/);
      }
    }
    const verify = all.find((s) => s.file === "src/streams/verify.ts")!.text;
    const writer = verify.slice(verify.indexOf("function writeCheckRecord("), verify.indexOf("\n}\n", verify.indexOf("function writeCheckRecord(")));
    expect(writer.indexOf("checkRecorderProblem(")).toBeGreaterThan(-1);
    expect(writer.indexOf("checkRecorderProblem(")).toBeLessThan(writer.indexOf("ledger.setSetting(key"));
    for (const fn of ["recordReproduction", "recordCantReproduce", "recordVerification"]) {
      const body = verify.slice(verify.indexOf(`export function ${fn}(`), verify.indexOf("\n}\n", verify.indexOf(`export function ${fn}(`)));
      expect(body, fn).toMatch(/writeCheckRecord\(/);
      expect(body, fn).not.toMatch(/setSetting\(/);
    }
  });
});
