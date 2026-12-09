import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { FORUM_TAGS, taskTags } from "../../src/discord/forum-tags.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { renderStateMarkdown } from "../../src/ledger/state.js";
import { buildBoard } from "../../src/streams/board.js";
import { clearLanding, landingProof, progressLine, recordLanding, statusLabel, workState } from "../../src/streams/work-state.js";
import { recordVerification } from "../../src/streams/verify.js";

function setup() {
  const ledger = new Ledger(":memory:");
  ledger.addStream({ id: "parser", branch: "orchid/parser" });
  return ledger;
}

describe("built, landed, verified", () => {
  it("a done task on an unmerged branch is built, never a bare done", () => {
    const ledger = setup();
    const t = ledger.addTask({ id: "T1", title: "Tokens", status: "done", stream_id: "parser" });
    expect(workState(ledger, t)).toBe("built");
    expect(statusLabel(ledger, t)).toBe("built");
    expect(landingProof(ledger, t)).toBeUndefined();
  });

  it("an unfinished task shows its ledger status", () => {
    const ledger = setup();
    const t = ledger.addTask({ id: "T1", title: "Tokens", status: "running", stream_id: "parser" });
    expect(workState(ledger, t)).toBeUndefined();
    expect(statusLabel(ledger, t)).toBe("running");
  });

  it("a merged stream lands its tasks, with the stream's PR as the proof", () => {
    const ledger = setup();
    const t = ledger.addTask({ id: "T1", title: "Tokens", status: "done", stream_id: "parser" });
    ledger.setSetting("github.pr:parser", JSON.stringify({ number: 40, url: "https://github.com/o/r/pull/40" }));
    ledger.updateStream("parser", { status: "merged" });
    expect(workState(ledger, t)).toBe("landed");
    expect(landingProof(ledger, t)).toEqual({ label: "PR #40", url: "https://github.com/o/r/pull/40" });
  });

  it("a recorded landing by commit lands a task with no stream; the commit links when a forge is known", () => {
    const ledger = setup();
    const t = ledger.addTask({ id: "T2", title: "Loose", status: "done" });
    recordLanding(ledger, "T2", { commit: "abcdef1234567890" });
    expect(workState(ledger, t)).toBe("landed");
    expect(landingProof(ledger, t, (sha) => `https://x/commit/${sha}`)).toEqual({ label: "commit abcdef1234", url: "https://x/commit/abcdef1234567890" });
  });

  it("verified needs a landing and every checklist point checked", () => {
    const ledger = setup();
    const t = ledger.addTask({ id: "T3", title: "Errors", status: "done" });
    recordVerification(ledger, ledger.getTask("T3")!, { commit: "c1", proof: "npm test", actor: "verifier", points: [{ text: "Errors", ok: true, evidence: "test/errors.test.ts" }] }, { id: "owner", kind: "owner" });
    expect(workState(ledger, t)).toBe("built");
    recordLanding(ledger, "T3", { commit: "c1" });
    expect(workState(ledger, t)).toBe("verified");
    recordVerification(ledger, ledger.getTask("T3")!, { commit: "c1", proof: "npm test", actor: "verifier", points: [{ text: "Errors", ok: true, evidence: "x" }, { text: "and the column", ok: false, evidence: "" }] }, { id: "owner", kind: "owner" });
    expect(workState(ledger, t)).toBe("landed");
    clearLanding(ledger, "T3");
    expect(workState(ledger, t)).toBe("built");
  });

  it("progress counts each state, not a bare done", () => {
    const ledger = setup();
    const a = ledger.addTask({ id: "A", title: "a", status: "done", stream_id: "parser" });
    const b = ledger.addTask({ id: "B", title: "b", status: "done" });
    const c = ledger.addTask({ id: "C", title: "c", status: "running", stream_id: "parser" });
    recordLanding(ledger, "B", { commit: "c1" });
    expect(progressLine(ledger, [a, b, c])).toBe("1 built, 1 landed of 3");
    expect(progressLine(ledger, [c])).toBe("0 built of 1");
  });
});

describe("every surface shows the work state", () => {
  it("the board has built, landed and verified columns and no done column", () => {
    const ledger = setup();
    ledger.addTask({ id: "A", title: "a", status: "done", stream_id: "parser" });
    ledger.addTask({ id: "B", title: "b", status: "done", stream_id: "parser" });
    recordLanding(ledger, "B", { commit: "c1" });
    const row = buildBoard(ledger, DEFAULT_CONFIG).rows[0]!;
    expect(Object.keys(row.stages)).not.toContain("done");
    expect(row.stages.built.map((c) => c.id)).toEqual(["A"]);
    expect(row.stages.landed.map((c) => c.id)).toEqual(["B"]);
  });

  it("STATE.md shows a done task as built, or its label from the snapshot", () => {
    const ledger = setup();
    const t = ledger.addTask({ id: "A", title: "a", status: "done", stream_id: "parser" });
    const md = renderStateMarkdown({ generatedAt: "T", agents: [], tasks: [t], openQuestions: [] });
    expect(md).toContain("| A | built | a |");
    expect(md).not.toMatch(/\| done \|/);
    recordLanding(ledger, "A", { commit: "c1" });
    expect(renderStateMarkdown({ generatedAt: "T", agents: [], tasks: [t], openQuestions: [], labels: { A: statusLabel(ledger, t) } })).toContain("| A | landed | a |");
  });

  it("forum tags say built or landed, never done", () => {
    const ledger = setup();
    const t = ledger.addTask({ id: "A", title: "a", status: "done", stream_id: "parser" });
    expect(taskTags(ledger, t)[0]).toBe("built");
    recordLanding(ledger, "A", { commit: "c1" });
    expect(taskTags(ledger, t)[0]).toBe("landed");
    expect(FORUM_TAGS).not.toContain("done");
    expect(FORUM_TAGS.length).toBeLessThan(20);
  });
});
