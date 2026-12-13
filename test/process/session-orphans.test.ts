import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { recordSession } from "../../src/authority/index.js";
import { DAEMON_CLAIM } from "../../src/authority/daemon-claim.js";
import { startDaemon } from "../../src/daemon.js";
import { processStart } from "../../src/fs/process-holder.js";
import { orphanTargets, stopSessionOrphans, type ProcRow } from "../../src/process/session-orphans.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import type { StartOptions } from "../../src/supervisor/session.js";
import { WORKER_STARTING } from "../../src/supervisor/workers.js";
import { NO_SUCH_PID, tempRepo, testLedger } from "../helpers.js";
import { budget } from "../time-budget.js";

/** A stand-in for a session process: started as the Agent SDK starts Claude Code (`--session-id=<id>`), with the session's environment. */
function standIn(args: string[], env: Record<string, string>, code = "setInterval(() => {}, 1000)"): { child: ChildProcess; exited: Promise<NodeJS.Signals | null> } {
  const child = spawn(process.execPath, ["-e", code, "--", ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "ignore"] });
  return { child, exited: new Promise((r) => child.once("exit", (_c, sig) => r(sig))) };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

async function until(check: () => boolean, ms = 5000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (check()) return true;
  return check();
}

const firstLine = (child: ChildProcess) => new Promise<string>((r) => child.stdout!.once("data", (d: Buffer) => r(d.toString().trim())));

describe("a dead daemon's session processes (#661)", () => {
  it("picks the recorded sessions' processes and their descendants, never this process's own line", () => {
    const row = (pid: number, ppid: number, args: string[] = [], env?: string[]): ProcRow => ({ pid, ppid, start: `s${pid}`, args, env });
    const table = [
      row(1, 0),
      row(10, 1, ["claude", "--session-id=w1"]),
      row(11, 10, ["bash", "-c", "npm test"]),
      row(12, 11, ["node", "vitest"]),
      row(20, 1, ["claude", "--session-id", "o1"]),
      row(30, 1, ["claude", "--session-id=someone-else"]),
      row(31, 1, ["sh"], ["ORCHID_SESSION_KEY=k1"]),
      row(32, 1, ["sh"], ["ORCHID_SESSION_KEY=k2"]),
      row(40, 1, ["claude", "--resume", "w1"]),
      // This daemon, started from inside an old session's shell: it and its ancestors are never picked.
      row(60, 1, ["zsh", "--session-id=w1"]),
      row(50, 60, ["orchid", "supervise", "--session-id=w1"]),
      row(51, 50, ["claude", "--session-id=w1"]),
    ];
    const hash = (k: string) => createHash("sha256").update(k).digest("hex");
    const picked = orphanTargets(table, [{ session: "w1", keyHash: "x" }, { session: "o1", keyHash: hash("k1") }], 50).map((r) => r.pid).sort((a, b) => a - b);
    expect(picked).toEqual([10, 11, 12, 20, 31, 51]);
  });

  it("guard: never signals a pid that now names another process (a reused pid)", async () => {
    const { child, exited } = standIn(["--session-id=s-reused"], {});
    try {
      // The table read the session's process; by the signal its pid names a process with another start.
      const rows = [{ pid: child.pid!, ppid: process.pid, start: "darwin:Thu Jan  1 00:00:00 1970", args: ["--session-id=s-reused"] }];
      const swept = await stopSessionOrphans([{ session: "s-reused", keyHash: "x" }], 200, () => rows);
      expect(swept).toEqual({ stopped: [child.pid], left: [] });
      expect(alive(child.pid!)).toBe(true);
    } finally {
      child.kill();
      await exited;
    }
  });

  it.skipIf(process.platform === "win32")(
    "guard: a start after the daemon was killed hard stops its worker's and orchestrator's processes before any task is given back or a session starts; another project's, the owner's own and unrelated processes run on",
    async () => {
      const a = tempRepo();
      const other = tempRepo();
      await (await startDaemon({ projects: [{ name: "app", root: a }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: () => {} })).stop();
      const db = path.join(a, ".orchid", "orchid.db");
      // What a daemon killed with kill -9 leaves: its claim, its sessions' records, a worker row it marked running.
      const worker = randomUUID();
      const orchestrator = randomUUID();
      const seed = testLedger(db);
      seed.setSetting(DAEMON_CLAIM, JSON.stringify({ pid: NO_SUCH_PID, host: os.hostname(), start: "", token: "ab12" }));
      seed.registerAgent({ id: "old", role: "worker", session_id: worker, status: "running" });
      seed.logEvent(WORKER_STARTING, { agent: "old", session: worker }, "supervisor");
      const workerKey = recordSession(seed, { session: worker, role: "worker", agent: "old" });
      const orchestratorKey = recordSession(seed, { session: orchestrator, role: "orchestrator" });
      seed.close();
      const otherSeed = testLedger(path.join(other, ".orchid", "orchid.db"));
      const otherSession = randomUUID();
      const otherKey = recordSession(otherSeed, { session: otherSession, role: "worker" });
      otherSeed.close();

      // The worker's Claude Code, with a command it ran (a child that dropped the session's variables).
      const grandchildCode = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: {}, stdio: "ignore" }); console.log(c.pid); setInterval(() => {}, 1000)`;
      const oldWorker = standIn([`--session-id=${worker}`], { ORCHID_ROOT: a, ORCHID_SESSION_ID: worker, ORCHID_SESSION_KEY: workerKey }, grandchildCode);
      const oldOrchestrator = standIn(["--session-id", orchestrator], { ORCHID_ROOT: a, ORCHID_SESSION_ID: orchestrator, ORCHID_SESSION_KEY: orchestratorKey });
      const command = Number(await firstLine(oldWorker.child));
      // Counterparts: another project's session, the owner's own claude session in this project, a process that is no session.
      const otherProject = standIn([`--session-id=${otherSession}`], { ORCHID_ROOT: other, ORCHID_SESSION_ID: otherSession, ORCHID_SESSION_KEY: otherKey });
      const owners = standIn([`--session-id=${randomUUID()}`], { ORCHID_ROOT: a });
      const unrelated = standIn([], {});
      const survivors = [otherProject, owners, unrelated];
      try {
        await until(() => [oldWorker, oldOrchestrator, ...survivors].every((s) => processStart(s.child.pid!) !== undefined));
        const olds = [oldWorker.child.pid!, oldOrchestrator.child.pid!, command];
        const atSessionStart: boolean[] = [];
        const runner = new (class extends FakeSessionRunner {
          override start(options: StartOptions) {
            atSessionStart.push(olds.some(alive));
            return super.start(options);
          }
        })();
        const lines: string[] = [];
        const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: (l) => lines.push(l) });
        try {
          expect(await Promise.race([oldWorker.exited, new Promise((r) => setTimeout(() => r("still running"), 5000))])).toBe("SIGTERM");
          expect(await Promise.race([oldOrchestrator.exited, new Promise((r) => setTimeout(() => r("still running"), 5000))])).toBe("SIGTERM");
          expect(await until(() => !alive(command))).toBe(true);
          expect(atSessionStart).toEqual([false]);
          const stopped = lines.findIndex((l) => /^\[app\] Stopped 3 process\(es\) the earlier daemon's sessions left running \(pid [\d, ]+\)\.$/.test(l));
          const gave = lines.indexOf("[app] Gave back 1 task whose worker the earlier daemon left running.");
          expect(stopped).toBeGreaterThanOrEqual(0);
          expect(gave).toBeGreaterThan(stopped);
          expect(daemon.projects[0]!.project.ledger.getAgent("old")).toMatchObject({ status: "abandoned" });
          for (const s of survivors) expect(alive(s.child.pid!)).toBe(true);
        } finally {
          await daemon.stop();
        }
      } finally {
        for (const s of [oldWorker, oldOrchestrator, ...survivors]) s.child.kill();
        await Promise.all([oldWorker, oldOrchestrator, ...survivors].map((s) => s.exited));
        if (alive(command)) process.kill(command);
      }
    },
    budget(15_000, "a real daemon start with six live stand-in processes and a SIGTERM wait"),
  );
});
