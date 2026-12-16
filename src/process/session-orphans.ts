import { macOrphans, type WorkerHold, type WorkerWindow } from "./mac-worker-orphans.js";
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
 * by evidence read from the process itself, never by a pid on record:
 *
 * - on Linux, its starting environment carries the key of a session this project's ledger recorded
 *   (SESSION_KEY_VAR, kept in the ledger only as a hash);
 * - or its parent is pid 1 (init took it when the daemon died) and its arguments carry
 *   `--session-id=<id>` for such a session beside the SDK's stream-json arguments: a live process
 *   with that text in its arguments (the owner resuming by hand, a grep), or the owner's job left
 *   to init, is never one;
 * - or on macOS, a launchd job in a recorded worker folder within its start window (#685);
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
  uid?: number;
  tty?: string;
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
    const out = runPs(["-ax", "-ww", "-o", "pid=,ppid=,uid=,tty=,lstart=,command="], { env: { ...PS_ENV } });
    return out.split(LINE_BREAK).flatMap((line) => {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s+(.*)$/.exec(line);
      return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), tty: m[4], start: `darwin:${m[5]}`, args: m[6]!.split(/\s+/) }] : [];
    });
  }
  return undefined;
}

/** Linux start ticks, to order a parent and child; undefined elsewhere (macOS's ps reads pid, ppid and start in one snapshot). */
const ticks = (start: string) => (start.startsWith("linux:") ? Number(start.slice(start.lastIndexOf(":") + 1)) : undefined);

/**
 * The processes of the recorded sessions, and everything they started, in `table`; never `self`, its
 * ancestors (the keeper) or its own children. A root proves it is a dead daemon's session process, not
 * text in a live process's arguments (an owner's `claude --session-id=<id>`, a `grep -e
 * --session-id=<id>`): the session's key in its starting environment (Linux); or pid 1 for its parent
 * (a daemon killed hard leaves its children to init, launchd on macOS) with the arguments only the
 * Agent SDK gives Claude Code: `--session-id=<id>` beside `--input-format stream-json` and
 * `--output-format stream-json` (an owner's `nohup claude --session-id=<id>` has no stream-json).
 * `known`: targets of an earlier read, roots again where their pid still has the same start.
 */
export function orphanTargets(table: ProcRow[], sessions: { session: string; keyHash: string }[], self = process.pid, known: ProcRow[] = []): ProcRow[] {
  const ids = new Set(sessions.map((s) => s.session));
  const hashes = new Set(sessions.map((s) => s.keyHash));
  const byPid = new Map(table.map((r) => [r.pid, r]));
  const mine = new Set<number>();
  for (let p: number | undefined = self; p && !mine.has(p); p = byPid.get(p)?.ppid) mine.add(p);
  // Its own children too: started by this daemon, they may carry a key it inherited from an old session's shell.
  const ownTree = new Set([self]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of table) if (!ownTree.has(r.pid) && ownTree.has(r.ppid)) (ownTree.add(r.pid), mine.add(r.pid), (grew = true));
  }
  const keyPrefix = `${SESSION_KEY_VAR}=`;
  const pair = (args: string[], flag: string) => args.some((a, i) => a === `${flag}=stream-json` || (a === flag && args[i + 1] === "stream-json"));
  const flagged = (r: ProcRow) =>
    r.ppid === 1 &&
    pair(r.args, "--input-format") &&
    pair(r.args, "--output-format") &&
    r.args.some((a, i) => (a.startsWith("--session-id=") && ids.has(a.slice(13))) || (a === "--session-id" && ids.has(r.args[i + 1] ?? "")));
  const keyed = (r: ProcRow) => !!r.env?.some((e) => e.startsWith(keyPrefix) && hashes.has(createHash("sha256").update(e.slice(keyPrefix.length)).digest("hex")));
  const again = new Set(known.map((k) => `${k.pid}:${k.start}`));
  const found = new Map(table.filter((r) => !mine.has(r.pid) && (again.has(`${r.pid}:${r.start}`) || keyed(r) || flagged(r))).map((r) => [r.pid, r]));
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

type Kill = (pid: number, sig: NodeJS.Signals) => void;

async function gone(rows: ProcRow[], waitMs: number): Promise<ProcRow[]> {
  let left = rows;
  for (const until = Date.now() + waitMs; ; await sleep(100)) {
    left = left.filter(running);
    if (!left.length || Date.now() >= until) return left;
  }
}

export interface Sweep {
  /** Signalled (each while its pid still had the start read) and no longer running. */
  stopped: number[];
  /** Still running after SIGKILL: stuck in the kernel. */
  left: number[];
  /** Another user's processes, which this user may not signal. */
  refused: number[];
  /** Why a read of the process table after the first failed, so descendants may have been missed. */
  incomplete?: string;
  matches?: WorkerHold[];
}

/**
 * Stop the recorded sessions' leftover processes: SIGTERM (git drops its locks on it), then, after up
 * to `graceMs`, the table is read again for children they started since (still under a slow parent,
 * or on Linux carrying the session's key), which get SIGTERM too (at most three reads); then SIGKILL
 * whatever still runs. Only these two
 * signals: nothing is ever left half-handled (stopped) when a step fails. A failed first read throws;
 * a failed later read ends the look (`incomplete`). Undefined where processes cannot be read (Windows).
 */
export async function stopSessionOrphans(
  sessions: { session: string; keyHash: string }[],
  o: { graceMs?: number; table?: () => ProcRow[] | undefined; kill?: Kill; windows?: WorkerWindow[]; folders?: Parameters<typeof macOrphans>[2] } = {},
): Promise<Sweep | undefined> {
  const graceMs = o.graceMs ?? 3000;
  const table = o.table ?? processTable;
  const kill: Kill = o.kill ?? ((pid, sig) => process.kill(pid, sig));
  const sweep: Sweep = { stopped: [], left: [], refused: [] };
  if (!sessions.length) return sweep;
  const signalled = new Map<string, ProcRow>();
  const refused = new Set<number>();
  const send = (rows: ProcRow[], sig: NodeJS.Signals) => {
    for (const r of rows) {
      if (!running(r)) continue;
      try {
        kill(r.pid, sig);
        signalled.set(`${r.pid}:${r.start}`, r);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") refused.add(r.pid);
      }
    }
  };
  const seen = new Map<string, ProcRow>();
  for (let round = 0; round < 3; round++) {
    let rows: ProcRow[] | undefined;
    try {
      rows = table();
    } catch (err) {
      if (!round) throw err;
      sweep.incomplete = (err as Error).message;
      break;
    }
    if (!rows) {
      if (!round) return undefined;
      break;
    }
    const known = [...seen.values()];
    if (!round && o.windows?.length) {
      try {
        const mac = macOrphans(rows, o.windows, o.folders);
        known.push(...mac.roots);
        sweep.matches = mac.matches;
      } catch {
        // Still stop Claude Code and its known descendants when the folder lookup fails.
        sweep.incomplete = "lsof could not read working folders";
      }
    }
    const fresh = orphanTargets(rows, sessions, process.pid, known).filter((r) => !seen.has(`${r.pid}:${r.start}`));
    if (!fresh.length) break;
    for (const r of fresh) seen.set(`${r.pid}:${r.start}`, r);
    send(fresh, "SIGTERM");
    // Read again either way: on Linux a child its parent's death left to init still carries the session's key.
    await gone([...seen.values()], graceMs);
  }
  const termed = (await gone([...seen.values()], 0)).filter((r) => !refused.has(r.pid));
  if (termed.length) send(termed, "SIGKILL");
  const left = termed.length ? await gone(termed, 2000) : [];
  sweep.stopped = [...signalled.values()].filter((r) => !left.includes(r)).map((r) => r.pid);
  sweep.left = left.filter((r) => !refused.has(r.pid)).map((r) => r.pid);
  sweep.refused = [...refused];
  return sweep;
}

/** What the start says about a sweep, one line each, for the project `name`. */
export function sweepLines(name: string, s: Sweep): string[] {
  const pids = (p: number[]) => `pid ${p.join(", ")}`;
  const lines: string[] = [];
  if (s.stopped.length) lines.push(`[${name}] Stopped ${s.stopped.length} process(es) the earlier daemon's sessions left running (${pids(s.stopped)}).`);
  if (s.refused.length) lines.push(`[${name}] Could not stop ${pids(s.refused)}, left running by the earlier daemon's sessions: ${s.refused.length > 1 ? "they belong" : "it belongs"} to another user.`);
  if (s.left.length) lines.push(`[${name}] Could not stop ${pids(s.left)}, left running by the earlier daemon's sessions, even with SIGKILL.`);
  if (s.incomplete) lines.push(`[${name}] The look for processes the earlier daemon's sessions left running was incomplete (${s.incomplete}): processes they started may still run. The next start looks again; end any leftover claude process of this project yourself.`);
  return lines;
}
