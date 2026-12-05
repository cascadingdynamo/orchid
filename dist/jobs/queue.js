import { mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "../db/sqlite.js";
/**
 * The machine-wide queue behind `orchid run`. Memory and CPU are shared by every
 * project on the machine, so the queue lives in one database outside any project
 * (see docs/decisions/, "orchid run"). Each project's ledger keeps the results.
 */
export function defaultJobsDbPath(env = process.env) {
    if (env.ORCHID_JOBS_DB)
        return env.ORCHID_JOBS_DB;
    if (process.platform === "win32" && env.LOCALAPPDATA)
        return path.join(env.LOCALAPPDATA, "orchid", "jobs.db");
    const state = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
    return path.join(state, "orchid", "jobs.db");
}
export const osProcessProbe = {
    startToken(pid) {
        if (process.platform !== "linux")
            return undefined;
        try {
            const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
            // Field 22 (starttime), counted after the parenthesised command name.
            return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
        }
        catch {
            return undefined;
        }
    },
    alive(pid, startToken) {
        try {
            process.kill(pid, 0);
        }
        catch (err) {
            if (err.code !== "EPERM")
                return false;
        }
        if (!startToken)
            return true;
        const now = this.startToken(pid);
        return now === undefined || now === startToken;
    },
    killGroup(pgid) {
        try {
            process.kill(process.platform === "win32" ? pgid : -pgid, "SIGTERM");
        }
        catch {
            // Already gone.
        }
    },
    freeMb() {
        return Math.round(os.freemem() / 1024 / 1024);
    },
};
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
  started_at  TEXT
);
CREATE TABLE IF NOT EXISTS history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,
  project     TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  ended_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS history_kind ON history (kind, id);
`;
export class JobQueue {
    db;
    probe;
    now;
    constructor(file = defaultJobsDbPath(), options = {}) {
        if (file !== ":memory:")
            mkdirSync(path.dirname(file), { recursive: true });
        this.db = new Database(file);
        this.db.pragma("journal_mode = WAL");
        this.db.pragma("busy_timeout = 10000");
        this.db.exec(SCHEMA);
        this.probe = options.probe ?? osProcessProbe;
        this.now = options.now ?? (() => new Date());
    }
    close() {
        this.db.close();
    }
    enqueue(input) {
        const pid = input.pid ?? process.pid;
        const info = this.db
            .prepare(`INSERT INTO jobs (pool, slots, kind, project, task_id, command, cwd, urgency, priority, state, pid, pid_token, enqueued_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?)`)
            .run(input.pool, input.slots, input.kind, input.project, input.task_id ?? null, input.command, input.cwd, input.rank?.urgency ?? 2, input.rank?.priority ?? 0, pid, this.probe.startToken(pid) ?? null, this.now().toISOString());
        return Number(info.lastInsertRowid);
    }
    /**
     * Take a slot if this job is first in line for its pool and a slot is free.
     * Runs as one BEGIN IMMEDIATE transaction, so two processes never take the same slot.
     */
    tryAcquire(id, options = {}) {
        const take = this.db.transaction(() => {
            this.reap();
            const me = this.get(id);
            if (!me)
                throw new Error(`Job ${id} is no longer queued`);
            if (me.state === "running")
                return true;
            const rows = this.db.prepare("SELECT * FROM jobs WHERE pool = ?").all(me.pool);
            // The largest slot count any waiting or running job asked for wins.
            const slots = Math.max(...rows.map((r) => r.slots));
            const running = rows.filter((r) => r.state === "running").length;
            if (running >= slots)
                return false;
            const medians = this.medians();
            const waiting = rows.filter((r) => r.state === "waiting").sort((a, b) => compareJobs(a, b, medians));
            if (waiting[0]?.id !== id)
                return false;
            if (options.minFreeMb && this.probe.freeMb() < options.minFreeMb)
                return false;
            this.db.prepare("UPDATE jobs SET state = 'running', started_at = ? WHERE id = ?").run(this.now().toISOString(), id);
            return true;
        });
        return take.immediate();
    }
    /** Record the process group of the command, so it can be ended if its holder dies. */
    setChild(id, pgid) {
        this.db.prepare("UPDATE jobs SET child_pgid = ? WHERE id = ?").run(pgid, id);
    }
    /** Give the slot back. A finished run's duration feeds the shorter-first ordering. */
    release(id, finished) {
        this.db.transaction(() => {
            const row = this.get(id);
            if (!row)
                return;
            this.db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
            if (finished) {
                this.db
                    .prepare("INSERT INTO history (kind, project, duration_ms, ended_at) VALUES (?, ?, ?, ?)")
                    .run(row.kind, row.project, finished.durationMs, this.now().toISOString());
            }
        })();
    }
    get(id) {
        return this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
    }
    /** Holders and waiters, in the order they will run. */
    list() {
        this.db.transaction(() => this.reap())();
        const medians = this.medians();
        const rows = this.db.prepare("SELECT * FROM jobs").all();
        return rows.sort((a, b) => (a.state === b.state ? compareJobs(a, b, medians) : a.state === "running" ? -1 : 1));
    }
    /** Median duration per kind over the last 20 runs. */
    medians() {
        const kinds = this.db.prepare("SELECT DISTINCT kind FROM history").all();
        const out = {};
        for (const { kind } of kinds) {
            const ds = this.db.prepare("SELECT duration_ms FROM history WHERE kind = ? ORDER BY id DESC LIMIT 20").all(kind)
                .map((r) => r.duration_ms)
                .sort((a, b) => a - b);
            out[kind] = ds[Math.floor(ds.length / 2)];
        }
        return out;
    }
    /** Drop rows whose `orchid run` process died, ending the command it started. */
    reap() {
        const rows = this.db.prepare("SELECT * FROM jobs").all();
        for (const row of rows) {
            if (this.probe.alive(row.pid, row.pid_token))
                continue;
            if (row.child_pgid)
                this.probe.killGroup(row.child_pgid);
            this.db.prepare("DELETE FROM jobs WHERE id = ?").run(row.id);
        }
    }
}
/** Critical first, then verifying, then higher priority, then the kind that usually finishes sooner, then arrival. */
function compareJobs(a, b, medians) {
    if (a.urgency !== b.urgency)
        return a.urgency - b.urgency;
    if (a.priority !== b.priority)
        return b.priority - a.priority;
    const ma = medians[a.kind] ?? Number.MAX_SAFE_INTEGER;
    const mb = medians[b.kind] ?? Number.MAX_SAFE_INTEGER;
    if (ma !== mb)
        return ma - mb;
    return a.id - b.id;
}
