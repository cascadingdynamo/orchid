import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { osProcessProbe, type ProcessProbe } from "../jobs/queue.js";

/**
 * Whether Orchid is supervising a project right now, read from a lock the daemon keeps in
 * `.orchid/supervisor.json` while it runs a supervisor there. While it does, agents exist, and a
 * shell without an agent's variables may be one of them that dropped them, so owner authority
 * comes from Discord alone (docs/guide/authority.md). With no supervisor there are no agents, and
 * the terminal is the owner's as before.
 */

export const LOCK_FILE = "supervisor.json";

export interface SupervisorLock {
  pid: number;
  /** The process's start time, so a reused pid is not taken for the daemon. */
  token: string | null;
  /** Whether the daemon has Discord for this project: without it nobody can confirm a terminal command. */
  discord: boolean;
  at: string;
}

export type Supervision = { running: false } | ({ running: true } & SupervisorLock);

const lockPath = (orchidDir: string) => path.join(orchidDir, LOCK_FILE);

export function writeSupervisorLock(orchidDir: string, info: { discord: boolean }, probe: ProcessProbe = osProcessProbe): void {
  mkdirSync(orchidDir, { recursive: true });
  const lock: SupervisorLock = { pid: process.pid, token: probe.startToken(process.pid) ?? null, discord: info.discord, at: new Date().toISOString() };
  writeFileSync(lockPath(orchidDir), JSON.stringify(lock, null, 2) + "\n");
}

/** Remove the lock, when it is this process's. */
export function clearSupervisorLock(orchidDir: string): void {
  try {
    const lock = JSON.parse(readFileSync(lockPath(orchidDir), "utf8")) as SupervisorLock;
    if (lock.pid === process.pid) rmSync(lockPath(orchidDir), { force: true });
  } catch {
    // No lock, or not readable: nothing of ours to remove.
  }
}

export function supervision(orchidDir: string, probe: ProcessProbe = osProcessProbe): Supervision {
  const file = lockPath(orchidDir);
  if (!existsSync(file)) return { running: false };
  try {
    const lock = JSON.parse(readFileSync(file, "utf8")) as SupervisorLock;
    if (typeof lock.pid !== "number" || !probe.alive(lock.pid, lock.token)) return { running: false };
    return { running: true, ...lock };
  } catch {
    // A lock Orchid cannot read is treated as a running supervisor: failing open would hand out owner power.
    return { running: true, pid: 0, token: null, discord: false, at: "" };
  }
}
