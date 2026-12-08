import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { runCli } from "../../src/cli/app.js";
import { formatGatesReport, gatesReport, reviewSlotLines, streamPromotions } from "../../src/ledger/gates-report.js";
import { effectiveMode, setStreamMode, setTaskMode, streamMode } from "../../src/ledger/modes.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { buildBoard } from "../../src/streams/board.js";
import path from "node:path";
import { FakeSessionProbe, selfChecked, tempDir, tempRepo } from "../helpers.js";

function setup(config: Partial<OrchidConfig> = {}) {
  const repo = tempRepo();
  const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
  const ledger = project.ledger;
  ledger.addStream({ id: "parser", lane: "feature" });
  const add = (id: string, risk?: "low" | "medium" | "high") => ledger.addTask({ id, title: id, stream_id: "parser", ...(risk ? { risk } : {}) });
  return { repo, project, ledger, add, config: { ...DEFAULT_CONFIG, ...config } };
}

describe("gate modes per project, stream and task", () => {
  it("layers project, stream and risk tier: low follows the stream, medium is at least block, high is strict", () => {
    const t = setup({ enforcement: "warn", gates: { reuse: "off" } });
    const low = t.add("T1", "low");
    const med = t.add("T2", "medium");
    const high = t.add("T3", "high");
    expect(effectiveMode(t.ledger, t.config, "evidence", low)).toBe("warn");
    expect(effectiveMode(t.ledger, t.config, "evidence", med)).toBe("block");
    expect(effectiveMode(t.ledger, t.config, "evidence", high)).toBe("strict");
    // A gate the project turned off stays off, whatever the tier.
    expect(effectiveMode(t.ledger, t.config, "reuse", high)).toBe("off");

    setStreamMode(t.ledger, t.config, "parser", "all", "block", { owner: false, actor: "orchestrator" });
    expect(effectiveMode(t.ledger, t.config, "evidence", t.ledger.getTask("T1"))).toBe("block");
    expect(streamMode(t.ledger, t.config, "plan", "parser")).toBe("block");
  });

  it("tightening is free; an agent's loosening waits for the owner's yes; the owner's applies at once", () => {
    const t = setup();
    expect(setStreamMode(t.ledger, t.config, "parser", "evidence", "block", { owner: false, actor: "orchestrator" }).applied).toBe(true);
    const asked = setStreamMode(t.ledger, t.config, "parser", "evidence", "warn", { owner: false, actor: "orchestrator" });
    expect(asked).toMatchObject({ applied: false, question: expect.any(Number) });
    expect(streamMode(t.ledger, t.config, "evidence", "parser")).toBe("block");
    expect(setStreamMode(t.ledger, t.config, "parser", "evidence", "warn", { owner: false, actor: "orchestrator" }).message).toContain("Already waiting");
    t.ledger.answerQuestion(asked.question!, "yes", OWNER);
    expect(streamMode(t.ledger, t.config, "evidence", "parser")).toBe("warn");
    expect(t.ledger.eventsSince(0, "gates.changed").at(-1)!.payload).toMatchObject({ to: "warn", approved: `question #${asked.question}` });

    // A no leaves it as it was.
    setStreamMode(t.ledger, t.config, "parser", "plan", "block", { owner: false, actor: "orchestrator" });
    const no = setStreamMode(t.ledger, t.config, "parser", "plan", "off", { owner: false, actor: "orchestrator" });
    t.ledger.answerQuestion(no.question!, "no", OWNER);
    expect(streamMode(t.ledger, t.config, "plan", "parser")).toBe("block");

    expect(setStreamMode(t.ledger, t.config, "parser", "plan", "warn", { owner: true, actor: "owner" }).applied).toBe(true);
    expect(() => setStreamMode(t.ledger, t.config, "parser", "plan", "strict" as never, { owner: true, actor: "owner" })).toThrow(/Strict is for one task/);
  });

  it("a task can be made strict, never looser", () => {
    const t = setup();
    t.add("T1", "low");
    expect(setTaskMode(t.ledger, t.config, "T1", "all", "strict", "orchestrator").applied).toBe(true);
    expect(effectiveMode(t.ledger, t.config, "evidence", t.ledger.getTask("T1"))).toBe("strict");
    expect(() => setTaskMode(t.ledger, t.config, "T1", "all", "warn", "orchestrator")).toThrow(/only be made stricter/);
    expect(setTaskMode(t.ledger, t.config, "T1", "all", "block", "orchestrator").applied).toBe(false);
  });

  it("shows modes on the board and suggests per-stream promotions", () => {
    const t = setup();
    t.add("T1", "high");
    t.add("T2");
    const board = buildBoard(t.ledger, t.config);
    expect(board.rows[0]!.gates).toBe("warn (project)");
    expect(board.rows[0]!.stages.ready.map((c) => c.mode)).toEqual(["strict", "warn"]);
    t.ledger.updateTask("T2", { status: "done" });
    expect(streamPromotions(t.ledger, t.config, 7)[0]).toMatchObject({ stream: "parser", mode: "warn", advice: expect.stringContaining("ready for block") });
    t.ledger.logEvent("gate.would_block", { gate: "evidence", task: "T1", reason: "x" });
    expect(streamPromotions(t.ledger, t.config, 7)[0]!.advice).toContain("keep warning");
    expect(gatesReport(t.ledger, t.config, 7).map((r) => r.gate)).toContain("review");
  });

  it("lists quiet guards with what they guard against; a quiet security guard is never offered for turning off (#103 rule 5)", () => {
    const t = setup({ enforcement: "block" });
    t.ledger.logEvent("gate.blocked", { gate: "patterns", task: "T1", reason: "raw colour" });
    // A month on, nothing has fired in the last week.
    const later = Date.now() + 30 * 86_400_000;
    const rows = gatesReport(t.ledger, t.config, 7, later);
    const approval = rows.find((r) => r.gate === "approval")!;
    expect(approval).toMatchObject({ security: true, protects: expect.stringContaining("owner") });
    expect(approval.review).toContain("security or permission guard");
    expect(approval.review).not.toMatch(/turn(ing)? it off/i);
    const patterns = rows.find((r) => r.gate === "patterns")!;
    expect(patterns.security).toBe(false);
    expect(patterns.review).toMatch(/Is that threat still there\? Turning it off is your call/);
    // When it last caught something counts all history, not only the window.
    expect(patterns.last).toBeDefined();
    expect(patterns.review).toContain("last caught something");
    expect(approval.review).toContain("never caught anything");
    const text = formatGatesReport(rows, 7);
    expect(text).toContain("approval (block)");
    expect(text).toMatch(/approval[^\n]*\n\s+Quiet: guards against/);
    // The weekly review slot names them, security guards marked, beside the gates ready for block.
    expect(reviewSlotLines(rows).join("\n")).toMatch(/Quiet guards to review with what they protect \(orchid gates report\): [^\n]*approval \(security\)[^\n]*patterns/);
    // A gate that fired in the window is not quiet, so not up for review.
    expect(gatesReport(t.ledger, t.config, 7).find((r) => r.gate === "patterns")!.review).toBeUndefined();
  });

  it("a strict task needs a clean adversarial review on its head commit to be done", async () => {
    const t = setup({ enforcement: "block" });
    const out: string[] = [];
    const err: string[] = [];
    const env = { ORCHID_JOBS_DB: path.join(tempDir(), "jobs.db") };
    const cli = (...args: string[]) => runCli(args, { cwd: t.repo, env, out: (s) => out.push(s), err: (s) => err.push(s), echoRuns: false });
    t.ledger.addTask({ id: "T9", title: "Risky", status: "verifying", risk: "high" });
    selfChecked(t.ledger, "T9");
    await cli("run", "test", "--task", "T9", "--", "true");
    expect(await cli("task", "done", "T9")).not.toBe(0);
    expect(err.join("\n")).toContain("needs a clean adversarial review");
    await cli("task", "review", "T9", "--adversarial", "--verdict", "issues", "--summary", "undo path untested");
    expect(await cli("task", "done", "T9")).not.toBe(0);
    await cli("task", "review", "T9", "--adversarial", "--verdict", "clean");
    expect(await cli("task", "done", "T9")).toBe(0);
    await cli("task", "show", "T9");
    expect(out.join("\n")).toContain("Gate mode: strict");
    t.project.close();
  });
});
