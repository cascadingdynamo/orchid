import { readFileSync } from "node:fs";
import type { Supervision } from "./supervised.js";
import { LINE_BREAK } from "../text/lines.js";

/**
 * Whether the calling process is one of Orchid's agents, asked of the operating system rather
 * than of the environment or the lock (both of which an agent can drop or delete). On Linux:
 *
 * - its process tree: an ancestor is the daemon, or an ancestor was started with an agent's
 *   variables (a process's starting environment in /proc cannot be changed from outside it);
 * - its cgroup: the daemon records its own at start, and when that is a systemd unit (Orchid run
 *   as a service), every process inside the unit is an agent or the daemon. The owner's terminal is
 *   outside it. An unreadable cgroup while a supervisor is recorded counts as an agent.
 *
 * Elsewhere (Windows, macOS, no /proc) it says nothing and the lock and environment decide.
 * Limits: an agent can leave the unit's cgroup through systemd itself (`systemd-run --user`) and
 * leave the tree by double-forking; what it then does as the owner is caught by the daemon's
 * watch over owner actions (watch.ts), not here. Same-user isolation is an OS sandbox (#80).
 */

export type ProcessVerdict = "agent" | "outside";

/** What Orchid reads about processes: /proc on Linux, a fake in tests. */
export interface ProcessView {
  linux: boolean;
  self(): number;
  parent(pid: number): number | undefined;
  /** The process's starting environment, as `KEY=value` entries; undefined when unreadable. */
  environ(pid: number): string[] | undefined;
  /** The process's cgroup v2 path (or the systemd hierarchy's on v1); undefined when unreadable. */
  cgroup(pid: number): string | undefined;
}

const read = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

export function parseCgroup(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const lines = text.split(LINE_BREAK).filter(Boolean);
  const v2 = lines.find((l) => l.startsWith("0::"));
  if (v2) return v2.slice(3);
  const sd = lines.find((l) => l.split(":")[1] === "name=systemd");
  return sd ? sd.split(":").slice(2).join(":") : undefined;
}

export const osProcessView: ProcessView = {
  linux: process.platform === "linux" && read("/proc/self/stat") !== undefined,
  self: () => process.pid,
  parent(pid) {
    const stat = read(`/proc/${pid}/stat`);
    if (!stat) return undefined;
    // The command name may hold spaces and parentheses: the fields start after the last ")".
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return Number.isFinite(ppid) && ppid > 0 ? ppid : undefined;
  },
  environ: (pid) => read(`/proc/${pid}/environ`)?.split("\0").filter(Boolean),
  cgroup: (pid) => parseCgroup(read(`/proc/${pid}/cgroup`)),
};

/** This process's cgroup, for the daemon to record in its lock. */
export function ownCgroup(view: ProcessView = osProcessView): string | undefined {
  return view.linux ? view.cgroup(view.self()) : undefined;
}

/** A cgroup that belongs to one systemd unit (Orchid run as a service), not a shared terminal scope. */
export const isServiceCgroup = (cg: string | null | undefined): cg is string => !!cg && /\.service$/.test(cg) && !/\/user@\d+\.service$/.test(cg) && !/(^|\/)init\.scope$/.test(cg);

const AGENT_VAR = /^ORCHID_(ROLE|SESSION_ID|SUPERVISED)=./;

/**
 * Whether this process is an agent, by the OS; undefined off Linux. Only asked while a supervisor
 * is recorded for the project (`sup.running`).
 */
export function processVerdict(sup: Supervision, view: ProcessView = osProcessView): ProcessVerdict | undefined {
  if (!view.linux || !sup.running) return undefined;
  const seen = new Set<number>();
  for (let pid = view.parent(view.self()); pid && pid > 1 && !seen.has(pid) && seen.size < 128; pid = view.parent(pid)) {
    seen.add(pid);
    if (pid === sup.pid) return "agent";
    if (view.environ(pid)?.some((e) => AGENT_VAR.test(e))) return "agent";
  }
  const unit = sup.cgroup;
  if (isServiceCgroup(unit)) {
    const mine = view.cgroup(view.self());
    if (mine === undefined) return "agent";
    if (mine === unit || mine.startsWith(`${unit}/`)) return "agent";
  } else if (view.cgroup(view.self()) === undefined) {
    return "agent";
  }
  return "outside";
}
