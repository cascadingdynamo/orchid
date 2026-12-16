import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { recordSession } from "../../src/authority/index.js";
import { recordedSessions } from "../../src/authority/session-record.js";
import { DAEMON_CLAIM } from "../../src/authority/daemon-claim.js";
import { startDaemon } from "../../src/daemon.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { WORKER_STARTING } from "../../src/supervisor/workers.js";
import { processStart } from "../../src/fs/process-holder.js";
import { NO_SUCH_PID, tempRepo, testLedger } from "../helpers.js";

/** How the process table reads in this file: `ps` timing out, as on a machine under a fork storm. */
const look = vi.hoisted(() => ({ fails: false, laterFails: false, rows: [] as import("../../src/process/session-orphans.js").ProcRow[] }));
vi.mock("../../src/process/session-orphans.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/process/session-orphans.js")>();
  return {
    ...real,
    stopSessionOrphans: (sessions: Parameters<typeof real.stopSessionOrphans>[0]) =>
      real.stopSessionOrphans(sessions, {
        graceMs: 2000,
        table: () => {
          if (look.fails) throw new Error("ps timed out");
          if (look.laterFails) look.fails = true;
          return look.rows;
        },
      }),
  };
});

/** A project whose daemon was killed hard: its claim, a worker row it marked running, that session's record. */
async function crashedProject(): Promise<string> {
  const a = tempRepo();
  await (await startDaemon({ projects: [{ name: "app", root: a }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: () => {} })).stop();
  const db = path.join(a, ".orchid", "orchid.db");
  const seed = testLedger(db);
  seed.setSetting(DAEMON_CLAIM, JSON.stringify({ pid: NO_SUCH_PID, host: os.hostname(), start: "", token: "ab12" }));
  seed.registerAgent({ id: "old", role: "worker", session_id: "s-old", status: "running" });
  seed.logEvent(WORKER_STARTING, { agent: "old", session: "s-old" }, "supervisor");
  recordSession(seed, { session: "s-old", role: "worker", agent: "old" });
  seed.close();
  return a;
}

describe("a start whose look for a dead daemon's session processes fails (#661)", () => {
  it("says so, gives the task back anyway, and keeps the session records so the next start looks again; a look that works forgets them", async () => {
    const a = await crashedProject();
    look.fails = true;
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: (l) => lines.push(l) });
    try {
      expect(lines).toContain(
        "[app] Could not look for processes the earlier daemon's 1 session(s) may have left running (ps timed out); their tasks are given back anyway, and the next start looks again. End any leftover claude process of this project yourself.",
      );
      expect(lines).toContain("[app] Gave back 1 task whose worker the earlier daemon left running.");
      expect(recordedSessions(daemon.projects[0]!.project.ledger).map((r) => r.session)).toContain("s-old");
    } finally {
      await daemon.stop();
    }

    // The counterpart: the next start's look works, finds nothing, and forgets the record.
    look.fails = false;
    const next: string[] = [];
    const again = await startDaemon({ projects: [{ name: "app", root: a }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: (l) => next.push(l) });
    try {
      expect(next.some((l) => l.startsWith("[app] Could not look"))).toBe(false);
      expect(recordedSessions(again.projects[0]!.project.ledger).map((r) => r.session)).not.toContain("s-old");
    } finally {
      await again.stop();
    }
  });

  it.skipIf(process.platform === "win32")("guard: a look left incomplete (a later read of the process table fails) keeps the session records too, and says so", async () => {
    const a = await crashedProject();
    // The session's process, as the first read sees it: left to init, with the SDK's arguments.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const exited = new Promise((r) => child.once("exit", (_c, sig) => r(sig)));
    try {
      for (const end = Date.now() + 5000; processStart(child.pid!) === undefined && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
      look.rows = [{ pid: child.pid!, ppid: 1, start: processStart(child.pid!)!, args: ["--output-format", "stream-json", "--input-format", "stream-json", "--session-id=s-old"] }];
      look.fails = false;
      look.laterFails = true;
      const lines: string[] = [];
      const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: (l) => lines.push(l) });
      try {
        expect(await exited).toBe("SIGTERM");
        expect(lines).toContain(
          "[app] The look for processes the earlier daemon's sessions left running was incomplete (ps timed out): processes they started may still run. The next start looks again; end any leftover claude process of this project yourself.",
        );
        expect(recordedSessions(daemon.projects[0]!.project.ledger).map((r) => r.session)).toContain("s-old");
      } finally {
        await daemon.stop();
      }
    } finally {
      look.rows = [];
      look.fails = false;
      look.laterFails = false;
      child.kill();
    }
  });
});
