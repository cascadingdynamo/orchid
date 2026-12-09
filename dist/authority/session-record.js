import { randomBytes } from "node:crypto";
import { SESSION_KEY_VAR, sessionKeyHash } from "./actor.js";
const keyOf = (session) => `session.record:${session}`;
/** Record a session the supervisor is starting, and return the key for its environment (SESSION_KEY_VAR). */
export function recordSession(store, rec) {
    const key = randomBytes(32).toString("hex");
    const value = { session: rec.session, role: rec.role, ...(rec.agent ? { agent: rec.agent } : {}), keyHash: sessionKeyHash(key) };
    store.setSetting(keyOf(rec.session), JSON.stringify(value));
    return key;
}
/** Forget a session's record once it has ended: its key proves nothing more. */
export function forgetSession(store, session) {
    store.setSetting(keyOf(session), undefined);
}
/** The record of `session`, or undefined. A record that does not parse is none (its key could prove nothing). */
export function sessionRecord(store, session) {
    const raw = store.getSetting(keyOf(session));
    if (!raw)
        return undefined;
    try {
        const r = JSON.parse(raw);
        if (r.session !== session || (r.role !== "orchestrator" && r.role !== "worker") || typeof r.keyHash !== "string")
            return undefined;
        return { session, role: r.role, keyHash: r.keyHash, ...(typeof r.agent === "string" ? { agent: r.agent } : {}) };
    }
    catch {
        return undefined;
    }
}
export { SESSION_KEY_VAR };
