import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { tryReal } from "../authority/real-path.js";
import { holderGone, PS_ENV, type Holder } from "../fs/process-holder.js";
import type { Ledger } from "../ledger/ledger.js";
import type { ProcRow } from "./session-orphans.js";

export interface WorkerWindow {
  place: string;
  from: number;
  until: number;
}

export interface WorkerHold {
  place: string;
  process?: Holder;
}

const HOLDS = "worker.orphanHolds";
const WINDOWS = "worker.orphanWindows";

/** Use the supervisor's launch events, not an agent row that can have been reassigned. */
export function workerWindows(ledger: Ledger, sessions: { session: string }[], until: number, valid: (place: string) => boolean): WorkerWindow[] {
  if (process.platform !== "darwin" || !sessions.length) return [];
  const ids = new Set(sessions.map((s) => s.session));
  const places = new Map(ledger.eventsSince(0, "worker.started").filter((e) => e.actor === "supervisor").map(({ payload: p }) => [p.session, p.place]));
  // A failed look must not widen the interval at a later start.
  const prior: Record<string, number> = JSON.parse(ledger.getSetting(WINDOWS) ?? "{}");
  const ends: Record<string, number> = {};
  const windows: WorkerWindow[] = [];
  for (const { ts, actor, payload } of ledger.eventsSince(0, "worker.starting")) {
    const id = payload.session;
    if (actor !== "supervisor" || typeof id !== "string" || !ids.has(id)) continue;
    const dir = payload.place ?? places.get(id);
    if (typeof dir !== "string" || !valid(dir)) continue;
    const place = tryReal(dir);
    if (!place) continue;
    ends[id] = prior[id] ?? until;
    windows.push({ place, from: Date.parse(ts), until: ends[id] });
  }
  if (windows.length) ledger.setSetting(WINDOWS, JSON.stringify(ends));
  return windows;
}

/** NUL fields keep newlines in a folder name from becoming a second record. */
function folders(pids: number[]): Map<number, { cwd: string; command: string }> {
  const result = new Map<number, { cwd: string; command: string }>();
  if (!pids.length) return result;
  const data = execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-d", "cwd", "-p", pids.join(","), "-F0pcn"], {
    encoding: "utf8", env: PS_ENV, timeout: 5000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
  });
  let pid = 0;
  let command = "";
  for (const part of data.split("\0")) {
    const field = part.replace(/^\n/, "");
    if (field.startsWith("p")) {
      pid = Number(field.slice(1));
      command = "";
    } else if (field.startsWith("c")) command = field.slice(1);
    else if (field.startsWith("n/")) result.set(pid, { cwd: field.slice(1), command });
  }
  return result;
}

const inside = (place: string, cwd: string) => cwd === place || cwd.startsWith(place + path.sep);

/** First snapshot only. Launchd also owns terminals' former jobs. Hold ambiguous matches for the owner. */
export function macOrphans(rows: ProcRow[], windows: WorkerWindow[], read = folders): { roots: ProcRow[]; matches: WorkerHold[] } {
  // lsof can fail the whole batch for one vanished pid. Only ask about jobs whose
  // start second could overlap a worker window. An unreadable start stays ambiguous.
  const candidates = rows.flatMap((row) => {
    if (row.ppid !== 1 || row.uid !== process.getuid?.()) return [];
    const at = Date.parse(row.start.slice("darwin:".length) + " UTC");
    const possible = windows.filter(({ from, until }) => !(at + 1000 <= from || at > until));
    return possible.length ? [{ row, at, possible }] : [];
  });
  const found = read(candidates.map(({ row }) => row.pid));
  const roots: ProcRow[] = [];
  const matches: WorkerHold[] = [];
  for (const { row, at, possible } of candidates) {
    const info = found.get(row.pid);
    if (!info) continue;
    for (const { place, from, until } of possible) {
      if (!inside(place, info.cwd)) continue;
      // A boundary second could belong to the owner. Hold without signalling.
      matches.push({ place, process: { pid: row.pid, start: row.start, host: os.hostname(), token: "" } });
      if (at >= from && at + 1000 <= until && row.tty === "??" && info.command && !/^(tmux|screen|claude)/i.test(info.command)) roots.push(row);
    }
  }
  return { roots, matches };
}

const holds = (ledger: Ledger): WorkerHold[] => JSON.parse(ledger.getSetting(HOLDS) ?? "[]");

/** A failed lookup holds just these places until a successful restart. A known pid releases its place on exit. */
export function holdWorkers(ledger: Ledger, windows: WorkerWindow[], matches?: WorkerHold[]): string[] {
  if (!windows.length) return [];
  const previous = holds(ledger).filter((h) => !windows.some((w) => w.place === h.place));
  const live = matches ? matches.filter((h) => h.process && !holderGone(h.process)) : windows.map(({ place }): WorkerHold => ({ place }));
  ledger.setSetting(HOLDS, JSON.stringify([...previous, ...live]));
  return live.map(holdMessage);
}

function holdMessage(h: WorkerHold): string {
  return h.process
    ? `A worker cannot start in ${h.place} while pid ${h.process.pid} still uses it. Check the process and wait for it to finish.`
    : `A worker cannot start in ${h.place} because Orchid could not check for leftover processes. Restart Orchid to check again.`;
}

export function heldWorkerPlace(ledger: Ledger, place: string): string | undefined {
  if (process.platform !== "darwin") return undefined;
  const real = tryReal(place);
  const all = holds(ledger);
  const here = all.filter((h) => h.place === real);
  if (!here.length) return undefined;
  let live = here.filter((h) => !h.process || !holderGone(h.process));
  if (live.length) {
    try {
      const current = folders(live.flatMap((h) => h.process ? [h.process.pid] : []));
      live = live.filter((h) => {
        const info = h.process && current.get(h.process.pid);
        return !info || inside(h.place, info.cwd);
      });
    } catch {
      // Losing sight of a live holder is not proof that it left the folder.
    }
  }
  if (live.length !== here.length) ledger.setSetting(HOLDS, JSON.stringify([...all.filter((h) => h.place !== real), ...live]));
  return live[0] && holdMessage(live[0]);
}
