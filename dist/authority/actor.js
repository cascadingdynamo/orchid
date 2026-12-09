import { execGit } from "../git/daemon-git.js";
import { isMainPlace } from "../git/admin.js";
import { existsSync } from "node:fs";
import { samePlace } from "./real-path.js";
import { fromGit } from "../git/reported-path.js";
/** Set by the CLI for itself while a supervisor runs (src/cli/app.ts): never inherited as power, only as its lack. */
export const UNCONFIRMED_VAR = "ORCHID_UNCONFIRMED";
/** The owner, for code that acts for them (a Discord answer, the daemon running an owner action). */
export const OWNER = Object.freeze({ kind: "owner", id: "owner" });
/** The variables an agent session always carries. */
export const AGENT_MARKERS = ["ORCHID_ROLE", "ORCHID_SESSION_ID", "ORCHID_SUPERVISED"];
/**
 * Identities that carry authority are Orchid's own: its question askers ("heal:T7", "approval:3",
 * "supervisor") that gates look up to find the owner's yes. They come only from Orchid's own call
 * sites, never from a caller's input (#317): actor() never gives a non-owner one, the ledger
 * registers no agent under one, and askerTag refuses one as a second layer (tags.ts).
 */
/** The prefixes of Orchid's own tags, for the docs and the refusals. Any id with a `:` is reserved. */
export const RESERVED_TAG_PREFIXES = [
    "selfcheck:", "closecheck:", "close_verify:", "plan:", "landing:", "land:", "spec:", "regression:", "maintenance-poll:",
    "goal:", "purpose:", "followups:", "repro:", "heal:", "release:", "schedule:", "archive:", "skill-proposal:",
    "decision-merge:", "orchid-update:", "ratchet:", "gates:", "approval:", "owner-action:", "intent:", "piece:",
];
/** Names that are not an agent's to use. */
export const RESERVED_NAMES = Object.freeze(["supervisor", "owner", "orchid", "hook", "github", "daemon"]);
/** Whether an id is Orchid's own: it has a `:` (every Orchid tag does), is a reserved name, or starts with "owner". */
export function isReservedTag(tag) {
    const t = tag.trim().toLowerCase();
    return t.includes(":") || RESERVED_NAMES.includes(t) || t.startsWith("owner");
}
/**
 * A non-owner's label: the one asked for unless it is reserved, else the role's plain default. A
 * fallback, not a refusal: a running agent whose every command failed would stop mid-task, and the
 * plain default carries no authority.
 */
const plainId = (label, role) => (label && !isReservedTag(label) ? label : role);
export function isAgentEnv(env) {
    return AGENT_MARKERS.some((k) => !!env[k]);
}
const same = samePlace;
function toplevel(cwd) {
    if (!existsSync(cwd))
        return undefined;
    try {
        return fromGit(execGit(["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()) || undefined;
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
    // An agent under a reserved id (registered before the ledger refused one) names no one.
    const agents = (where.agents?.() ?? []).filter((a) => !isReservedTag(a.id));
    const bySession = session ? agents.find((a) => a.role === "worker" && (a.session_id === session || a.id === session)) : undefined;
    const top = where.cwd && where.root ? toplevel(where.cwd) : undefined;
    // The orchestrator's own place counts as the main checkout (src/git/admin.ts).
    const elsewhere = !!top && !!where.root && !isMainPlace(top, where.root);
    const byPlace = elsewhere ? agents.find((a) => a.worktree_path && same(a.worktree_path, top)) : undefined;
    // Only an agent that names the orchestrator is it: no role or an unknown one is a worker (#105).
    if (env.ORCHID_ROLE !== "orchestrator" || bySession || elsewhere) {
        const agent = bySession ?? byPlace;
        const placed = !!bySession && !!top && bySession.session_id === session && !!bySession.worktree_path && same(bySession.worktree_path, top);
        return { kind: "worker", id: agent?.id ?? plainId(env.ORCHID_ACTOR, "worker"), session, agent: agent?.id, ...(placed ? { placed } : {}) };
    }
    return { kind: "orchestrator", id: plainId(env.ORCHID_ACTOR, "orchestrator"), session };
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
