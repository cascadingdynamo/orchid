import { execGit } from "../git/daemon-git.js";
import { isMainPlace } from "../git/admin.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { samePlace } from "./real-path.js";
import { fromGit } from "../git/reported-path.js";
/** Set by the CLI for itself while a supervisor runs (src/cli/app.ts): never inherited as power, only as its lack. */
export const UNCONFIRMED_VAR = "ORCHID_UNCONFIRMED";
/** The variable that carries a session's key (SessionRecord): set only in that session's environment. */
export const SESSION_KEY_VAR = "ORCHID_SESSION_KEY";
/** The variable that labels the owner's own commands ("owner (Discord)"); ignored for agents. */
export const OWNER_LABEL_VAR = "ORCHID_ACTOR";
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
    "selfcheck:", "closecheck:", "close_verify:", "plan:", "landing:", "land:", "spec:", "regression:", "finding-test:", "maintenance-poll:",
    "goal:", "purpose:", "followups:", "repro:", "heal:", "release:", "schedule:", "archive:", "skill-proposal:",
    "decision-merge:", "orchid-update:", "ratchet:", "gates:", "approval:", "owner-action:", "intent:", "piece:",
];
/** Names that are not an agent's to use: Orchid's own, and those the CLI records the owner under ("reviewer" up to v0.7.0). */
export const RESERVED_NAMES = Object.freeze(["supervisor", "owner", "orchid", "hook", "github", "daemon", "cli", "terminal", "reviewer"]);
/** The asker of the supervisor's own questions (a weekly usage limit, say). */
export const ORCHID_SUPERVISOR_ASKER = "supervisor";
/** The plain ids of the two agent roles: what an agent with no row of its own is called, never an agent row's id. */
export const ROLE_IDS = Object.freeze(["orchestrator", "worker"]);
/**
 * A tag folded to the form a reader sees: NFKC (fullwidth `：` becomes `:`, `ｈｅａｌ` becomes
 * `heal`) with format characters (zero-width spaces and joiners, \p{Cf}) removed, lower case.
 */
function folded(tag) {
    return tag.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().toLowerCase();
}
/**
 * Whether an id is Orchid's own: it has a `:` (every Orchid tag does), is a reserved name, or
 * starts with "owner", once folded (`heal：T7` with a fullwidth colon, or a zero-width space, is
 * the same id to a reader).
 */
export function isReservedTag(tag) {
    const t = folded(tag);
    return t.includes(":") || RESERVED_NAMES.includes(t) || t.startsWith("owner");
}
/** An agent's label as Discord and the dashboard show it: plain letters, digits, `.`, `_` and `-`, 1 to 64 of them (#318). */
export const AGENT_LABEL = /^[A-Za-z0-9._-]{1,64}$/;
/** Whether `id` may name an agent: a plain label that is not one of Orchid's own. */
export function isAgentLabel(id) {
    return AGENT_LABEL.test(id) && !isReservedTag(id);
}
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
/** The hash a SessionRecord keeps of a session's key. */
export function sessionKeyHash(key) {
    return createHash("sha256").update(key).digest("hex");
}
function keyMatches(key, hash) {
    if (!key || !/^[0-9a-f]{64}$/.test(hash))
        return false;
    const a = Buffer.from(sessionKeyHash(key), "hex");
    const b = Buffer.from(hash, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
}
/** A worker Orchid cannot name: the most an unknown agent process gets. */
const NAMELESS = Object.freeze({ kind: "worker", id: "worker" });
/**
 * A worker named by its agent row: the row's id when it is a plain label, else "worker" with the
 * refused id in `declined`. Matched on every row, reserved or not (#318): a legacy row "heal:T7"
 * still makes its caller a worker, never the orchestrator.
 */
function namedWorker(row, session, top, task) {
    if (!row)
        return { kind: "worker", id: "worker", ...(session ? { session } : {}), ...(task ? { task } : {}) };
    const ok = isAgentLabel(row.id) && !ROLE_IDS.includes(row.id);
    const placed = !!session && row.session_id === session && !!row.worktree_path && !!top && same(row.worktree_path, top);
    const rowTask = row.task_id ?? task;
    return {
        kind: "worker",
        id: ok ? row.id : "worker",
        ...(session ? { session } : {}),
        ...(ok ? { agent: row.id } : { declined: row.id }),
        ...(rowTask ? { task: rowTask } : {}),
        ...(placed ? { placed } : {}),
    };
}
/**
 * The caller a recorded session is: its socket's binding, or its supervisor record. Nothing the
 * caller says, except the orchestrator's `labelTask`: the task it names for itself (an `orchid run`
 * sets it for the commands inside), which grants nothing it could not name with --task.
 */
function recorded(id, where, labelTask) {
    if (id.role === "orchestrator") {
        const task = id.task ?? labelTask;
        return { kind: "orchestrator", id: "orchestrator", ...(id.session ? { session: id.session } : {}), ...(task ? { task } : {}) };
    }
    if (!id.agent && !id.session)
        return { ...NAMELESS, ...(id.task ? { task: id.task } : {}) };
    const rows = where.agents?.() ?? [];
    const row = id.agent ? rows.find((a) => a.id === id.agent) : rows.find((a) => a.session_id === id.session);
    const top = row?.worktree_path && where.cwd ? toplevel(where.cwd) : undefined;
    return namedWorker(row, id.session, top, id.task);
}
export function actor(src, where = {}) {
    // Through the daemon: the socket's session, whatever the call or its environment says.
    if (src.bound)
        return recorded(src.bound, where);
    const env = src.env;
    if (!isAgentEnv(env)) {
        if (env[UNCONFIRMED_VAR])
            return { kind: "unconfirmed", id: "terminal" };
        const label = env[OWNER_LABEL_VAR];
        const task = env.ORCHID_TASK_ID || undefined;
        return { kind: "owner", id: label && label.startsWith("owner") && label.length <= 64 ? label : "owner", ...(task ? { task } : {}) };
    }
    const session = env.ORCHID_SESSION_ID || undefined;
    // A process of a session the supervisor started: the record, proved by the session's own key.
    const record = session ? where.record?.(session) : undefined;
    if (record) {
        if (!keyMatches(env[SESSION_KEY_VAR], record.keyHash))
            return NAMELESS;
        return recorded({ role: record.role, session: record.session, agent: record.agent }, where, env.ORCHID_TASK_ID || undefined);
    }
    // A supervisor runs and has no record of this session: an agent process Orchid cannot name.
    // Orchid can't tell whether a supervisor runs (no project to ask, say a bogus ORCHID_ROOT), or
    // one runs and has no record of this session: an agent process Orchid cannot name. Fails closed.
    if (!where.supervised || where.supervised())
        return NAMELESS;
    // No supervisor: a plain Claude Code session's subagents, told apart only by the ledger and the place.
    const agents = where.agents?.() ?? [];
    const bySession = session ? agents.find((a) => a.role === "worker" && (a.session_id === session || a.id === session)) : undefined;
    const top = where.cwd && where.root ? toplevel(where.cwd) : undefined;
    // Only the main checkout (or the orchestrator's own place, src/git/admin.ts) is the orchestrator's;
    // anywhere else, a folder outside git or one that is gone included, is a worker's (#309).
    // Past the check above Orchid has looked for a supervisor and found none; a caller that gives no
    // place (a hook payload without one) is read as at the main checkout, as before.
    const atMain = !where.cwd || !where.root || (!!top && isMainPlace(top, where.root));
    const byPlace = !atMain && top ? agents.find((a) => a.worktree_path && same(a.worktree_path, top)) : undefined;
    // Only an agent that names the orchestrator is it: no role or an unknown one is a worker (#105).
    if (env.ORCHID_ROLE !== "orchestrator" || bySession || !atMain) {
        return namedWorker(bySession ?? byPlace, session, top, env.ORCHID_TASK_ID || undefined);
    }
    const task = env.ORCHID_TASK_ID || undefined;
    return { kind: "orchestrator", id: "orchestrator", ...(session ? { session } : {}), ...(task ? { task } : {}) };
}
/**
 * The caller of a CLI command: resolved once per command by runCli (`caller`, with the ledger, the
 * session records and the place), else from the environment and binding alone.
 */
export function callerOf(src) {
    return src.caller ? src.caller() : actor(src);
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
