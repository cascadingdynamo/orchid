import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "../db/sqlite.js";

/**
 * The machine-wide queue behind `orchid run`. Memory and CPU are shared by every
 * project on the machine, so the queue lives in one database outside any project
 * (see docs/decisions/, "orchid run"). Each project's ledger keeps the results.
 */
export function defaultJobsDbPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ORCHID_JOBS_DB) return env.ORCHID_JOBS_DB;
  if (process.platform === "win32" && env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, "orchid", "jobs.db");
  const state = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(state, "orchid", "jobs.db");
}

/** What the queue needs to know about processes. Faked in tests. */
export interface ProcessProbe {
  /** A token that changes when a pid is reused (Linux: start time), or undefined if unknown. */
  startToken(pid: number): string | undefined;
  alive(pid: number, startToken?: string | null): boolean;
  /** End a process group. */
  killGroup(pgid: number): void;
  freeMb(): number;
}

export const osProcessProbe: ProcessProbe = {
  startToken(pid) {
    if (process.platform !== "linux") return undefined;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 22 (starttime), counted after the parenthesised command name.
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    } catch {
      return undefined;
    }
  },
  alive(pid, startToken) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
    }
    if (!startToken) return true;
    const now = this.startToken(pid);
    return now === undefined || now === startToken;
  },
  killGroup(pgid) {
    try {
      process.kill(process.platform === "win32" ? pgid : -pgid, "SIGTERM");
    } catch {
      // Already gone.
    }
  },
  freeMb() {
    if (process.platform === "darwin") {
      const mb = darwinAvailableMb();
      if (mb !== undefined) return mb;
    }
    return Math.round(os.freemem() / 1024 / 1024);
  },
};

/**
 * Memory available to a new job on macOS, in MB, from `vm_stat` (#217). `os.freemem` there counts
 * only free pages, so the file cache, which macOS hands back on demand, looks used: a Mac with
 * plenty to spare reads a few hundred MB, and a kind's `minFreeMb` would hold it until it gave up.
 * This counts what Linux's MemAvailable and Windows' available memory count: free pages plus the
 * reclaimable ones (inactive and speculative). Undefined when `vm_stat` can't be read.
 */
function darwinAvailableMb(): number | undefined {
  // One reading serves for half a second: the run's sampler and the queue's admission both ask,
  // and each spawns vm_stat otherwise.
  if (darwinReading && Date.now() - darwinReading.at < DARWIN_READING_MS) return darwinReading.mb;
  let mb: number | undefined;
  try {
    mb = parseVmStat(execFileSync("/usr/bin/vm_stat", { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    mb = undefined;
  }
  darwinReading = mb === undefined ? undefined : { at: Date.now(), mb };
  return mb;
}

const DARWIN_READING_MS = 500;
let darwinReading: { at: number; mb: number } | undefined;

/** Available MB from `vm_stat` output (free + inactive + speculative pages), or undefined if it isn't that. */
export function parseVmStat(text: string): number | undefined {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  if (!pageSize) return undefined;
  const pages = (label: string) => Number(new RegExp(`^Pages ${label}:\\s+(\\d+)`, "m").exec(text)?.[1]);
  const counts = ["free", "inactive", "speculative"].map(pages);
  if (counts.some((n) => !Number.isFinite(n))) return undefined;
  return Math.round((counts.reduce((a, b) => a + b, 0) * pageSize) / 1024 / 1024);
}

/** Where a job sits in line. Lower sorts first. */
export interface JobRank {
  /** 0 critical task, 1 task in verifying (closest to done), 2 everything else. */
  urgency: number;
  /** The task's priority; higher goes first. */
  priority: number;
}

export interface EnqueueInput {
  pool: string;
  slots: number;
  kind: string;
  project: string;
  command: string;
  cwd: string;
  task_id?: string;
  rank?: Partial<JobRank>;
  /** The `orchid run` process that holds or waits for the slot. */
  pid?: number;
}

export interface JobRow {
  id: number;
  pool: string;
  slots: number;
  kind: string;
  project: string;
  task_id: string | null;
  command: string;
  cwd: string;
  urgency: number;
  priority: number;
  state: "waiting" | "running";
  pid: number;
  pid_token: string | null;
  child_pgid: number | null;
  enqueued_at: string;
  started_at: string | null;
  /** Why a waiting job is held when it is not a slot: "waiting for 1.8 GB free". */
  wait_reason: string | null;
}

/** Memory a job of this kind needs free before it starts (see `tryAcquire`). */
export interface MemoryNeed {
  /** A fixed floor (`jobKinds.<kind>.minFreeMb`), as before measurements. */
  minFreeMb?: number;
  /** Room kept for the owner's own use on top of the kind's recorded peak. */
  headroomMb?: number;
}

/** Room kept for the owner on top of a kind's recorded peak, when the kind sets none. */
export const DEFAULT_HEADROOM_MB = 1024;
/** How many recent runs of a kind the recorded peak is the highest of. */
const PEAK_WINDOW = 5;

/** "1.8 GB" for a number of MB. */
export function formatMb(mb: number): string {
  return `${(mb / 1024).toFixed(1)} GB`;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  pool        TEXT NOT NULL,
  slots       INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  project     TEXT NOT NULL,
  task_id     TEXT,
  command     TEXT NOT NULL,
  cwd         TEXT NOT NULL,
  urgency     INTEGER NOT NULL DEFAULT 2,
  priority    INTEGER NOT NULL DEFAULT 0,
  state       TEXT NOT NULL,
  pid         INTEGER NOT NULL,
  pid_token   TEXT,
  child_pgid  INTEGER,
  enqueued_at TEXT NOT NULL,
  started_at  TEXT,
  wait_reason TEXT
);
CREATE TABLE IF NOT EXISTS history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,
  project     TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  ended_at    TEXT NOT NULL,
  peak_mb     INTEGER
);
CREATE INDEX IF NOT EXISTS history_kind ON history (kind, id);
`;

/**
 * Columns added after the first release, for a jobs.db made before them. Additive and nullable,
 * so an older Orchid still reads and writes the file. No backup first, unlike the ledger: the
 * queue holds only live jobs and recent measurements, which the next runs replace.
 */
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  ["jobs", "wait_reason", "TEXT"],
  ["history", "peak_mb", "INTEGER"],
];

export class JobQueue {
  readonly db: Database;
  private readonly probe: ProcessProbe;
  private readonly now: () => Date;

  constructor(file: string = defaultJobsDbPath(), options: { probe?: ProcessProbe; now?: () => Date } = {}) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file, { busyTimeoutMs: 10000 });
    // One write transaction, checked inside: several processes may open an old file at once,
    // and the second must see the first one's columns instead of adding them again.
    this.db.transaction(() => {
      this.db.exec(SCHEMA);
      for (const [table, column, type] of ADDED_COLUMNS) {
        const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
        if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    }).immediate();
    this.probe = options.probe ?? osProcessProbe;
    this.now = options.now ?? (() => new Date());
  }

  close(): void {
    this.db.close();
  }

  enqueue(input: EnqueueInput): number {
    const pid = input.pid ?? process.pid;
    const info = this.db
      .prepare(
        `INSERT INTO jobs (pool, slots, kind, project, task_id, command, cwd, urgency, priority, state, pid, pid_token, enqueued_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?)`,
      )
      .run(
        input.pool,
        input.slots,
        input.kind,
        input.project,
        input.task_id ?? null,
        input.command,
        input.cwd,
        input.rank?.urgency ?? 2,
        input.rank?.priority ?? 0,
        pid,
        this.probe.startToken(pid) ?? null,
        this.now().toISOString(),
      );
    return Number(info.lastInsertRowid);
  }

  /** Free memory now, in MB, as the queue measures it. */
  freeMb(): number {
    return this.probe.freeMb();
  }

  /**
   * Take a slot if this job is first in line for its pool and a slot is free.
   * Runs as one BEGIN IMMEDIATE transaction, so two processes never take the same slot.
   *
   * Memory: the job waits while free memory is below its kind's `minFreeMb`, or, while another job
   * of its pool is running, below the kind's recorded peak plus headroom. With nothing of its pool running it starts as before, so a peak measured too high can slow the queue but never stop it.
   * A kind with no recorded peak waits only for `minFreeMb`. The pool's slots stay the ceiling.
   */
  tryAcquire(id: number, options: MemoryNeed = {}): boolean {
    // Read before the write lock: the reading may spawn a program (vm_stat on macOS), and the
    // lock holds every `orchid run` on the machine.
    const free = this.probe.freeMb();
    const take = this.db.transaction((): boolean => {
      this.reap();
      const me = this.get(id);
      if (!me) throw new Error(`Job ${id} is no longer queued`);
      if (me.state === "running") return true;
      // Held for a slot, the reason is cleared; held for memory, it says how much (one line in the queue).
      const hold = (reason: string | null): false => {
        if (me.wait_reason !== reason) this.db.prepare("UPDATE jobs SET wait_reason = ? WHERE id = ?").run(reason, id);
        return false;
      };
      const rows = this.db.prepare("SELECT * FROM jobs WHERE pool = ?").all(me.pool) as JobRow[];
      // The largest slot count any waiting or running job asked for wins.
      const slots = Math.max(...rows.map((r) => r.slots));
      const running = rows.filter((r) => r.state === "running").length;
      if (running >= slots) return hold(null);
      const medians = this.medians();
      const waiting = rows.filter((r) => r.state === "waiting").sort((a, b) => compareJobs(a, b, medians));
      if (waiting[0]?.id !== id) return hold(null);
      const need = this.memoryNeed(me.kind, options, running > 0);
      if (need && free < need) return hold(`waiting for ${formatMb(need)} free`);
      this.db.prepare("UPDATE jobs SET state = 'running', started_at = ?, wait_reason = NULL WHERE id = ?").run(this.now().toISOString(), id);
      return true;
    });
    return take.immediate();
  }

  /** The free memory, in MB, this kind needs now; 0 when it need not wait for any. */
  private memoryNeed(kind: string, options: MemoryNeed, poolBusy: boolean): number {
    const floor = options.minFreeMb ?? 0;
    const peak = poolBusy ? this.peakMb(kind) : undefined;
    return Math.max(floor, peak === undefined ? 0 : peak + (options.headroomMb ?? DEFAULT_HEADROOM_MB));
  }

  /** The kind's recorded peak memory: the highest over its last few measured runs, or undefined. */
  peakMb(kind: string): number | undefined {
    const rows = this.db.prepare("SELECT peak_mb FROM history WHERE kind = ? AND peak_mb IS NOT NULL ORDER BY id DESC LIMIT ?").all(kind, PEAK_WINDOW) as { peak_mb: number }[];
    return rows.length ? Math.max(...rows.map((r) => r.peak_mb)) : undefined;
  }

  /** Record the process group of the command, so it can be ended if its holder dies. */
  setChild(id: number, pgid: number): void {
    this.db.prepare("UPDATE jobs SET child_pgid = ? WHERE id = ?").run(pgid, id);
  }

  /**
   * Give the slot back. A finished run's duration feeds the shorter-first ordering, and its
   * measured peak memory (when there is one) the memory check in `tryAcquire`.
   */
  release(id: number, finished?: { durationMs: number; peakMb?: number }): void {
    this.db.transaction(() => {
      const row = this.get(id);
      if (!row) return;
      this.db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
      if (finished) {
        this.db
          .prepare("INSERT INTO history (kind, project, duration_ms, ended_at, peak_mb) VALUES (?, ?, ?, ?, ?)")
          .run(row.kind, row.project, finished.durationMs, this.now().toISOString(), finished.peakMb ?? null);
      }
    })();
  }

  get(id: number): JobRow | undefined {
    return this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
  }

  /** Holders and waiters, in the order they will run. */
  list(): JobRow[] {
    this.db.transaction(() => this.reap())();
    const medians = this.medians();
    const rows = this.db.prepare("SELECT * FROM jobs").all() as JobRow[];
    return rows.sort((a, b) => (a.state === b.state ? compareJobs(a, b, medians) : a.state === "running" ? -1 : 1));
  }

  /** One line per job of this project held for memory: "test waiting for 1.8 GB free (T3)". */
  memoryWaits(project: string): string[] {
    const rows = this.db.prepare("SELECT kind, task_id, wait_reason FROM jobs WHERE state = 'waiting' AND wait_reason IS NOT NULL AND project = ? ORDER BY id").all(project) as Pick<JobRow, "kind" | "task_id" | "wait_reason">[];
    return rows.map((r) => `${r.kind} ${r.wait_reason}${r.task_id ? ` (${r.task_id})` : ""}`);
  }

  /** Median duration per kind over the last 20 runs. */
  medians(): Record<string, number> {
    const kinds = this.db.prepare("SELECT DISTINCT kind FROM history").all() as { kind: string }[];
    const out: Record<string, number> = {};
    for (const { kind } of kinds) {
      const ds = (this.db.prepare("SELECT duration_ms FROM history WHERE kind = ? ORDER BY id DESC LIMIT 20").all(kind) as { duration_ms: number }[])
        .map((r) => r.duration_ms)
        .sort((a, b) => a - b);
      out[kind] = ds[Math.floor(ds.length / 2)]!;
    }
    return out;
  }

  /** Drop rows whose `orchid run` process died, ending the command it started. */
  private reap(): void {
    const rows = this.db.prepare("SELECT * FROM jobs").all() as JobRow[];
    for (const row of rows) {
      if (this.probe.alive(row.pid, row.pid_token)) continue;
      if (row.child_pgid) this.probe.killGroup(row.child_pgid);
      this.db.prepare("DELETE FROM jobs WHERE id = ?").run(row.id);
    }
  }
}

/** Critical first, then verifying, then higher priority, then the kind that usually finishes sooner, then arrival. */
function compareJobs(a: JobRow, b: JobRow, medians: Record<string, number>): number {
  if (a.urgency !== b.urgency) return a.urgency - b.urgency;
  if (a.priority !== b.priority) return b.priority - a.priority;
  const ma = medians[a.kind] ?? Number.MAX_SAFE_INTEGER;
  const mb = medians[b.kind] ?? Number.MAX_SAFE_INTEGER;
  if (ma !== mb) return ma - mb;
  return a.id - b.id;
}
