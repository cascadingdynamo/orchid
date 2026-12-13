import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { osProcessView } from "../authority/os.js";
import { LINE_BREAK } from "../text/lines.js";
import { SESSION_KEY_VAR } from "../authority/actor.js";
import { osProcessProbe } from "../jobs/process-probe.js";
import { processStart, PS_ENV, runPs } from "../fs/process-holder.js";

/**
 * Stops the processes an earlier daemon's sessions left running (#661;
 * docs/decisions/2026-12-13-a-dead-daemons-session-processes-are-stopped-at-the-next-start.md).
 *
 * A daemon killed hard (kill -9, OOM, its terminal gone) leaves its session processes (the
 * orchestrator's and the workers' Claude Code, and what they started) running under pid 1. The next
 * start gives their tasks back (#660), so before that it stops them. A process is one of them only
 * by proof read from the process itself, never by a pid on record:
 *
 * - on Linux, its starting environment carries the key of a session this project's ledger recorded
 *   (SESSION_KEY_VAR, kept in the ledger only as a hash);
 * - or its parent is pid 1 (init took it when the daemon died) and its arguments carry
 *   `--session-id=<id>` (how the Agent SDK starts Claude Code) for such a session: a live process
 *   with that text in its arguments (the owner resuming by hand, a grep) is never one;
 * - or it descends from one of those, by parent pid, started after its parent.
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
    const out = runPs(["-ax", "-ww", "-o", "pid=,ppid=,lstart=,command="], { env: { ...PS_ENV } });
    return out.split(LINE_BREAK).flatMap((line) => {
      const m = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s+(.*)$/.exec(line);
      return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), start: `darwin:${m[3]}`, args: m[4]!.split(/\s+/) }] : [];
    });
  }
  return undefined;
}

/** Linux start ticks, to order a parent and child; undefined elsewhere (macOS's ps reads pid, ppid and start in one snapshot). */
const ticks = (start: string) => (start.startsWith("linux:") ? Number(start.slice(start.lastIndexOf(":") + 1)) : undefined);

/**
 * The processes of the recorded sessions, and everything they started, in `table`; never `self` or
 * its ancestors. A root proves it is a dead daemon's session process, not text in a live process's
 * arguments (an owner's `claude --session-id=<id>`, a `grep -e --session-id=<id>`): the session's key
 * in its starting environment (Linux), or the `--session-id` flag and pid 1 for its parent, since a
 * daemon killed hard leaves its children to init (launchd on macOS).
 */
export function orphanTargets(table: ProcRow[], sessions: { session: string; keyHash: string }[], self = process.pid): ProcRow[] {
  const ids = new Set(sessions.map((s) => s.session));
  const hashes = new Set(sessions.map((s) => s.keyHash));
  const byPid = new Map(table.map((r) => [r.pid, r]));
  const mine = new Set<number>();
  for (let p: number | undefined = self; p && !mine.has(p); p = byPid.get(p)?.ppid) mine.add(p);
  const keyPrefix = `${SESSION_KEY_VAR}=`;
  const flagged = (r: ProcRow) => r.ppid === 1 && r.args.some((a, i) => (a.startsWith("--session-id=") && ids.has(a.slice(13))) || (a === "--session-id" && ids.has(r.args[i + 1] ?? "")));
  const keyed = (r: ProcRow) => !!r.env?.some((e) => e.startsWith(keyPrefix) && hashes.has(createHash("sha256").update(e.slice(keyPrefix.length)).digest("hex")));
  const found = new Map(table.filter((r) => !mine.has(r.pid) && (keyed(r) || flagged(r))).map((r) => [r.pid, r]));
  // A child started before its parent is a later process on a reused pid (Linux reads /proc one process at a time).
  const after = (child: ProcRow, parent: ProcRow) => !((ticks(child.start) ?? Infinity) < (ticks(parent.start) ?? -Infinity));
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of table) {
      const parent = found.get(r.ppid);
      if (!found.has(r.pid) && parent && after(r, parent) && !mine.has(r.pid)) {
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

/** Send `sig` to each row still running as read; the pids that refused it as another user's (EPERM). */
function send(rows: ProcRow[], sig: NodeJS.Signals, refused: Set<number>): void {
  for (const r of rows) {
    if (!running(r)) continue;
    try {
      process.kill(r.pid, sig);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") refused.add(r.pid);
    }
  }
}

async function gone(rows: ProcRow[], waitMs: number): Promise<ProcRow[]> {
  let left = rows;
  for (const until = Date.now() + waitMs; ; await sleep(100)) {
    left = left.filter(running);
    if (!left.length || Date.now() >= until) return left;
  }
}

export interface Sweep {
  stopped: number[];
  /** Still running after SIGKILL: stuck in the kernel. */
  left: number[];
  /** Another user's processes, which this user may not signal. */
  refused: number[];
}

/**
 * Stop the recorded sessions' leftover processes. First SIGSTOP, reading the table again until no new
 * descendant appears, so a child started after the first read is not missed (a stopped process
 * starts none). Then SIGTERM and SIGCONT (git drops its locks on SIGTERM), and SIGKILL whatever still
 * runs after `graceMs`. Undefined where processes cannot be read (Windows); throws when reading fails.
 */
export async function stopSessionOrphans(sessions: { session: string; keyHash: string }[], graceMs = 3000, table: () => ProcRow[] | undefined = processTable): Promise<Sweep | undefined> {
  const none: Sweep = { stopped: [], left: [], refused: [] };
  if (!sessions.length) return none;
  const refused = new Set<number>();
  const targets = new Map<string, ProcRow>();
  for (let round = 0; round < 5; round++) {
    const rows = table();
    if (!rows) {
      if (!round) return undefined;
      break;
    }
    const fresh = orphanTargets(rows, sessions).filter((r) => !targets.has(`${r.pid}:${r.start}`));
    if (!fresh.length) break;
    for (const r of fresh) targets.set(`${r.pid}:${r.start}`, r);
    send(fresh, "SIGSTOP", refused);
  }
  const all = [...targets.values()];
  if (!all.length) return none;
  send(all, "SIGTERM", refused);
  send(all, "SIGCONT", refused);
  const termed = await gone(all, graceMs);
  if (termed.length) send(termed, "SIGKILL", refused);
  const left = termed.length ? await gone(termed, 2000) : [];
  return {
    stopped: all.filter((t) => !left.includes(t)).map((t) => t.pid),
    left: left.filter((t) => !refused.has(t.pid)).map((t) => t.pid),
    refused: left.filter((t) => refused.has(t.pid)).map((t) => t.pid),
  };
}
