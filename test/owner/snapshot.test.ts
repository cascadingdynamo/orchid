import { describe, expect, it } from "vitest";
import { startDaemon } from "../../src/daemon.js";
import { ownerSnapshot, ownerStateOf, type StateInput } from "../../src/owner/snapshot.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { tempRepo } from "../helpers.js";

/** The owner's state in one word and one reason (#544 slice 2, design §2.2): the five states and their precedence. */

const base: StateInput = { control: "active", idleReason: null, supervisor: { state: "running" }, turnActive: false, agentsRunning: 0, waiting: [] };
const STATES = ["working", "waiting", "idle", "paused", "blocked"];

describe("ownerStateOf", () => {
  it("gives each of the five states with a one-line reason", () => {
    const cases: [Partial<StateInput>, string, RegExp][] = [
      [{ control: "paused", supervisor: { state: "paused" } }, "paused", /^Paused: nothing new starts until you resume\.$/],
      [{ supervisor: { state: "halted", haltReason: "Claude Code has no sandbox here.\nFix it." } }, "blocked", /^Claude Code has no sandbox here\.$/],
      [{ supervisor: { state: "limited", limit: { resumeAt: "2026-12-10T14:00:00.000Z" } } }, "blocked", /^Usage limit reached: work resumes at 14:00 UTC\.$/],
      [{ supervisor: { state: "limited", limit: { resumeAt: "2026-12-10T14:00:00.000Z", kind: "budget" } } }, "blocked", /API budget/],
      [{ setupProblem: "The `claude` CLI is not on PATH." }, "blocked", /claude/],
      [{ turnActive: true, agentsRunning: 2 }, "working", /^The orchestrator is mid-turn; 2 workers run\.$/],
      [{ agentsRunning: 1 }, "working", /^1 worker runs\.$/],
      [{ waiting: [{ title: "Ship the site?" }, { title: "T5 Lexer" }] }, "waiting", /^2 things need you; first: Ship the site\?$/],
      [{ control: "idle", idleReason: "Idle outside working hours; work starts again Mon 09:00." }, "idle", /working hours/],
      [{}, "idle", /^Nothing is running and nothing needs you\.$/],
      [{ control: null, supervisor: undefined }, "idle", /Watching only/],
    ];
    for (const [input, state, reason] of cases) {
      const got = ownerStateOf({ ...base, ...input });
      expect(got.state, JSON.stringify(input)).toBe(state);
      expect(got.reason).toMatch(reason);
      expect(got.reason).not.toMatch(/\n/);
    }
  });

  it("puts paused before blocked, blocked before working, and working before waiting", () => {
    const waiting = [{ title: "Ship?" }];
    expect(ownerStateOf({ ...base, control: "paused", supervisor: { state: "halted" }, turnActive: true, waiting }).state).toBe("paused");
    expect(ownerStateOf({ ...base, supervisor: { state: "halted" }, turnActive: true, waiting }).state).toBe("blocked");
    expect(ownerStateOf({ ...base, turnActive: true, waiting }).state).toBe("working");
    expect(ownerStateOf({ ...base, control: "idle", waiting }).state).toBe("waiting");
  });
});

describe("ownerSnapshot", () => {
  it("gives a running project one of the five states with a reason, and its waiting entries", async () => {
    const daemon = await startDaemon({ projects: [{ name: "app", root: tempRepo() }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, questionMs: 0, log: () => {} });
    try {
      daemon.projects[0]!.project.ledger.askQuestion({ text: "Ship the site?\nDetails.", recommend: "approve", why: "The checks pass." });
      const snap = ownerSnapshot(daemon.projects, { discord: false });
      expect(snap.projects).toHaveLength(1);
      const p = snap.projects[0]!;
      expect(STATES).toContain(p.state);
      expect(p.reason.length).toBeGreaterThan(0);
      expect(p.waiting.map((w) => w.title)).toEqual(["Ship the site?"]);
      expect(p.orchestrator?.state).toBe(daemon.projects[0]!.supervisor!.state);
      expect(ownerSnapshot(daemon.projects, { discord: false }).seq).toBe(snap.seq + 1);
    } finally {
      await daemon.stop();
    }
  });
});
