import { describe, expect, it } from "vitest";
import { isIdle, isPaused, setPaused } from "../../src/actors/index.js";
import { ownerIdle, ownerResume, type ResumableSupervisor } from "../../src/actors/owner-state.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { FakeSessionProbe, tempRepo } from "../helpers.js";

const ledgerFor = () => new Project(projectPaths(tempRepo(), {}), new FakeSessionProbe()).ledger;

/** A supervisor stand-in: resume() lifts the pause and moves to the state the test names. */
function fakeSup(state: string, after = "running") {
  const calls: string[] = [];
  const sup: ResumableSupervisor & { state: string } = {
    state,
    haltReason: undefined,
    noticeIdle: () => calls.push("noticeIdle"),
    resume: async () => {
      calls.push("resume");
      sup.state = after;
    },
  };
  return { sup, calls };
}

describe("owner Idle and resume, shared by Discord and the dashboard", () => {
  it("turns Idle on once and tells the supervisor", () => {
    const ledger = ledgerFor();
    const { sup, calls } = fakeSup("running");
    expect(ownerIdle(ledger, sup, "owner (dashboard)")).toBe(true);
    expect(isIdle(ledger)).toBe(true);
    expect(ownerIdle(ledger, sup, "owner (dashboard)")).toBe(false);
    expect(calls).toEqual(["noticeIdle", "noticeIdle"]);
  });

  it("leaves Idle without resuming a running supervisor", async () => {
    const ledger = ledgerFor();
    const { sup, calls } = fakeSup("running");
    ownerIdle(ledger, sup, "owner");
    expect(await ownerResume(ledger, sup, "owner")).toBe("left-idle");
    expect(isIdle(ledger)).toBe(false);
    expect(calls).not.toContain("resume");
  });

  it("resumes a paused supervisor and reports what came of it", async () => {
    const ledger = ledgerFor();
    setPaused(ledger, true);
    const { sup } = fakeSup("paused", "running");
    expect(await ownerResume(ledger, sup, "owner")).toBe("resumed");
    expect(await ownerResume(ledger, fakeSup("paused", "limited").sup, "owner")).toBe("pause-lifted");
    expect(await ownerResume(ledger, fakeSup("limited", "limited").sup, "owner")).toBe("trying");
    expect(await ownerResume(ledger, fakeSup("halted", "halted").sup, "owner")).toBe("halted");
    expect(isPaused(ledger)).toBe(true); // the fake does not lift it; the real supervisor does
  });

  it("says when there is no supervisor to resume", async () => {
    expect(await ownerResume(ledgerFor(), undefined, "owner")).toBe("no-supervisor");
  });
});
