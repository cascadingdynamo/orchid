import { heldWorkerPlace, holdWorkers, macOrphans } from "../../src/process/mac-worker-orphans.js";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { recordSession, worktreesRoot } from "../../src/authority/index.js";
import { DAEMON_CLAIM } from "../../src/authority/daemon-claim.js";
import { startDaemon } from "../../src/daemon.js";
import { processStart } from "../../src/fs/process-holder.js";
import { orphanTargets, processTable, stopSessionOrphans, sweepLines, type ProcRow } from "../../src/process/session-orphans.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import type { StartOptions } from "../../src/supervisor/session.js";
import { WORKER_STARTING } from "../../src/supervisor/workers.js";
import { NO_SUCH_PID, tempDir, tempRepo, testLedger } from "../helpers.js";
import { budget } from "../time-budget.js";

/** The arguments the Agent SDK starts Claude Code with, beside `--session-id` (SDK 0.3.336). */
const SDK_ARGS = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];

/** A stand-in for a session process: started as the Agent SDK starts Claude Code (`--session-id=<id>`), with the session's environment. */
function standIn(args: string[], env: Record<string, string>, code = "setInterval(() => {}, 1000)"): { child: ChildProcess; exited: Promise<NodeJS.Signals | null> } {
  const child = spawn(process.execPath, ["-e", code, "--", ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "ignore"] });
  return { child, exited: new Promise((r) => child.once("exit", (_c, sig) => r(sig))) };
}

/** A process left to init, as a daemon killed hard (or a closed shell) leaves it: started through a parent that exits at once. Its pid. */
async function orphanOf(file: string, args: string[], env: Record<string, string>): Promise<number> {
  const launch = `const c = require("node:child_process").spawn(process.argv[1], JSON.parse(process.argv[2]), { detached: true, stdio: "ignore" }); console.log(c.pid); c.unref();`;
  const launcher = spawn(process.execPath, ["-e", launch, file, JSON.stringify(args)], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "ignore"] });
  const exited = new Promise((r) => launcher.once("exit", r));
  const pid = Number(await firstLine(launcher));
  await exited;
  return pid;
}

/** A session stand-in left to init. */
const orphan = (args: string[], env: Record<string, string>, code = "setInterval(() => {}, 1000)") => orphanOf(process.execPath, ["-e", code, "--", ...args], env);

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
  it("picks the recorded sessions' orphaned processes and their descendants; never a live process with the text in its arguments, an owner's job left to init, nor this process's own tree", () => {
    const row = (pid: number, ppid: number, args: string[] = [], env?: string[], start = `s${pid}`): ProcRow => ({ pid, ppid, start, args, env });
    const hash = (k: string) => createHash("sha256").update(k).digest("hex");
    const table = [
      row(1, 0),
      row(10, 1, ["claude", ...SDK_ARGS, "--session-id=w1"]),
      row(11, 10, ["bash", "-c", "npm test"]),
      row(12, 11, ["node", "vitest"]),
      row(20, 1, ["claude", "--output-format=stream-json", "--input-format=stream-json", "--session-id", "o1"]),
      row(30, 1, ["claude", ...SDK_ARGS, "--session-id=someone-else"]),
      row(31, 1, ["sh"], ["ORCHID_SESSION_KEY=k1"]),
      row(32, 1, ["sh"], ["ORCHID_SESSION_KEY=k2"]),
      row(40, 1, ["claude", "--resume", "w1"]),
      // Under the owner's live shell (70): resuming by hand, a grep, and on macOS a quoted command line split into words.
      row(70, 1, ["zsh"]),
      row(71, 70, ["claude", ...SDK_ARGS, "--session-id=o1"]),
      row(72, 70, ["grep", "-e", "--session-id=w1"]),
      row(73, 70, ["sh", "-c", "echo", "--session-id=w1;", "sleep", "900"]),
      row(74, 73, ["sleep", "900"]),
      // The owner's jobs left to init (their shell gone): `nohup claude --session-id=<id>`, `nohup sh -c '… --session-id=<id> …'`.
      row(80, 1, ["claude", "--session-id=w1"]),
      row(81, 1, ["sh", "-c", "echo", "--session-id=w1", ">/dev/null;", "sleep", "900;", "true"]),
      row(82, 81, ["sleep", "900"]),
      // This daemon, started from inside an old session's shell: it, its ancestors and its own children are never picked.
      row(60, 1, ["zsh", ...SDK_ARGS, "--session-id=w1"]),
      row(50, 60, ["orchid", "supervise", ...SDK_ARGS, "--session-id=w1"]),
      row(51, 50, ["claude", ...SDK_ARGS, "--session-id=w1"]),
      row(52, 50, ["git", "status"], ["ORCHID_SESSION_KEY=k1"]),
      row(53, 52, ["git", "gc"], ["ORCHID_SESSION_KEY=k1"]),
    ];
    const picked = orphanTargets(table, [{ session: "w1", keyHash: "x" }, { session: "o1", keyHash: hash("k1") }], 50).map((r) => r.pid).sort((a, b) => a - b);
    expect(picked).toEqual([10, 11, 12, 20, 31]);
  });

  it("guard: on Linux, a 'child' that started before the session process it names as parent is a later process on a reused pid, and is left alone", () => {
    const row = (pid: number, ppid: number, ticks: number, env?: string[]): ProcRow => ({ pid, ppid, start: `linux:boot:${ticks}`, args: [], env });
    const hash = createHash("sha256").update("k1").digest("hex");
    const table = [row(10, 1, 500, ["ORCHID_SESSION_KEY=k1"]), row(11, 10, 600), row(12, 10, 400)];
    expect(orphanTargets(table, [{ session: "w1", keyHash: hash }]).map((r) => r.pid)).toEqual([10, 11]);
  });

  it.skipIf(process.platform === "win32")("guard: a child a session process started after the first read is stopped too (the table is read again)", async () => {
    const root = standIn(["--session-id=s-late"], {});
    const late = standIn([], {});
    try {
      await until(() => processStart(root.child.pid!) !== undefined && processStart(late.child.pid!) !== undefined);
      const rootRow: ProcRow = { pid: root.child.pid!, ppid: 1, start: processStart(root.child.pid!)!, args: [...SDK_ARGS, "--session-id=s-late"] };
      const lateRow: ProcRow = { pid: late.child.pid!, ppid: root.child.pid!, start: processStart(late.child.pid!)!, args: [] };
      let reads = 0;
      const swept = await stopSessionOrphans([{ session: "s-late", keyHash: "x" }], { graceMs: 2000, table: () => (reads++ ? [rootRow, lateRow] : [rootRow]) });
      expect(swept).toEqual({ stopped: [root.child.pid, late.child.pid], left: [], refused: [] });
      expect(await root.exited).toBe("SIGTERM");
      expect(await late.exited).toBe("SIGTERM");
    } finally {
      root.child.kill();
      late.child.kill();
    }
  });

  it.skipIf(process.platform === "win32")("guard: a sweep whose later read of the process table fails leaves no process stopped or running, and says the look was incomplete", async () => {
    const root = standIn(["--session-id=s-fail"], {});
    try {
      await until(() => processStart(root.child.pid!) !== undefined);
      const rootRow: ProcRow = { pid: root.child.pid!, ppid: 1, start: processStart(root.child.pid!)!, args: [...SDK_ARGS, "--session-id=s-fail"] };
      let reads = 0;
      const table = () => {
        if (reads++) throw new Error("ps timed out");
        return [rootRow];
      };
      const swept = await stopSessionOrphans([{ session: "s-fail", keyHash: "x" }], { graceMs: 2000, table });
      expect(swept).toEqual({ stopped: [root.child.pid], left: [], refused: [], incomplete: "ps timed out" });
      expect(await root.exited).toBe("SIGTERM");
      expect(sweepLines("app", swept!).at(-1)).toBe(
        "[app] The look for processes the earlier daemon's sessions left running was incomplete (ps timed out): processes they started may still run. The next start looks again; end any leftover claude process of this project yourself.",
      );
    } finally {
      root.child.kill();
    }
  });

  it.skipIf(process.platform === "win32")("another user's processes are reported as refused, in the plural for several, and not counted as stopped", async () => {
    const a = standIn(["--session-id=s-other-user"], {});
    const b = standIn([], {});
    try {
      await until(() => processStart(a.child.pid!) !== undefined && processStart(b.child.pid!) !== undefined);
      const rows: ProcRow[] = [
        { pid: a.child.pid!, ppid: 1, start: processStart(a.child.pid!)!, args: [...SDK_ARGS, "--session-id=s-other-user"] },
        { pid: b.child.pid!, ppid: a.child.pid!, start: processStart(b.child.pid!)!, args: [] },
      ];
      const kill = () => {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      };
      const swept = await stopSessionOrphans([{ session: "s-other-user", keyHash: "x" }], { graceMs: 100, table: () => rows, kill });
      expect(swept).toEqual({ stopped: [], left: [], refused: [a.child.pid, b.child.pid] });
      expect(sweepLines("app", swept!)).toEqual([`[app] Could not stop pid ${a.child.pid}, ${b.child.pid}, left running by the earlier daemon's sessions: they belong to another user.`]);
      expect(sweepLines("app", { stopped: [], left: [], refused: [7] })).toEqual(["[app] Could not stop pid 7, left running by the earlier daemon's sessions: it belongs to another user."]);
    } finally {
      a.child.kill();
      b.child.kill();
    }
  });

  it.skipIf(process.platform === "win32")("guard: a session process that ignores SIGTERM is ended by SIGKILL after the grace", async () => {
    const stubborn = standIn(["--session-id=s-stubborn"], {}, `process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)`);
    try {
      await firstLine(stubborn.child);
      const row: ProcRow = { pid: stubborn.child.pid!, ppid: 1, start: processStart(stubborn.child.pid!)!, args: [...SDK_ARGS, "--session-id=s-stubborn"] };
      const swept = await stopSessionOrphans([{ session: "s-stubborn", keyHash: "x" }], { graceMs: 300, table: () => [row] });
      expect(swept).toEqual({ stopped: [stubborn.child.pid], left: [], refused: [] });
      expect(await stubborn.exited).toBe("SIGKILL");
    } finally {
      stubborn.child.kill("SIGKILL");
    }
  });

  it("guard: never signals a pid that now names another process (a reused pid), nor counts it as stopped", async () => {
    const { child, exited } = standIn(["--session-id=s-reused"], {});
    try {
      // The table read the session's process; by the signal its pid names a process with another start.
      const rows = [{ pid: child.pid!, ppid: 1, start: "darwin:Thu Jan  1 00:00:00 1970", args: [...SDK_ARGS, "--session-id=s-reused"] }];
      const swept = await stopSessionOrphans([{ session: "s-reused", keyHash: "x" }], { graceMs: 200, table: () => rows });
      expect(swept).toEqual({ stopped: [], left: [], refused: [] });
      expect(alive(child.pid!)).toBe(true);
    } finally {
      child.kill();
      await exited;
    }
  });

  it("guard: jobs outside every worker window cannot spoil the macOS folder lookup (#685)", () => {
    const from = Date.UTC(2026, 11, 16);
    const place = path.resolve("work", "project");
    const windows = [{ place, from, until: from + 3000 }, { place: place + "-other", from: from + 6000, until: from + 9000 }];
    const rows: ProcRow[] = [-1, 1, 3, 4, 7, 10, NaN].map((seconds, i) => ({
      pid: 10 + i, ppid: 1, uid: process.getuid?.(), tty: "??", args: [],
      start: "darwin:" + new Date(from + seconds * 1000).toUTCString(),
    }));
    const result = macOrphans(rows, windows, (pids) => {
      // lsof can fail the whole batch if even one unrelated job has exited since ps.
      expect(pids).toEqual([11, 12, 14, 16]);
      return new Map(pids.map((pid) => [pid, { cwd: place, command: "sh" }]));
    });
    // 14 only overlaps the other place. The boundary and unknown start hold without signalling.
    expect(result.roots.map((r) => r.pid)).toEqual([11]);
    expect(result.matches.map((h) => h.process!.pid)).toEqual([11, 12, 16]);
    expect(() => macOrphans(rows, windows, () => { throw new Error("lookup failed"); })).toThrow("lookup failed");
  });

  it("limits the macOS folder match to launchd jobs in the worker window, excluding terminals and multiplexers", () => {
    const from = Date.UTC(2026, 11, 16);
    const place = path.resolve("work", "project");
    const rows: ProcRow[] = Array.from({ length: 11 }, (_, i) => ({
      pid: 10 + i, ppid: i === 1 ? 99 : 1, uid: process.getuid?.(), tty: i === 2 ? "ttys001" : "??", args: [],
      start: "darwin:" + new Date(from + (i === 3 ? -1000 : i === 4 ? 6000 : i === 9 ? 0 : i === 10 ? 5000 : 1000)).toUTCString(),
    }));
    const result = macOrphans(rows, [{ place, from: from + 250, until: from + 5250 }], (pids) =>
      new Map(pids.map((pid) => [pid, { cwd: pid === 15 ? place + "-other" : path.join(place, "sub"), command: pid === 16 ? "tmux: server" : pid === 17 ? "SCREEN" : "sh" }])),
    );
    expect(result.roots.map((r) => r.pid)).toEqual([10, 18]);
    expect(result.matches.map((h) => h.process!.pid)).toEqual([10, 12, 16, 17, 18, 19, 20]);
  });

  it.skipIf(process.platform !== "darwin")("a job in the worker start second survives, holds the folder across restarts and releases it by leaving", async () => {
    const place = realpathSync(tempDir());
    const db = path.join(tempDir(), "orchid.db");
    const pid = await orphan([], {}, `
      process.chdir(${JSON.stringify(place)});
      const fs = require("node:fs");
      fs.writeFileSync("ready", "");
      const timer = setInterval(() => {
        if (fs.existsSync("leave")) {
          process.chdir("/");
          clearInterval(timer);
        }
      }, 50);
      setTimeout(() => {}, 60000);
    `);
    try {
      expect(await until(() => existsSync(path.join(place, "ready")))).toBe(true);
      const row = processTable()!.find((r) => r.pid === pid)!;
      const at = Date.parse(row.start.slice("darwin:".length) + " UTC");
      const windows = [{ place, from: at + 500, until: at + 5000 }];
      const sweep = await stopSessionOrphans([{ session: "old", keyHash: "none" }], { windows, table: () => [row] });
      const ledger = testLedger(db);
      expect(holdWorkers(ledger, windows, sweep?.matches).join(" ")).toContain(`pid ${pid}`);
      ledger.close();
      const reopened = testLedger(db);
      expect(heldWorkerPlace(reopened, place)).toContain(`pid ${pid}`);
      writeFileSync(path.join(place, "leave"), "");
      expect(await until(() => !heldWorkerPlace(reopened, place))).toBe(true);
      expect(alive(pid)).toBe(true);
      reopened.close();
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it.skipIf(process.platform !== "darwin")(
    "guard: a restart stops a reparented writer in the crashed worker's folder but leaves outside and older jobs alone (#685)",
    async () => {
      const root = tempRepo();
      const project = { name: "app", root };
      await (await startDaemon({ projects: [project], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: () => {} })).stop();
      const place = path.join(worktreesRoot(root), "worker");
      const dir = path.join(place, "sub folder");
      mkdirSync(dir, { recursive: true });
      const pids: number[] = [];
      const start = async (cwd: string, body: string) => {
        const pid = await orphan([], {}, `process.chdir(${JSON.stringify(cwd)}); ${body}`);
        pids.push(pid);
        return pid;
      };
      try {
        const older = await start(place, "setTimeout(() => {}, 60000)");
        await new Promise((r) => setTimeout(r, 1100));
        const session = randomUUID();
        const seed = testLedger(path.join(root, ".orchid", "orchid.db"));
        seed.setSetting(DAEMON_CLAIM, JSON.stringify({ pid: NO_SUCH_PID, host: os.hostname(), start: "", token: "ab12" }));
        seed.registerAgent({ id: "old", role: "worker", session_id: session, worktree_path: place, status: "running" });
        seed.logEvent(WORKER_STARTING, { agent: "old", session, place }, "supervisor");
        recordSession(seed, { session, role: "worker", agent: "old" });
        seed.close();
        await new Promise((r) => setTimeout(r, 1100));
        const loop = 'setInterval(() => require("node:fs").appendFileSync("out.txt", "x"), 50)';
        const writer = await start(dir, loop);
        const outside = await start(tempDir(), loop);
        const out = path.join(dir, "out.txt");
        expect(await until(() => existsSync(out))).toBe(true);
        await new Promise((r) => setTimeout(r, 1100));
        const lines: string[] = [];
        const daemon = await startDaemon({ projects: [project], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: (l) => lines.push(l) });
        try {
          expect(lines.join("\n")).toContain(`Stopped 1 process(es) the earlier daemon's sessions left running (pid ${writer})`);
          expect(alive(writer)).toBe(false);
          expect(alive(outside)).toBe(true);
          expect(alive(older)).toBe(true);
          const ledger = daemon.projects[0]!.project.ledger;
          expect(heldWorkerPlace(ledger, place)).toBeUndefined();
        } finally {
          await daemon.stop();
        }
      } finally {
        for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
      }
    },
    budget(15_000, "two daemon starts and three reparented jobs separated by macOS start-time ticks"),
  );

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

      // The worker's Claude Code, with a command it ran (a child that dropped the session's variables), and the orchestrator's: left to init.
      const commandFile = path.join(tempDir(), "command.pid");
      const grandchildCode = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: {}, stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(commandFile)}, String(c.pid)); setInterval(() => {}, 1000)`;
      const oldWorker = await orphan([...SDK_ARGS, `--session-id=${worker}`], { ORCHID_ROOT: a, ORCHID_SESSION_ID: worker, ORCHID_SESSION_KEY: workerKey }, grandchildCode);
      const oldOrchestrator = await orphan([...SDK_ARGS, "--session-id", orchestrator], { ORCHID_ROOT: a, ORCHID_SESSION_ID: orchestrator, ORCHID_SESSION_KEY: orchestratorKey });
      let command = 0;
      expect(await until(() => existsSync(commandFile) && (command = Number(readFileSync(commandFile, "utf8"))) > 0)).toBe(true);
      const olds = [oldWorker, oldOrchestrator, command];
      // Counterparts under a live parent (this test): another project's session; the owner resuming the recorded orchestrator
      // session by hand; a grep for the worker's flag; a shell whose quoted command line holds the flag, with its child; a process that is no session.
      const otherProject = standIn([`--session-id=${otherSession}`], { ORCHID_ROOT: other, ORCHID_SESSION_ID: otherSession, ORCHID_SESSION_KEY: otherKey });
      const owners = standIn([`--session-id=${orchestrator}`], { ORCHID_ROOT: a });
      const grep = spawn("grep", ["-e", `--session-id=${worker}`], { stdio: ["pipe", "ignore", "ignore"] });
      const shell = spawn("/bin/sh", ["-c", `echo --session-id=${worker} >/dev/null; sleep 60; true`], { stdio: "ignore" });
      const unrelated = standIn([], {});
      const live = [otherProject.child, owners.child, grep, shell, unrelated.child];
      // The owner's jobs left to init: `nohup claude --session-id=<recorded worker id>` and `nohup sh -c '… --session-id=<id> …'` with its child.
      const nohupClaude = await orphan([`--session-id=${worker}`], { ORCHID_ROOT: a });
      const nohupShell = await orphanOf("/bin/sh", ["-c", `echo --session-id=${worker} >/dev/null; sleep 60; true`], {});
      const owned = [nohupClaude, nohupShell];
      const exits = live.map((c) => new Promise((r) => c.once("exit", r)));
      try {
        let shellChild: number | undefined;
        let nohupChild: number | undefined;
        expect(
          await until(() => {
            const t = processTable() ?? [];
            shellChild = t.find((r) => r.ppid === shell.pid)?.pid;
            nohupChild = t.find((r) => r.ppid === nohupShell)?.pid;
            return shellChild !== undefined && nohupChild !== undefined && [...olds, ...owned, ...live.map((c) => c.pid!)].every((p) => processStart(p) !== undefined);
          }),
        ).toBe(true);
        owned.push(nohupChild!);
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
          expect(olds.filter(alive)).toEqual([]);
          expect(atSessionStart).toEqual([false]);
          const stopped = lines.findIndex((l) => /^\[app\] Stopped 3 process\(es\) the earlier daemon's sessions left running \(pid [\d, ]+\)\.$/.test(l));
          const gave = lines.indexOf("[app] Gave back 1 task whose worker the earlier daemon left running.");
          expect(stopped).toBeGreaterThanOrEqual(0);
          expect(gave).toBeGreaterThan(stopped);
          expect(daemon.projects[0]!.project.ledger.getAgent("old")).toMatchObject({ status: "abandoned" });
          expect([...live.map((c) => c.pid!), shellChild!, ...owned].filter((p) => !alive(p))).toEqual([]);
        } finally {
          await daemon.stop();
        }
      } finally {
        for (const c of live) c.kill();
        await Promise.all(exits);
        for (const p of [...olds, ...owned]) if (p && alive(p)) process.kill(p, "SIGKILL");
      }
    },
    budget(15_000, "a real daemon start with six live stand-in processes and a SIGTERM wait"),
  );
});
