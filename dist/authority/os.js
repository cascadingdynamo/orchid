import { readFileSync } from "node:fs";
import { LINE_BREAK } from "../text/lines.js";
const read = (file) => {
    try {
        return readFileSync(file, "utf8");
    }
    catch {
        return undefined;
    }
};
export function parseCgroup(text) {
    if (!text)
        return undefined;
    const lines = text.split(LINE_BREAK).filter(Boolean);
    const v2 = lines.find((l) => l.startsWith("0::"));
    if (v2)
        return v2.slice(3);
    const sd = lines.find((l) => l.split(":")[1] === "name=systemd");
    return sd ? sd.split(":").slice(2).join(":") : undefined;
}
export const osProcessView = {
    linux: process.platform === "linux" && read("/proc/self/stat") !== undefined,
    self: () => process.pid,
    parent(pid) {
        const stat = read(`/proc/${pid}/stat`);
        if (!stat)
            return undefined;
        // The command name may hold spaces and parentheses: the fields start after the last ")".
        const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
        return Number.isFinite(ppid) && ppid > 0 ? ppid : undefined;
    },
    environ: (pid) => read(`/proc/${pid}/environ`)?.split("\0").filter(Boolean),
    cgroup: (pid) => parseCgroup(read(`/proc/${pid}/cgroup`)),
};
/** This process's cgroup, for the daemon to record in its lock. */
export function ownCgroup(view = osProcessView) {
    return view.linux ? view.cgroup(view.self()) : undefined;
}
/** A cgroup that belongs to one systemd unit (Orchid run as a service), not a shared terminal scope. */
export const isServiceCgroup = (cg) => !!cg && /\.service$/.test(cg) && !/\/user@\d+\.service$/.test(cg) && !/(^|\/)init\.scope$/.test(cg);
const AGENT_VAR = /^ORCHID_(ROLE|SESSION_ID|SUPERVISED)=./;
/**
 * Whether this process is an agent, by the OS; undefined off Linux. Only asked while a supervisor
 * is recorded for the project (`sup.running`).
 */
export function processVerdict(sup, view = osProcessView) {
    if (!view.linux || !sup.running)
        return undefined;
    const seen = new Set();
    for (let pid = view.parent(view.self()); pid && pid > 1 && !seen.has(pid) && seen.size < 128; pid = view.parent(pid)) {
        seen.add(pid);
        if (pid === sup.pid)
            return "agent";
        if (view.environ(pid)?.some((e) => AGENT_VAR.test(e)))
            return "agent";
    }
    const unit = sup.cgroup;
    if (isServiceCgroup(unit)) {
        const mine = view.cgroup(view.self());
        if (mine === undefined)
            return "agent";
        if (mine === unit || mine.startsWith(`${unit}/`))
            return "agent";
    }
    else if (view.cgroup(view.self()) === undefined) {
        return "agent";
    }
    return "outside";
}
