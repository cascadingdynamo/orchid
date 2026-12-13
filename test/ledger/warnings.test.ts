import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { acknowledge, openWarnings, overrideReport, raiseWarning } from "../../src/ledger/warnings.js";
import { tempDir, tempRepo } from "../helpers.js";

const W = { rule: "comments", task: "T1", file: "src/a.ts", line: 3, message: "says what changed, not why.", fix: "say why, or delete it.", spot: "// updated to fix the bug" };

describe("the warn-mode standard", () => {
  it("warns once per task, rule and spot, again when the spot changes, and shows a fresh agent the earlier reason", () => {
    const l = new Ledger(path.join(tempDir(), "orchid.db"));
    const first = raiseWarning(l, W, { agent: "a1" });
    expect(first.show).toMatch(/^Orchid warning W\w{6} \[comments\] src\/a.ts:3: says what changed, not why\. Usual fix: say why, or delete it\. To go ahead anyway, give a one-line reason: orchid warn ack W\w{6} "<reason>"\.$/);
    expect(raiseWarning(l, W, { agent: "a1" }).show).toBeUndefined();
    expect(raiseWarning(l, { ...W, task: "T2" }, { agent: "a1" }).show).toBeTruthy();
    expect(raiseWarning(l, { ...W, spot: "// updated again" }, { agent: "a1" }).show).toBeTruthy();
    expect(openWarnings(l, "T1")).toHaveLength(2);

    expect(() => acknowledge(l, first.id, "ok", "a1")).toThrow(/real reason/);
    acknowledge(l, first.id, "the bug number is the why here", "a1");
    expect(raiseWarning(l, W, { agent: "a2" }).show).toBe(`Orchid: ${first.id} [comments] src/a.ts:3: was let through earlier on this task: "the bug number is the why here". Keep to that reason or fix it.`);
    expect(raiseWarning(l, W, { agent: "a2" }).show).toBeUndefined();
    expect(overrideReport(l)).toEqual([{ rule: "comments", raised: 3, overridden: 1, reasons: ["the bug number is the why here"] }]);
    l.close();
  });

  it("guard: a reason accepted in a stream covers that text for the stream's later tasks, and nothing else (#636)", () => {
    const l = new Ledger(path.join(tempDir(), "orchid.db"));
    l.addStream({ id: "s1", lane: "fix" });
    l.addStream({ id: "s2", lane: "fix" });
    for (const [id, stream] of [["T1", "s1"], ["T2", "s1"], ["T3", "s1"], ["T9", "s2"]] as const) l.addTask({ id, title: id, stream_id: stream });
    const first = raiseWarning(l, W, { agent: "a1" });
    acknowledge(l, first.id, "the bug number is the why here", "a1");
    // The same text on the stream's next tasks, even after lines above moved it: one warning in all.
    expect(raiseWarning(l, { ...W, task: "T2" }, { agent: "a2" }).show).toBeUndefined();
    expect(raiseWarning(l, { ...W, task: "T3", line: 9 }, { agent: "a3" }).show).toBeUndefined();
    expect(l.listEvents({ kind: "warning.raised" })).toHaveLength(1);
    expect(openWarnings(l, "T2")).toEqual([]);
    // Strict otherwise: a changed line, another file, another rule, another stream are each warned.
    expect(raiseWarning(l, { ...W, task: "T2", spot: "// updated to fix the other bug" }, { agent: "a2" }).show).toMatch(/^Orchid warning/);
    expect(raiseWarning(l, { ...W, task: "T2", file: "src/b.ts" }, { agent: "a2" }).show).toMatch(/^Orchid warning/);
    expect(raiseWarning(l, { ...W, task: "T2", rule: "docs" }, { agent: "a2" }).show).toMatch(/^Orchid warning/);
    expect(raiseWarning(l, { ...W, task: "T9" }, { agent: "a9" }).show).toMatch(/^Orchid warning/);
    l.close();
  });

  it("holds an agent's move at a warning until it gives a reason; the owner goes ahead with a note", async () => {
    const repo = tempRepo();
    const out: string[] = [];
    const err: string[] = [];
    const cli = (env: NodeJS.ProcessEnv, ...a: string[]) => runCli(a, { cwd: repo, env: { ORCHID_JOBS_DB: path.join(tempDir(), "j.db"), ...env }, out: (s) => out.push(s), err: (s) => err.push(s), echoRuns: false });
    await cli({}, "task", "add", "T1", "x", "--status", "verifying");
    expect(await cli({ ORCHID_ROLE: "worker" }, "task", "done", "T1")).not.toBe(0);
    expect(err.join("\n")).toMatch(/Orchid warning (W\w{6}) \[evidence\] .*no passing run.*Usual fix: commit, then run the tests.*--reason/s);
    const id = /Orchid warning (W\w{6})/.exec(err.join("\n"))![1]!;
    expect(await cli({ ORCHID_ROLE: "worker" }, "warn", "ack", id, "a docs-only task, nothing to run")).toBe(0);
    expect(await cli({ ORCHID_ROLE: "worker" }, "task", "done", "T1")).toBe(0);
    out.length = 0;
    await cli({}, "warn", "report");
    expect(out.join("\n")).toBe('evidence: 1 of 1 went ahead ("a docs-only task, nothing to run")');

    await cli({}, "task", "add", "T2", "y", "--status", "verifying");
    err.length = 0;
    expect(await cli({}, "task", "done", "T2")).toBe(0);
    expect(err.join("\n")).toMatch(/Warning \(block mode would refuse this\): Orchid warning W\w{6} \[evidence\]/);
  });
});

describe("warnings settle when their check runs again", () => {
  it("resolves a gate warning when the same move passes, keeps one per problem across commits, and counts per gate", async () => {
    const { enforce } = await import("../../src/ledger/gates.js");
    const { describeWarningCounts, warningCounts, settleWarnings } = await import("../../src/ledger/warnings.js");
    const l = new Ledger(path.join(tempDir(), "orchid.db"));
    const task = l.addTask({ id: "T1", title: "t" });
    const fail = (sha: string) => ({ ok: false as const, gate: "evidence" as const, reason: `T1 has no passing run on ${sha} from a clean tree.` });
    enforce(l, "warn", task, "done", fail("abcdef1234"));
    enforce(l, "warn", task, "done", fail("0123456789"));
    expect(openWarnings(l, "T1")).toHaveLength(1);
    raiseWarning(l, W);
    expect(describeWarningCounts(warningCounts(l))).toBe("Warnings: 2 open (evidence 1, comments 1).");
    enforce(l, "warn", task, "done", { ok: true });
    expect(openWarnings(l, "T1").map((w) => w.rule)).toEqual(["comments"]);
    // A finding that comes back after it was resolved is a new warning.
    expect(settleWarnings(l, "T1", (w) => w.rule === "comments", [])).toHaveLength(1);
    expect(raiseWarning(l, W).show).toBeTruthy();
    expect(openWarnings(l, "T1")).toHaveLength(1);
    l.close();
  });
});
