import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";

/**
 * Whether a process still runs, told apart from a later one that reused its pid. Its own module,
 * free of the queue's database, so the setup side (src/setup/user-paths.ts) can use it too.
 */

/** What the queue needs to know about processes. Faked in tests. */
export interface ProcessProbe {
  /** A token that changes when a pid is reused (Linux: start time), or undefined if unknown. */
  startToken(pid: number): string | undefined;
  alive(pid: number, startToken?: string | null): boolean;
  /** The process's arguments (Linux: /proc/<pid>/cmdline), or undefined where unknown. */
  commandLine?(pid: number): string[] | undefined;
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
  commandLine(pid) {
    if (process.platform !== "linux") return undefined;
    try {
      const text = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      return text ? text.replace(/\0$/, "").split("\0") : undefined;
    } catch {
      return undefined;
    }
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
