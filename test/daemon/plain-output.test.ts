import { describe, expect, it } from "vitest";
import { startDaemon } from "../../src/daemon.js";
import { NEEDS_YOU } from "../../src/ledger/answer-how.js";
import { FileSink, PlainSink } from "../../src/output/sink.js";
import { processSinkNow, report } from "../../src/output/report.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { tempRepo } from "../helpers.js";

/**
 * Plain `orchid supervise --no-discord` (#544 slice 2, design §2.3): the terminal shows owner,
 * lifecycle and alert lines; every step's text, actor traces, timed passes and timer failures go
 * to supervise.log only. The orchestrator's own turns never reach the owner's terminal; a turn the
 * owner started ends with its reply, printed once.
 */

const quiet = { pollMs: 0, watchMs: 0, questionMs: 0 } as const;
const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

function plain() {
  const printed: string[] = [];
  const logged: string[] = [];
  const sink = new PlainSink((l) => printed.push(l), new FileSink("/tmp/fake/supervise.log", (_f, t) => logged.push(t.replace(/^\S+ /, ""))));
  return { printed, logged, sink };
}

describe("plain supervise --no-discord prints only what is for the owner (#544 slice 2)", () => {
  it("keeps the orchestrator's steps in the log, and prints a reply to the owner's message once", async () => {
    const { printed, logged, sink } = plain();
    const runner = new FakeSessionRunner((message, session) => {
      if (message.includes("README")) session.emit({ type: "text", text: "Done: the README has the section." });
      else for (let i = 1; i <= 3; i++) session.emit({ type: "text", text: `step ${i} of 3, reading the plan` });
    });
    const daemon = await startDaemon({ projects: [{ name: "app", root: tempRepo() }], runner, ...quiet, sink });
    try {
      await until(() => logged.some((l) => l.includes("step 3 of 3")));
      expect(printed.some((l) => l.includes("step")), printed.join("\n")).toBe(false);
      expect(printed).toContain(`[app] supervising ${daemon.projects[0]!.project.paths.root}`);
      // The supervisor's state and the session records are the log's, not the owner's.
      expect(printed.filter((l) => /state: running|Forgot/.test(l))).toEqual([]);
      expect(logged.some((l) => l === "[app] state: running")).toBe(true);

      daemon.projects[0]!.supervisor!.sendFromHuman("please add a README section", true);
      await until(() => printed.some((l) => l.includes("Done:")));
      expect(printed.filter((l) => l.includes("Done:"))).toEqual(["[app] orchestrator: Done: the README has the section."]);
      // The log has every event, the printed ones too.
      expect(logged.filter((l) => l.includes("Done:")).length).toBeGreaterThanOrEqual(1);
    } finally {
      await daemon.stop();
    }
  });

  it("keeps a question's block and its NEEDS_YOU marks, printed once", async () => {
    const { printed, sink } = plain();
    const daemon = await startDaemon({ projects: [{ name: "app", root: tempRepo() }], runner: new FakeSessionRunner(), ...quiet, sink });
    try {
      const before = printed.length;
      daemon.projects[0]!.project.ledger.askQuestion({ text: "Ship the site?", recommend: "approve", why: "The checks pass." });
      daemon.tellOwner();
      daemon.tellOwner();
      const blocks = printed.slice(before);
      expect(blocks).toHaveLength(1);
      for (const l of blocks[0]!.split("\n").filter(Boolean)) expect(l.startsWith(`${NEEDS_YOU} `), l).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  it("sends traces and timer failures to the log, and tells the owner once when the same work keeps failing", async () => {
    const { printed, logged, sink } = plain();
    const daemon = await startDaemon({ projects: [{ name: "app", root: tempRepo() }], runner: new FakeSessionRunner(), ...quiet, sink });
    try {
      // Modules without a say of their own report through the daemon's sink while it runs.
      expect(processSinkNow()).toBe(sink);
      report("diagnostic", "daemon claims failed: Error: boom", { severity: "error" });
      expect(logged.at(-1)).toBe("daemon claims failed: Error: boom");
      expect(printed.some((l) => l.includes("boom"))).toBe(false);
      // A pass that throws, four times: each failure is logged; the owner hears once, at the third.
      const ledger = daemon.projects[0]!.project.ledger;
      const real = ledger.getSetting.bind(ledger);
      ledger.getSetting = () => {
        throw new Error("disk I/O error");
      };
      const mark = printed.length;
      try {
        for (let i = 0; i < 4; i++) daemon.approvals();
      } finally {
        ledger.getSetting = real;
      }
      expect(logged.filter((l) => l === "[app] approvals failed: disk I/O error")).toHaveLength(4);
      expect(printed.slice(mark)).toEqual(["[app] approvals has failed 3 times; the last error: disk I/O error. Orchid keeps trying."]);
    } finally {
      await daemon.stop();
    }
    // Stopped: the process's sink is the one before the daemon's.
    expect(processSinkNow()).toBeUndefined();
  });
});
