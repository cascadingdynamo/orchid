import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import { osProcessProbe } from "../jobs/process-probe.js";

/**
 * Who holds something between Orchid's processes, and whether that holder is provably gone
 * (#324; #317 class 3). Used by the ledger's leases (src/ledger/lease.ts).
 *
 * - **Who holds it:** process id, host, the process's start and a random token. The start is read
 *   with one reader for the holder and every checker, in a fixed environment (processStart): Linux
 *   the boot id and start ticks from /proc; macOS `ps -o lstart` run with LC_ALL=C and TZ=UTC0, so
 *   neither the caller's locale, time zone nor the wall clock changes it. Windows has no cheap
 *   reader: no start is recorded there, and a holder is judged by its pid alone.
 * - **Never gone while live**, however long it holds: only when it is provably gone on this host
 *   (its process is not running, or its process id names a process with another start). Another
 *   host's holder, or a live process whose start cannot be read, is never gone. No clock is read.
 */
export interface Holder {
  pid: number;
  host: string;
  /** The process's start as processStart reads it, or "" where there is no reader. */
  start: string;
  token: string;
}

/** A holder record, or undefined when `text` is not one. A start in a form this reader does not give is not one it can check. */
export function parseHolder(text: string | undefined): Holder | undefined {
  try {
    const h = JSON.parse(text ?? "") as Holder;
    if (!(typeof h.pid === "number" && typeof h.host === "string" && typeof h.token === "string" && /^[0-9a-f]+$/.test(h.token))) return undefined;
    return { pid: h.pid, host: h.host, token: h.token, start: typeof h.start === "string" && /^(linux|darwin):/.test(h.start) ? h.start : "" };
  } catch {
    return undefined;
  }
}

/** Runs ps with `args` in `env` and gives its output (tests replace it). */
export type RunPs = (args: string[], options: { env: NodeJS.ProcessEnv }) => string;
// A whole process table with full command lines can pass Node's 1 MB default (src/process/session-orphans.ts).
export const runPs: RunPs = (args, options) => execFileSync("/bin/ps", args, { ...options, encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

/** The environment `ps` runs in: fixed, so its text does not depend on who asks (locale, time zone). */
export const PS_ENV: NodeJS.ProcessEnv = { LC_ALL: "C", LANG: "C", TZ: "UTC0", PATH: "/usr/bin:/bin" };

/**
 * A process's start, read the same way for this process and any other, in a fixed environment,
 * or undefined where it cannot be read. Never from the wall clock: Linux gives the boot id and the
 * start in clock ticks since boot; macOS the start `ps` prints in the C locale and UTC.
 */
export function processStart(pid: number, platform: NodeJS.Platform = process.platform, ps: RunPs = runPs): string | undefined {
  if (platform === "linux") {
    const ticks = osProcessProbe.startToken(pid);
    let boot: string | undefined;
    try {
      boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    } catch {
      boot = undefined;
    }
    return ticks && boot ? `linux:${boot}:${ticks}` : undefined;
  }
  if (platform === "darwin") {
    try {
      const out = ps(["-o", "lstart=", "-p", String(pid)], { env: { ...PS_ENV } }).trim();
      return out ? `darwin:${out}` : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** This process's start, read once (a process's start never changes). */
const own: { start?: string } = {};
function ownStart(): string {
  own.start ??= processStart(process.pid) ?? "";
  return own.start;
}

/** This process as a holder, with a fresh token. */
export function ownHolder(): Holder {
  return { pid: process.pid, host: os.hostname(), start: ownStart(), token: randomBytes(12).toString("hex") };
}

/** Whether `h` names this process: its pid, host and start (where none is recorded, as on Windows, its pid: no other live process has it). */
export function isOwnProcess(h: Holder): boolean {
  return h.pid === process.pid && h.host === os.hostname() && h.start === ownStart();
}

/**
 * Whether `h` is provably gone. Never true for a live holder: only when its process is not
 * running, or its process id names a process whose start, read the same way it was recorded,
 * differs. Nothing here reads the clock.
 */
export function holderGone(h: Holder, startOf: (pid: number) => string | undefined = processStart): boolean {
  if (h.host !== os.hostname()) return false;
  try {
    process.kill(h.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return true;
  }
  if (!h.start) return false;
  const now = startOf(h.pid);
  return now !== undefined && now !== h.start;
}
