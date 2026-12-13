import { randomBytes } from "node:crypto";
import { SESSION_KEY_VAR, sessionKeyHash, type SessionRecord } from "./actor.js";

/**
 * The supervisor's record of each session it starts (docs/decisions/2026-12-09-identity-from-orchids-records.md):
 * who the session is, kept in the ledger, and a key only the session's own environment holds.
 * actor() names a process of that session (a hook, say) from this record when the process shows
 * the key, never from the role or ids in its environment. The ledger keeps only the key's hash,
 * since workers can read the ledger.
 */

/**
 * The ledger: its settings hold the records, and its sessions and agents say whether a recorded
 * session still runs.
 */
export interface RecordStore {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string | undefined): void;
  settingsWithPrefix(prefix: string): { key: string; value: string }[];
  getSession(id: string): { ended_at: string | null } | undefined;
  getAgent(id: string): { session_id: string | null; status: string } | undefined;
}

const PREFIX = "session.record:";
const keyOf = (session: string) => `${PREFIX}${session}`;

/** Record a session the supervisor is starting, and return the key for its environment (SESSION_KEY_VAR). */
export function recordSession(store: RecordStore, rec: Omit<SessionRecord, "keyHash">): string {
  const key = randomBytes(32).toString("hex");
  const value: SessionRecord = { session: rec.session, role: rec.role, ...(rec.agent ? { agent: rec.agent } : {}), keyHash: sessionKeyHash(key) };
  store.setSetting(keyOf(rec.session), JSON.stringify(value));
  return key;
}

/** Forget a session's record once it has ended: its key proves nothing more. */
export function forgetSession(store: Pick<RecordStore, "setSetting">, session: string): void {
  store.setSetting(keyOf(session), undefined);
}

/** Every record's session id and key hash, unparseable ones left out: what an earlier daemon's leftover session processes are known by (#661). */
export function recordedSessions(store: Pick<RecordStore, "settingsWithPrefix">): { session: string; keyHash: string }[] {
  return store.settingsWithPrefix(PREFIX).flatMap((r) => {
    try {
      const v = JSON.parse(r.value) as Partial<SessionRecord>;
      return typeof v.session === "string" && typeof v.keyHash === "string" ? [{ session: v.session, keyHash: v.keyHash }] : [];
    } catch {
      return [];
    }
  });
}

/**
 * Forget every record: the daemon does this as it starts, since no session of a previous daemon
 * still runs under it. Returns how many were forgotten.
 */
export function forgetAllSessions(store: Pick<RecordStore, "setSetting" | "settingsWithPrefix">): number {
  const all = store.settingsWithPrefix(PREFIX);
  for (const r of all) store.setSetting(r.key, undefined);
  return all.length;
}

/**
 * Whether the recorded session still runs, by the supervisor's own rows: the orchestrator's session
 * row has not ended; a worker's agent row still holds this session and is running. A record whose
 * session has ended authenticates no one, even if a teardown path missed forgetting it.
 */
function live(store: RecordStore, rec: SessionRecord): boolean {
  if (rec.role === "orchestrator") {
    const row = store.getSession(rec.session);
    return !!row && !row.ended_at;
  }
  const agent = rec.agent ? store.getAgent(rec.agent) : undefined;
  return !!agent && agent.session_id === rec.session && agent.status === "running";
}

/** Whether Orchid still has this session open: its record stands until Orchid forgets it, whatever its agent's row says. */
export function sessionOpen(store: Pick<RecordStore, "getSetting">, session: string): boolean {
  return store.getSetting(keyOf(session)) !== undefined;
}

/** The record of `session` while that session runs, or undefined. A record that does not parse is none (its key could prove nothing). */
export function sessionRecord(store: RecordStore, session: string): SessionRecord | undefined {
  const raw = store.getSetting(keyOf(session));
  if (!raw) return undefined;
  try {
    const r = JSON.parse(raw) as Partial<SessionRecord>;
    if (r.session !== session || (r.role !== "orchestrator" && r.role !== "worker") || typeof r.keyHash !== "string") return undefined;
    const rec: SessionRecord = { session, role: r.role, keyHash: r.keyHash, ...(typeof r.agent === "string" ? { agent: r.agent } : {}) };
    return live(store, rec) ? rec : undefined;
  } catch {
    return undefined;
  }
}

export { SESSION_KEY_VAR };
