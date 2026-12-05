import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
/** The owner, for code that acts for them (a Discord answer, the daemon running an owner action). */
export const OWNER = Object.freeze({ kind: "owner", id: "owner" });
/** The variables an agent session always carries. */
export const AGENT_MARKERS = ["ORCHID_ROLE", "ORCHID_SESSION_ID", "ORCHID_SUPERVISED"];
export function isAgentEnv(env) {
    return AGENT_MARKERS.some((k) => !!env[k]);
}
function real(p) {
    try {
        return realpathSync(p);
    }
    catch {
        return path.resolve(p);
    }
}
const same = (a, b) => real(a) === real(b);
function toplevel(cwd) {
    if (!existsSync(cwd))
        return undefined;
    try {
        return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
    }
    catch {
        return undefined;
    }
}
export function actor(env, where = {}) {
    if (!isAgentEnv(env))
        return { kind: "owner", id: env.ORCHID_ACTOR || "owner" };
    const session = env.ORCHID_SESSION_ID || undefined;
    const agents = where.agents?.() ?? [];
    const bySession = session ? agents.find((a) => a.role === "worker" && (a.session_id === session || a.id === session)) : undefined;
    const top = where.cwd && where.root ? toplevel(where.cwd) : undefined;
    const elsewhere = !!top && !!where.root && !same(top, where.root);
    const byPlace = elsewhere ? agents.find((a) => a.worktree_path && same(a.worktree_path, top)) : undefined;
    if (env.ORCHID_ROLE === "worker" || bySession || elsewhere) {
        const agent = bySession ?? byPlace;
        return { kind: "worker", id: agent?.id ?? (env.ORCHID_ACTOR || "worker"), session, agent: agent?.id };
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
