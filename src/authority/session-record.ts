import { randomBytes } from "node:crypto";
import { SESSION_KEY_VAR, sessionKeyHash, type SessionRecord } from "./actor.js";

/**
 * The supervisor's record of each session it starts (docs/decisions/2026-12-09-identity-from-orchids-records.md):
 * who the session is, kept in the ledger, and a key only the session's own environment holds.
 * actor() names a process of that session (a hook, say) from this record when the process shows
 * the key, never from the role or ids in its environment. The ledger keeps only the key's hash,
 * since workers can read the ledger.
 */

/** The ledger's settings, which is all a record needs. */
export interface RecordStore {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string | undefined): void;
}

const keyOf = (session: string) => `session.record:${session}`;

/** Record a session the supervisor is starting, and return the key for its environment (SESSION_KEY_VAR). */
export function recordSession(store: RecordStore, rec: Omit<SessionRecord, "keyHash">): string {
  const key = randomBytes(32).toString("hex");
  const value: SessionRecord = { session: rec.session, role: rec.role, ...(rec.agent ? { agent: rec.agent } : {}), keyHash: sessionKeyHash(key) };
  store.setSetting(keyOf(rec.session), JSON.stringify(value));
  return key;
}

/** Forget a session's record once it has ended: its key proves nothing more. */
export function forgetSession(store: RecordStore, session: string): void {
  store.setSetting(keyOf(session), undefined);
}

/** The record of `session`, or undefined. A record that does not parse is none (its key could prove nothing). */
export function sessionRecord(store: RecordStore, session: string): SessionRecord | undefined {
  const raw = store.getSetting(keyOf(session));
  if (!raw) return undefined;
  try {
    const r = JSON.parse(raw) as Partial<SessionRecord>;
    if (r.session !== session || (r.role !== "orchestrator" && r.role !== "worker") || typeof r.keyHash !== "string") return undefined;
    return { session, role: r.role, keyHash: r.keyHash, ...(typeof r.agent === "string" ? { agent: r.agent } : {}) };
  } catch {
    return undefined;
  }
}

export { SESSION_KEY_VAR };
