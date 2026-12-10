import Database from "../db/sqlite.js";
import { SCHEMA_VERSION, schemaVersionOf } from "./schema.js";

/** Whether this process holds a ledger write transaction now (src/db/sqlite.ts): git never runs under one. */
export { inWriteTransaction, waitingUntil } from "../db/sqlite.js";

/** How long a ledger write or read waits for another process's lock before failing. */
export const LEDGER_BUSY_MS = 5000;

/**
 * Orchid's one way to open a ledger file, for the Ledger and for anything that reads or writes the
 * file directly (the supervisor lock's copy, src/authority/supervised.ts): the shared options (busy
 * timeout, WAL), foreign keys on, and a ledger written by a newer Orchid refused. Migrating is the
 * Ledger's job, not the opener's: a side reader never changes the schema. On a refusal no handle is
 * left open (#178).
 */
export function openLedgerDb(file: string, options: { readOnly?: boolean } = {}): Database {
  const db = new Database(file, { busyTimeoutMs: LEDGER_BUSY_MS, readOnly: options.readOnly });
  try {
    db.pragma("foreign_keys = ON");
    assertNotNewer(db);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/**
 * A ledger file's schema version, read-only and without refusing a newer one: the one side read
 * that must see past this Orchid's own schema (a rollback's floor, src/update/schema-guard.ts).
 */
export function ledgerFileVersion(file: string): number {
  const db = new Database(file, { busyTimeoutMs: LEDGER_BUSY_MS, readOnly: true });
  try {
    return schemaVersionOf(db);
  } finally {
    db.close();
  }
}

/** Refuse a ledger whose schema is newer than this Orchid knows. */
export function assertNotNewer(db: Database): void {
  const current = schemaVersionOf(db);
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Ledger schema version ${current} is newer than this Orchid (${SCHEMA_VERSION}). Upgrade Orchid, or run \`orchid update\`; if an update was just rolled back, restore the ledger from .orchid/backups/.`,
    );
  }
}
