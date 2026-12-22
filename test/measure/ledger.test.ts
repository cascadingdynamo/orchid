import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/actor.js";
import { DISCORD_OWNER_LABEL } from "../../src/authority/applied.js";
import { measureLedger } from "../../src/measure/ledger.js";
import { tempDir, testLedger } from "../helpers.js";

function clockFrom(start: string) {
  let t = Date.parse(start);
  return { now: () => new Date(t), advance: (ms: number) => (t += ms) };
}

describe("measureLedger", () => {
  it("counts owner interventions, regressions, reviews, resets and limit waits", () => {
    const dir = tempDir();
    const file = path.join(dir, ".orchid", "orchid.db");
    const clock = clockFrom("2026-12-02T09:00:00.000Z");
    const ledger = testLedger(file, { now: clock.now });

    // Owner: two answers (one took the recommendation), an action, a forced gate, a pause and resume.
    const q1 = ledger.askQuestion({ text: "Which name?", options: ["alpha", "beta"], recommend: "alpha", why: "shorter" });
    const q2 = ledger.askQuestion({ text: "Ship it?", recommend: "approve", why: "tests pass" });
    ledger.askQuestion({ text: "Left open?", recommend: "approve", why: "x" });
    ledger.answerQuestion(q1.id, "alpha", OWNER);
    ledger.answerQuestion(q2.id, "Rejected", OWNER);
    ledger.logEvent("authority.owner_applied", { what: `question:${q1.id}` }, "supervisor");
    ledger.logEvent("authority.owner_applied", { what: "setting:streams.cap" }, "supervisor");
    ledger.logEvent("owner.action", { question: 9, argv: ["release"], code: 0 }, "owner");
    ledger.logEvent("gate.forced", { gate: "pr_links" }, "owner");
    ledger.logEvent("orchid.paused", {}, "supervisor");
    ledger.logEvent("orchid.resumed", {}, "supervisor");

    // Regressions.
    ledger.logEvent("task.regressed", { task: "T1" });
    ledger.logEvent("task.reopened_by_revert", { task: "T2" });
    ledger.logEvent("stream.revert_opened", { stream: "s1" });
    ledger.logEvent("bug.reopened", { bug: "B1" });

    // Reviews: one with findings, one clean that flagged things anyway, one clean.
    ledger.logEvent("stream.blind_finding", { stream: "s1", task: "REV-s1-1", title: "SECRET-FINDING" });
    ledger.logEvent("stream.reviewed", { stream: "s1", blind: true, verdict: "issues", findings: ["REV-s1-1"], flagged: [], flagged_approved: false });
    ledger.logEvent("stream.reviewed", { stream: "s2", blind: true, verdict: "clean", findings: [], flagged: ["SECRET-NOTE"], flagged_approved: true });
    ledger.logEvent("stream.reviewed", { stream: "s3", blind: true, verdict: "clean", findings: [], flagged: [], flagged_approved: false });
    ledger.logEvent("task.verified", { task: "T1", ok: true, unchecked: [] });
    ledger.logEvent("task.verified", { task: "T2", ok: false, unchecked: ["SECRET-LINE"] });

    // Sessions: one cleared (a reset), one compacted, one crashed; an agent with its own session.
    ledger.startSession("orch-s1", "startup");
    ledger.recordCompaction("orch-s1", 150000);
    ledger.endSession("orch-s1", "clear", 160000);
    ledger.startSession("orch-s2", "clear");
    ledger.endSession("orch-s2", "crash", 90_000);
    const worker = ledger.registerAgent({ role: "worker" });
    ledger.updateAgent(worker.id, { session_id: "w-1" });

    // A usage-limit wait of 90 minutes, then one that never ended.
    ledger.logEvent("usage.limited", { window: "5h" }, "supervisor");
    clock.advance(90 * 60_000);
    ledger.logEvent("usage.resumed", { why: "reset" }, "supervisor");
    clock.advance(10 * 60_000);
    ledger.logEvent("usage.limited", { window: "5h" }, "supervisor");
    const before = readFileSync(file);

    const m = measureLedger(file);
    expect(m.interventions).toBe(7);
    expect(m.interventionKinds).toEqual({ "question.answered": 2, "owner.action": 1, "gate.forced": 1, "orchid.paused": 1, "orchid.resumed": 1, "authority.owner_applied": 1 });
    expect(m.decisions).toEqual({ kinds: { "question.answered": 2, "owner.action": 1, "gate.forced": 1, "orchid.paused": 1, "orchid.resumed": 1, setting: 1 }, answersChanged: 0 });
    expect(m.questionsAnswered).toBe(2);
    expect(m.recommendationTaken).toBe(1);
    expect(m.regressions).toBe(4);
    expect(m.blindReviews).toBe(3);
    expect(m.blindFindings).toBe(1);
    expect(m.flaggedApproved).toBe(1);
    expect(m.verifications).toEqual({ ok: 1, gaps: 1 });
    expect(m.resets).toBe(1);
    expect(m.crashes).toBe(1);
    expect(m.endings).toEqual({ workersFailed: 0, planned: 0, unknown: 0 });
    expect(m.compactions).toBe(1);
    expect(m.limitWaits).toBe(2);
    expect(m.limitWaitMs).toBe(90 * 60_000);
    expect(m.sessionIds).toEqual(["orch-s1", "orch-s2", "w-1"]);
    expect(JSON.stringify(m)).not.toMatch(/SECRET|alpha|Rejected/);
    // Read from a copy: the run's own file is never opened, so it is not changed.
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it("adds the owner-load line: questions per kind, refused repeats, inbox clicks, reminders, posts, pushes, ask-to-answer time, tasks held (#285 F7)", () => {
    const file = path.join(tempDir(), ".orchid", "orchid.db");
    const clock = clockFrom("2026-12-02T09:00:00.000Z");
    const ledger = testLedger(file, { now: clock.now });
    ledger.addTask({ id: "T1", title: "Parse", status: "blocked" });
    const heal = ledger.askQuestion({ text: "T1 failed 3 times. What next?", agent_id: "heal:T1", options: ["Re-plan the task", "Drop it"], recommend: "Re-plan the task", why: "x" });
    const ship = ledger.askQuestion({ text: "Ship it?", subject: "ship", recommend: "approve", why: "x" });
    ledger.askQuestion({ text: "Which day?", kind: "poll", options: ["Mon", "Fri"], recommend: "Fri", why: "x" });
    clock.advance(4 * 60_000);
    ledger.answerQuestion(heal.id, "Re-plan the task", OWNER);
    clock.advance(6 * 60_000);
    ledger.answerQuestion(ship.id, "Approved", OWNER);
    expect(() => ledger.askQuestion({ text: "Ship it?", subject: "ship", recommend: "approve", why: "x" })).toThrow(/already settled/);
    ledger.logEvent("question.reminded", { id: 3, minutes: 30 }, "supervisor");
    ledger.logEvent("task.promoted", { task: "T2", via: "discord" }, DISCORD_OWNER_LABEL);
    ledger.logEvent("task.dropped", { task: "T3", via: "discord" }, DISCORD_OWNER_LABEL);
    ledger.logEvent("task.promoted", { task: "T4", via: "github label" }, "github");
    for (let i = 0; i < 3; i++) ledger.logEvent("discord.posted", { via: "send" }, "discord");
    ledger.logEvent("push.sent", {}, "discord");

    const m = measureLedger(file);
    expect(m.ownerLoad).toEqual({
      questionsByKind: { choose: 1, confirm: 1, poll: 1 },
      refusedRepeats: 1,
      inboxClicks: 2,
      reminders: 1,
      posts: 3,
      pushes: 1,
      medianAnswerMinutes: 7,
      tasksHeld: 1,
    });
    // An inbox click is the owner acting, like an answer.
    expect(m.interventionKinds).toMatchObject({ "task.promoted": 1, "task.dropped": 1 });
  });

  it("reads a ledger that has no events", () => {
    const file = path.join(tempDir(), "orchid.db");
    testLedger(file);
    const m = measureLedger(file);
    expect(m).toMatchObject({ interventions: 0, regressions: 0, limitWaits: 0, limitWaitMs: 0, sessionIds: [] });
  });

  it("says plainly when the ledger is not there", () => {
    const file = path.join(tempDir(), "none", "orchid.db");
    expect(() => measureLedger(file)).toThrow(/No ledger at/);
    expect(existsSync(file)).toBe(false);
  });
});
