import os from "node:os";
import { budget } from "../time-budget.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import Database from "../../src/db/sqlite.js";
import { defaultJobsDbPath, JobQueue, osProcessProbe, parseVmStat, type ProcessProbe } from "../../src/jobs/queue.js";
import { tempDir, testQueue } from "../helpers.js";

class FakeProbe implements ProcessProbe {
  dead = new Set<number>();
  killed: number[] = [];
  free = 8000;
  startToken(pid: number) {
    return `t${pid}`;
  }
  alive(pid: number) {
    return !this.dead.has(pid);
  }
  killGroup(pgid: number) {
    this.killed.push(pgid);
  }
  freeMb() {
    return this.free;
  }
}

function queue(probe = new FakeProbe()) {
  return { q: testQueue(path.join(tempDir(), "jobs.db"), { probe }), probe };
}

const job = (pid: number, extra: Partial<Parameters<JobQueue["enqueue"]>[0]> = {}) => ({
  pool: "test",
  slots: 1,
  kind: "test",
  project: "/p",
  command: "npm test",
  cwd: "/p",
  pid,
  ...extra,
});

describe("JobQueue", () => {
  it("gives a one-slot pool to one job at a time, in arrival order", () => {
    const { q } = queue();
    const a = q.enqueue(job(101));
    const b = q.enqueue(job(102));
    expect(q.tryAcquire(b)).toBe(false); // a is first in line
    expect(q.tryAcquire(a)).toBe(true);
    expect(q.tryAcquire(b)).toBe(false); // the slot is taken
    q.release(a, { durationMs: 1000 });
    expect(q.tryAcquire(b)).toBe(true);
  });

  it("uses the largest slot count any job asks for", () => {
    const { q } = queue();
    const a = q.enqueue(job(101, { slots: 1 }));
    const b = q.enqueue(job(102, { slots: 2 }));
    expect(q.tryAcquire(a)).toBe(true);
    expect(q.tryAcquire(b)).toBe(true);
  });

  it("puts critical tasks first, then verifying, then priority, then the usually shorter kind", () => {
    const { q } = queue();
    const holder = q.enqueue(job(100));
    q.tryAcquire(holder);
    q.release(q.enqueue(job(99, { kind: "build" })), { durationMs: 60_000 });
    q.release(q.enqueue(job(98, { kind: "test" })), { durationMs: 5_000 });

    const build = q.enqueue(job(101, { kind: "build" }));
    const test = q.enqueue(job(102, { kind: "test" }));
    const high = q.enqueue(job(103, { kind: "build", rank: { priority: 5 } }));
    const verifying = q.enqueue(job(104, { rank: { urgency: 1 } }));
    const critical = q.enqueue(job(105, { rank: { urgency: 0 } }));
    const order = q.list().filter((j) => j.state === "waiting").map((j) => j.id);
    expect(order).toEqual([critical, verifying, high, test, build]);
  });

  it("frees the slot of a holder that died and ends its command's process group", () => {
    const { q, probe } = queue();
    const a = q.enqueue(job(101));
    expect(q.tryAcquire(a)).toBe(true);
    q.setChild(a, 5555);
    const b = q.enqueue(job(102));
    expect(q.tryAcquire(b)).toBe(false);
    probe.dead.add(101);
    expect(q.tryAcquire(b)).toBe(true);
    expect(probe.killed).toEqual([5555]);
    expect(q.get(a)).toBeUndefined();
  });

  it("waits while free memory is below the kind's floor", () => {
    const { q, probe } = queue();
    const a = q.enqueue(job(101));
    probe.free = 1000;
    expect(q.tryAcquire(a, { minFreeMb: 2400 })).toBe(false);
    probe.free = 3000;
    expect(q.tryAcquire(a, { minFreeMb: 2400 })).toBe(true);
  });

  describe("admission by measured peak memory (#150)", () => {
    /** A finished run of `kind` that measured `peakMb`. */
    const recordPeak = (q: JobQueue, kind: string, peakMb: number, pid = 900) => {
      const id = q.enqueue(job(pid, { kind, pool: "other" }));
      expect(q.tryAcquire(id)).toBe(true);
      q.release(id, { durationMs: 1000, peakMb });
    };

    it("holds a job while free memory is below its kind's recorded peak plus headroom, and admits it once that frees", () => {
      const { q, probe } = queue();
      recordPeak(q, "test", 1300);
      const a = q.enqueue(job(101, { slots: 2 }));
      expect(q.tryAcquire(a, { headroomMb: 500 })).toBe(true);
      const b = q.enqueue(job(102, { slots: 2 }));
      probe.free = 1700; // needs 1300 + 500
      expect(q.tryAcquire(b, { headroomMb: 500 })).toBe(false);
      expect(q.get(b)?.wait_reason).toBe("waiting for 1.8 GB free");
      probe.free = 1800;
      expect(q.tryAcquire(b, { headroomMb: 500 })).toBe(true);
      expect(q.get(b)?.wait_reason).toBeNull();
    });

    // The memory reading may spawn a program (vm_stat on macOS): never while holding the
    // machine-wide jobs.db write lock (#219 review).
    it("reads free memory before taking the queue's write lock, never inside it", () => {
      const probe = new FakeProbe();
      const q = testQueue(path.join(tempDir(), "jobs.db"), { probe });
      const inside: boolean[] = [];
      const read = probe.freeMb.bind(probe);
      probe.freeMb = () => {
        inside.push(q.db.inTransaction);
        return read();
      };
      recordPeak(q, "test", 1300);
      const a = q.enqueue(job(101, { slots: 2 }));
      expect(q.tryAcquire(a, { minFreeMb: 100 })).toBe(true);
      const b = q.enqueue(job(102, { slots: 2 }));
      probe.free = 1000;
      expect(q.tryAcquire(b, { minFreeMb: 100 })).toBe(false);
      probe.free = 5000;
      expect(q.tryAcquire(b, { minFreeMb: 100 })).toBe(true);
      expect(inside.length).toBeGreaterThan(0);
      expect(inside.every((t) => !t)).toBe(true);
    });

    it("uses the highest of the kind's recent peaks, and the default headroom when the kind sets none", () => {
      const { q, probe } = queue();
      recordPeak(q, "test", 800, 901);
      recordPeak(q, "test", 2000, 902);
      recordPeak(q, "test", 900, 903);
      expect(q.peakMb("test")).toBe(2000);
      const a = q.enqueue(job(101, { slots: 2 }));
      expect(q.tryAcquire(a)).toBe(true);
      const b = q.enqueue(job(102, { slots: 2 }));
      probe.free = 3000; // 2000 + 1024 default headroom
      expect(q.tryAcquire(b)).toBe(false);
      probe.free = 3024;
      expect(q.tryAcquire(b)).toBe(true);
    });

    it("lets a kind with no measured run start as before", () => {
      const { q, probe } = queue();
      const a = q.enqueue(job(101, { slots: 2 }));
      expect(q.tryAcquire(a)).toBe(true);
      probe.free = 100;
      const b = q.enqueue(job(102, { slots: 2 }));
      expect(q.peakMb("test")).toBeUndefined();
      expect(q.tryAcquire(b)).toBe(true);
    });

    it("starts a job when nothing else runs, however high its peak, so the queue never stalls", () => {
      const { q, probe } = queue();
      recordPeak(q, "test", 6000);
      probe.free = 500;
      const a = q.enqueue(job(101));
      expect(q.tryAcquire(a)).toBe(true);
    });

    it("never runs more than the pool's slots, however much memory is free", () => {
      const { q, probe } = queue();
      recordPeak(q, "test", 100);
      probe.free = 1_000_000;
      const ids = [101, 102, 103, 104].map((pid) => q.enqueue(job(pid, { slots: 2 })));
      for (const id of ids) q.tryAcquire(id);
      for (const id of ids) q.tryAcquire(id);
      expect(q.list().filter((j) => j.state === "running")).toHaveLength(2);
      expect(q.get(ids[2]!)?.wait_reason).toBeNull(); // held for a slot, not memory
    });

    /** A jobs.db as Orchid made it before #150. */
    const oldJobsDb = (file: string) => {
      const old = new Database(file, { busyTimeoutMs: 5000 });
      old.exec("CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, project TEXT NOT NULL, duration_ms INTEGER NOT NULL, ended_at TEXT NOT NULL)");
      old.exec("CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, pool TEXT NOT NULL, slots INTEGER NOT NULL, kind TEXT NOT NULL, project TEXT NOT NULL, task_id TEXT, command TEXT NOT NULL, cwd TEXT NOT NULL, urgency INTEGER NOT NULL DEFAULT 2, priority INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, pid INTEGER NOT NULL, pid_token TEXT, child_pgid INTEGER, enqueued_at TEXT NOT NULL, started_at TEXT)");
      old.exec("INSERT INTO history (kind, project, duration_ms, ended_at) VALUES ('test', '/p', 1000, '2026-12-01T00:00:00Z')");
      old.close();
    };

    it("adds the new columns to a jobs.db made before them", () => {
      const file = path.join(tempDir(), "jobs.db");
      oldJobsDb(file);
      const q = testQueue(file, { probe: new FakeProbe() });
      expect(q.peakMb("test")).toBeUndefined();
      expect(q.medians()).toEqual({ test: 1000 });
      recordPeak(q, "test", 700);
      expect(q.peakMb("test")).toBe(700);
      q.close();
    });

    it("lets many processes open an old jobs.db at the same moment", async () => {
      const file = path.join(tempDir(), "jobs.db");
      oldJobsDb(file);
      const at = Date.now() + 1500;
      const src = pathToFileURL(path.resolve("src/jobs/queue.ts")).href;
      const script = `const { JobQueue } = await import(${JSON.stringify(src)}); while (Date.now() < ${at}) {} try { new JobQueue(${JSON.stringify(file)}).close(); console.log("ok"); } catch (e) { console.log("ERR " + e.message); }`;
      const one = () =>
        new Promise<string>((resolve) => {
          const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
          let out = "";
          child.stdout.on("data", (d: Buffer) => (out += d.toString()));
          child.on("close", () => resolve(out.trim()));
        });
      const results = await Promise.all(Array.from({ length: 8 }, one));
      expect(results).toEqual(Array(8).fill("ok"));
      const q = testQueue(file, { probe: new FakeProbe() });
      expect(q.peakMb("test")).toBeUndefined();
      q.close();
    }, budget(30_000, "starts many node processes that open one jobs.db at once"));

    it("does not hold a job for another pool's running job", () => {
      const { q, probe } = queue();
      recordPeak(q, "test", 3000);
      const build = q.enqueue(job(101, { pool: "heavy", kind: "build" }));
      expect(q.tryAcquire(build)).toBe(true);
      probe.free = 500;
      const t = q.enqueue(job(102));
      expect(q.tryAcquire(t)).toBe(true);
    });

    it("on macOS counts the reclaimable pages vm_stat reports as available, as Linux and Windows do (#217)", () => {
      const vmStat = [
        "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
        "Pages free:                                5000.",
        "Pages active:                            200000.",
        "Pages inactive:                          120000.",
        "Pages speculative:                         3000.",
        "Pages throttled:                              0.",
        "Pages wired down:                         90000.",
        "Pages purgeable:                           2000.",
        '"Translation faults":                 123456789.',
        "File-backed pages:                       100000.",
      ].join("\n");
      expect(parseVmStat(vmStat)).toBe(Math.round(((5000 + 120000 + 3000) * 16384) / 1024 / 1024));
      expect(parseVmStat("not vm_stat")).toBeUndefined();
      expect(parseVmStat("Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 10.")).toBeUndefined();
    });

    // The real reading, where there is one: the Mac's file cache counts as available, so it is
    // never below os.freemem (free pages only) and never above the machine's memory.
    it.runIf(process.platform === "darwin")("reads macOS's available memory, not only its free pages (#217)", () => {
      const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
      const free = mb(os.freemem());
      const available = osProcessProbe.freeMb();
      expect(available).toBeGreaterThanOrEqual(free - 64);
      expect(available).toBeLessThanOrEqual(mb(os.totalmem()));
    });
  });

  it("is one database per machine, outside any project", () => {
    expect(defaultJobsDbPath({ ORCHID_JOBS_DB: "/x/jobs.db" })).toBe("/x/jobs.db");
    expect(defaultJobsDbPath({ XDG_STATE_HOME: "/state" })).toBe(path.join("/state", "orchid", "jobs.db"));
  });
});
