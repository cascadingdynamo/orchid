import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { osProcessView } from "../authority/os.js";
import { SESSION_KEY_VAR } from "../authority/actor.js";
import { osProcessProbe } from "../jobs/process-probe.js";
import { processStart, PS_ENV } from "../fs/process-holder.js";

/**
 * Stops the processes an earlier daemon's sessions left running (#661;
 * docs/decisions/2026-12-13-a-dead-daemons-session-processes-are-stopped-at-the-next-start.md).
 *
 * A daemon killed hard (kill -9, OOM, its terminal gone) leaves its session processes (the
 * orchestrator's and the workers' Claude Code, and what they started) running under pid 1. The next
 * start gives their tasks back (#660), so before that it stops them. A process is one of them only
 * by proof read from the process itself, never by a pid on record:
 *
 * - its arguments carry `--session-id=<id>` (how the Agent SDK starts Claude Code) for a session
 *   this project's ledger recorded, or, on Linux, its starting environment carries the key of such
 *   a session (SESSION_KEY_VAR, kept in the ledger only as a hash);
 * - or it descends from one of those, by parent pid, at the moment the table is read.
 *
 * Each is signalled only while its pid still names the process read, by start (processStart), so a
 * pid reused in between is never signalled. Never this process or its ancestors (the keeper).
 * Linux reads /proc, macOS one `ps` (whose -E no longer shows environments). Windows has no start
 * reader (process-holder.ts), so nothing is stopped there and the caller says so.
 */

export interface ProcRow {
  pid: number;
  ppid: number;
  /** As processStart reads it. */
  start: string;
  args: string[];
  /** The starting environment, where readable (Linux). */
  env?: string[];
}

/** Every process this user can see, or undefined where no start reader exists (Windows). */
export function processTable(platform: NodeJS.Platform = process.platform): ProcRow[] | undefined {
  if (platform === "linux") {
    const rows: ProcRow[] = [];
    for (const name of readdirSync("/proc")) {
      const pid = Number(name);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      // The start first: a pid reused while the rest is read then fails the start check before any signal.
      const start = processStart(pid, platform);
      const ppid = osProcessView.parent(pid);
      if (!start || ppid === undefined) continue;
      rows.push({ pid, ppid, start, args: osProcessProbe.commandLine?.(pid) ?? [], env: osProcessView.environ(pid) });
    }
    return rows;
  }
  if (platform === "darwin") {
    // lstart prints as processStart's `ps -o lstart=` does, in the same fixed environment.
    const out = execFileSync("/bin/ps", ["-ax", "-ww", "-o", "pid=,ppid=,lstart=,command="], { env: { ...PS_ENV }, encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\n").flatMap((line) => {
      const m = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s+(.*)$/.exec(line);
      return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), start: `darwin:${m[3]}`, args: m[4]!.split(/\s+/) }] : [];
    });
  }
  return undefined;
}

/** The processes of the recorded sessions, and everything they started, in `table`; never `self` or its ancestors. */
export function orphanTargets(table: ProcRow[], sessions: { session: string; keyHash: string }[], self = process.pid): ProcRow[] {
  const ids = new Set(sessions.map((s) => s.session));
  const hashes = new Set(sessions.map((s) => s.keyHash));
  const byPid = new Map(table.map((r) => [r.pid, r]));
  const mine = new Set<number>();
  for (let p: number | undefined = self; p && !mine.has(p); p = byPid.get(p)?.ppid) mine.add(p);
  const keyPrefix = `${SESSION_KEY_VAR}=`;
  const isSession = (r: ProcRow) =>
    r.args.some((a, i) => (a.startsWith("--session-id=") && ids.has(a.slice(13))) || (a === "--session-id" && ids.has(r.args[i + 1] ?? ""))) ||
    !!r.env?.some((e) => e.startsWith(keyPrefix) && hashes.has(createHash("sha256").update(e.slice(keyPrefix.length)).digest("hex")));
  const found = new Map(table.filter((r) => !mine.has(r.pid) && isSession(r)).map((r) => [r.pid, r]));
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of table) {
      if (!found.has(r.pid) && found.has(r.ppid) && !mine.has(r.pid)) {
        found.set(r.pid, r);
        grew = true;
      }
    }
  }
  return [...found.values()];
}

/** Whether the process read as `r` still runs: its pid names a process with the same start. */
function running(r: ProcRow): boolean {
  try {
    process.kill(r.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  return processStart(r.pid) === r.start;
}

async function signal(rows: ProcRow[], sig: NodeJS.Signals, waitMs: number): Promise<ProcRow[]> {
  for (const r of rows) {
    if (!running(r)) continue;
    try {
      process.kill(r.pid, sig);
    } catch {
      // Gone meanwhile.
    }
  }
  let left = rows;
  for (const until = Date.now() + waitMs; ; await sleep(100)) {
    left = left.filter(running);
    if (!left.length || Date.now() >= until) return left;
  }
}

/**
 * Stop the recorded sessions' leftover processes: SIGTERM (git drops its locks on it), then SIGKILL
 * whatever still runs after `graceMs`. Undefined where processes cannot be read (Windows).
 */
export async function stopSessionOrphans(sessions: { session: string; keyHash: string }[], graceMs = 3000, table: () => ProcRow[] | undefined = processTable): Promise<{ stopped: number[]; left: number[] } | undefined> {
  if (!sessions.length) return { stopped: [], left: [] };
  const rows = table();
  if (!rows) return undefined;
  const targets = orphanTargets(rows, sessions);
  if (!targets.length) return { stopped: [], left: [] };
  const termed = await signal(targets, "SIGTERM", graceMs);
  const left = termed.length ? await signal(termed, "SIGKILL", 2000) : [];
  return { stopped: targets.filter((t) => !left.includes(t)).map((t) => t.pid), left: left.map((t) => t.pid) };
}
