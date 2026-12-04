import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultJobsDbPath, JobQueue, type ProcessProbe } from "../../src/jobs/queue.js";
import { tempDir } from "../helpers.js";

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
  return { q: new JobQueue(path.join(tempDir(), "jobs.db"), { probe }), probe };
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

  it("is one database per machine, outside any project", () => {
    expect(defaultJobsDbPath({ ORCHID_JOBS_DB: "/x/jobs.db" })).toBe("/x/jobs.db");
    expect(defaultJobsDbPath({ XDG_STATE_HOME: "/state" })).toBe(path.join("/state", "orchid", "jobs.db"));
  });
});
