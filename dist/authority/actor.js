import { execGit } from "../git/daemon-git.js";
import { isMainPlace } from "../git/admin.js";
import { existsSync } from "node:fs";
import { tryReal } from "./real-path.js";
/** Set by the CLI for itself while a supervisor runs (src/cli/app.ts): never inherited as power, only as its lack. */
export const UNCONFIRMED_VAR = "ORCHID_UNCONFIRMED";
/** The owner, for code that acts for them (a Discord answer, the daemon running an owner action). */
export const OWNER = Object.freeze({ kind: "owner", id: "owner" });
/** The variables an agent session always carries. */
export const AGENT_MARKERS = ["ORCHID_ROLE", "ORCHID_SESSION_ID", "ORCHID_SUPERVISED"];
export function isAgentEnv(env) {
    return AGENT_MARKERS.some((k) => !!env[k]);
}
/** Two paths that lead to the same place, links followed; one that cannot be resolved matches nothing. */
const same = (a, b) => {
    const x = tryReal(a);
    return x !== undefined && x === tryReal(b);
};
function toplevel(cwd) {
    if (!existsSync(cwd))
        return undefined;
    try {
        return execGit(["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
    }
    catch {
        return undefined;
    }
}
/** `cwd` is inside the checkout at `worktree` (links followed): where a call runs, for a check pinned to a place. */
export function runsIn(cwd, worktree) {
    const top = cwd ? toplevel(cwd) : undefined;
    return !!top && !!worktree && same(top, worktree);
}
export function actor(env, where = {}) {
    if (!isAgentEnv(env))
        return env[UNCONFIRMED_VAR] ? { kind: "unconfirmed", id: "terminal" } : { kind: "owner", id: env.ORCHID_ACTOR || "owner" };
    const session = env.ORCHID_SESSION_ID || undefined;
    const agents = where.agents?.() ?? [];
    const bySession = session ? agents.find((a) => a.role === "worker" && (a.session_id === session || a.id === session)) : undefined;
    const top = where.cwd && where.root ? toplevel(where.cwd) : undefined;
    // The orchestrator's own place counts as the main checkout (src/git/admin.ts).
    const elsewhere = !!top && !!where.root && !isMainPlace(top, where.root);
    const byPlace = elsewhere ? agents.find((a) => a.worktree_path && same(a.worktree_path, top)) : undefined;
    // Only an agent that names the orchestrator is it: no role or an unknown one is a worker (#105).
    if (env.ORCHID_ROLE !== "orchestrator" || bySession || elsewhere) {
        const agent = bySession ?? byPlace;
        const placed = !!bySession && !!top && bySession.session_id === session && !!bySession.worktree_path && same(bySession.worktree_path, top);
        return { kind: "worker", id: agent?.id ?? (env.ORCHID_ACTOR || "worker"), session, agent: agent?.id, ...(placed ? { placed } : {}) };
    }
    return { kind: "orchestrator", id: env.ORCHID_ACTOR || "orchestrator", session };
}
export const isOwner = (a) => a.kind === "owner";
/**
 * Who sent a Discord interaction: the owner when it is DISCORD_OWNER_ID, else nobody Orchid
 * obeys, refused by every owner-only check.
 */
export function discordActor(userId, ownerId) {
    return userId && userId === ownerId ? { kind: "owner", id: "owner (Discord)" } : { kind: "worker", id: `discord:${userId}` };
}
const quote = (v) => `'${v.replace(/'/g, "")}'`;
export function workerTag(ids) {
    return `export ORCHID_ROLE=worker ORCHID_SESSION_ID=${quote(ids.session)}${ids.agent ? ` ORCHID_AGENT_ID=${quote(ids.agent)}` : ""}\n`;
}
/** The command with the worker's identity in front; unchanged when it already has it. */
export function tagWorkerCommand(command, ids) {
    const tag = workerTag(ids);
    return command.startsWith(tag) || command.includes(tag) ? command : tag + command;
}
/** The command as the worker wrote it: Orchid's own tag taken off, for judging it. */
export function untagWorkerCommand(command, ids) {
    const tag = workerTag(ids);
    return command.startsWith(tag) ? command.slice(tag.length) : command;
}
