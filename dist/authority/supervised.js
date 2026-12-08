import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openLedgerDb } from "../ledger/open.js";
import { osProcessProbe } from "../jobs/queue.js";
import { ownCgroup } from "./os.js";
/**
 * Whether Orchid is supervising a project right now, read from a lock the daemon keeps in
 * `.orchid/supervisor.json` while it runs a supervisor there, with a second copy in the ledger
 * (`authority.supervisor`), so deleting the file alone does not make a shell the owner. While it
 * does, agents exist, and a shell without an agent's variables may be one of them that dropped
 * them, so owner authority comes from Discord alone (docs/guide/authority.md). The daemon checks
 * both every watch tick and writes back what was removed or changed (src/daemon.ts). With no
 * supervisor there are no agents, and the terminal is the owner's as before.
 */
export const LOCK_FILE = "supervisor.json";
/** The ledger key holding the lock's second copy. */
export const LOCK_SETTING = "authority.supervisor";
const lockPath = (orchidDir) => path.join(orchidDir, LOCK_FILE);
/** The lock this process would write. */
export function makeSupervisorLock(info, probe = osProcessProbe) {
    return { pid: process.pid, token: probe.startToken(process.pid) ?? null, discord: info.discord, at: new Date().toISOString(), cgroup: ownCgroup() ?? null };
}
const lockText = (lock) => JSON.stringify(lock, null, 2) + "\n";
/** The ledger has no kv table yet (one being created): the lock file is the only record. */
const noKv = (err) => /no such table: kv/.test(err.message);
/** The copy could not be read (the ledger busy past the wait, damaged, or from a newer Orchid). */
const UNREADABLE_COPY = Symbol("unreadable");
/**
 * Write or remove the copy. It opens the ledger through the shared opener (src/ledger/open.ts), so it
 * waits out another process's lock like every ledger write (#174). Only a ledger with no kv table
 * yet is skipped; any other failure is thrown, for the daemon's tick to log and retry.
 */
function writeLedgerCopy(orchidDir, lock) {
    const file = path.join(orchidDir, "orchid.db");
    if (!existsSync(file))
        return;
    const db = openLedgerDb(file);
    try {
        if (lock)
            db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(LOCK_SETTING, JSON.stringify(lock));
        else
            db.prepare("DELETE FROM kv WHERE key = ?").run(LOCK_SETTING);
    }
    catch (err) {
        if (!noKv(err))
            throw err;
    }
    finally {
        db.close();
    }
}
/** The copy, undefined when there is none, or UNREADABLE_COPY when it could not be read. */
function readLedgerCopy(orchidDir) {
    const file = path.join(orchidDir, "orchid.db");
    if (!existsSync(file))
        return undefined;
    try {
        const db = openLedgerDb(file);
        try {
            return db.prepare("SELECT value FROM kv WHERE key = ?").get(LOCK_SETTING)?.value;
        }
        finally {
            db.close();
        }
    }
    catch (err) {
        return noKv(err) ? undefined : UNREADABLE_COPY;
    }
}
export function writeSupervisorLock(orchidDir, info, probe = osProcessProbe) {
    mkdirSync(orchidDir, { recursive: true });
    const lock = "pid" in info ? info : makeSupervisorLock(info, probe);
    writeFileSync(lockPath(orchidDir), lockText(lock));
    writeLedgerCopy(orchidDir, lock);
    return lock;
}
/**
 * The daemon's tick: put the lock (file and ledger copy) back when it was removed or changed.
 * Returns what was found wrong, or undefined when both were as written.
 */
export function ensureSupervisorLock(orchidDir, lock) {
    const want = lockText(lock);
    let file;
    try {
        file = readFileSync(lockPath(orchidDir), "utf8");
    }
    catch {
        file = undefined;
    }
    const hasLedger = existsSync(path.join(orchidDir, "orchid.db"));
    const copy = hasLedger ? readLedgerCopy(orchidDir) : JSON.stringify(lock);
    const wrong = [
        file === undefined ? "the lock file was deleted" : file !== want ? "the lock file was changed" : "",
        copy === UNREADABLE_COPY ? "its ledger copy could not be read" : copy !== JSON.stringify(lock) ? (copy === undefined ? "its ledger copy was deleted" : "its ledger copy was changed") : "",
    ].filter(Boolean);
    if (!wrong.length)
        return undefined;
    writeSupervisorLock(orchidDir, lock);
    return wrong.join(" and ");
}
/** Remove the lock, when it is this process's. */
export function clearSupervisorLock(orchidDir) {
    try {
        const lock = JSON.parse(readFileSync(lockPath(orchidDir), "utf8"));
        if (lock.pid === process.pid)
            rmSync(lockPath(orchidDir), { force: true });
    }
    catch {
        // No lock, or not readable: nothing of ours to remove.
    }
    try {
        const text = readLedgerCopy(orchidDir);
        const copy = typeof text === "string" ? JSON.parse(text) : null;
        if (copy?.pid === process.pid)
            writeLedgerCopy(orchidDir, undefined);
    }
    catch {
        // Not ours.
    }
}
const UNREADABLE = { running: true, pid: 0, token: null, discord: false, at: "" };
function judge(text, probe) {
    try {
        const lock = JSON.parse(text);
        if (typeof lock.pid !== "number" || !probe.alive(lock.pid, lock.token))
            return { running: false };
        return { running: true, ...lock };
    }
    catch {
        // A lock Orchid cannot read is treated as a running supervisor: failing open would hand out owner power.
        return UNREADABLE;
    }
}
export function supervision(orchidDir, probe = osProcessProbe) {
    const file = lockPath(orchidDir);
    if (existsSync(file)) {
        let text;
        try {
            text = readFileSync(file, "utf8");
        }
        catch {
            return UNREADABLE;
        }
        const fromFile = judge(text, probe);
        if (fromFile.running)
            return fromFile;
    }
    // The file is gone or stale: the ledger copy still says whether a daemon runs.
    const copy = readLedgerCopy(orchidDir);
    // A copy Orchid cannot read fails closed, as an unreadable lock file does.
    if (copy === UNREADABLE_COPY)
        return UNREADABLE;
    return copy === undefined ? { running: false } : judge(copy, probe);
}
