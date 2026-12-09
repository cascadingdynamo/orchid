import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

/**
 * Load node:sqlite without its one-time "SQLite is an experimental feature" warning, which
 * Node 22 prints to stderr on first load (24 and later do not). Every other warning still shows.
 */
function loadSqlite(): typeof import("node:sqlite") {
  const emit = process.emitWarning;
  process.emitWarning = function (this: NodeJS.Process, warning: string | Error, ...rest: unknown[]) {
    const text = typeof warning === "string" ? warning : warning.message;
    if (/SQLite is an experimental feature/.test(text)) return;
    return (emit as (...a: unknown[]) => void).call(this, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    return createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  } finally {
    process.emitWarning = emit;
  }
}

const { DatabaseSync } = loadSqlite();

/**
 * Orchid's one way to open SQLite. It wraps Node's built-in `node:sqlite`, so installing Orchid
 * never compiles or downloads a native module (better-sqlite3 needed a compiler whenever npm
 * ignored its prebuilt binaries, which `npm ci` always did). The surface is the small part of
 * better-sqlite3 that Orchid used: prepare, exec, close, pragma and nestable transactions.
 */
export interface Statement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

/**
 * How many prepared statements one database keeps. Orchid's SQL texts are a few hundred fixed
 * strings; the bound only matters for text built per call, and then the oldest goes first.
 */
const STATEMENT_CACHE = 256;

type Mode = "deferred" | "immediate" | "exclusive";

export type Transaction<A extends unknown[], T> = ((...args: A) => T) & {
  deferred: (...args: A) => T;
  immediate: (...args: A) => T;
  exclusive: (...args: A) => T;
};

/**
 * What a read-only open opens. With no `-wal` or `-shm` beside the file, nothing has it open and
 * all of it is in the file: it is opened immutable, so SQLite makes no side files (a read run as
 * another user, `sudo orchid doctor`, leaves none it owns). Otherwise the side files are already
 * there and a plain read-only open uses them, making nothing new.
 */
function readOnlyTarget(file: string): string | URL {
  if (file === ":memory:" || existsSync(`${file}-wal`) || existsSync(`${file}-shm`)) return file;
  const url = pathToFileURL(path.resolve(file));
  url.searchParams.set("immutable", "1");
  return url;
}

/** SQLite's "database is locked": SQLITE_BUSY or one of its extended codes. */
function isBusy(err: unknown): boolean {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  if (typeof code === "number") return (code & 0xff) === 5;
  return /database is locked/i.test(String((err as Error | null)?.message));
}

/** Transactions open in this process, across every Database (inWriteTransaction). */
let writeTransactions = 0;

/**
 * Whether this process holds a write transaction on any Orchid database now: code that must never
 * run under the write lock (a git read, src/ledger/stream-place.ts readPlace) checks it and refuses.
 *
 * Every transaction counts from its BEGIN, deferred ones too: a deferred one takes the write lock
 * at its first write, which the count cannot see coming (#379). `Database.transaction` is the only
 * way to open one; `exec` and `prepare` refuse a statement that opens one, and
 * test/db/raw-transactions.test.ts keeps BEGIN, COMMIT, ROLLBACK and SAVEPOINT out of every other
 * module.
 */
export function inWriteTransaction(): boolean {
  return writeTransactions > 0;
}

export default class Database {
  readonly raw: DatabaseSyncType;
  private savepoints = 0;
  /** Prepared statements by SQL text, oldest first (#248: preparing dominated per-row lookups). */
  private statements = new Map<string, Statement>();
  /** `PRAGMA data_version`: it changes when another connection commits (waitForLock). */
  private readonly version: ReturnType<DatabaseSyncType["prepare"]>;

  /**
   * `shared` is required, so a bare open is a type error (#174): every Orchid file is one several
   * processes open at once. Only the files listed in test/authority/supervised-ledger.test.ts may
   * construct this; a ledger is opened through `openLedgerDb` (src/ledger/open.ts).
   *
   * The busy timeout is set first, then WAL is turned on. Switching a file to WAL needs an exclusive
   * lock, and SQLite answers "database is locked" at once, without its busy wait, when two openers
   * each hold a read lock and want it; so the switch is retried until the timeout, as the busy wait
   * would have.
   *
   * `readOnly` opens the file so SQLite refuses every write, and leaves the journal mode as it is
   * (a diagnostic reads, never changes, the file: #332).
   */
  constructor(file: string, shared: { busyTimeoutMs: number; readOnly?: boolean }) {
    const { busyTimeoutMs, readOnly } = shared; // read before opening, so a bare open leaves no handle behind
    // A connection that does not wait answers "database is locked" the moment another process
    // writes (#438): every connection waits.
    if (!(Number.isInteger(busyTimeoutMs) && busyTimeoutMs > 0)) throw new Error(`busyTimeoutMs must be a positive whole number of milliseconds, not ${busyTimeoutMs}: a connection that does not wait fails whenever another process writes.`);
    this.raw = new DatabaseSync(readOnly ? readOnlyTarget(file) : file, { readOnly: readOnly === true });
    this.pragma(`busy_timeout = ${busyTimeoutMs}`);
    this.version = this.raw.prepare("PRAGMA data_version");
    if (readOnly) return;
    const deadline = Date.now() + busyTimeoutMs;
    for (;;) {
      try {
        this.pragma("journal_mode = WAL");
        break;
      } catch (err) {
        if (!/database is locked|busy/i.test((err as Error).message) || Date.now() >= deadline) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + Math.random() * 40);
      }
    }
  }

  /**
   * The statement for `sql`, prepared once per database and reused. A statement only runs to
   * completion (run, get, all; there is no iterate), so a reused one is never caught half-read.
   */
  prepare(sql: string): Statement {
    const hit = this.statements.get(sql);
    if (hit) {
      this.statements.delete(sql);
      this.statements.set(sql, hit);
      return hit;
    }
    const st = this.raw.prepare(sql);
    const out: Statement = {
      run: (...p) => this.outsideTransaction(() => st.run(...(p as never[])), true) as ReturnType<Statement["run"]>,
      get: (...p) => this.outsideTransaction(() => st.get(...(p as never[]))),
      all: (...p) => this.outsideTransaction(() => st.all(...(p as never[]))),
    };
    this.statements.set(sql, out);
    if (this.statements.size > STATEMENT_CACHE) this.statements.delete(this.statements.keys().next().value!);
    return out;
  }

  /** How many prepared statements are kept (for tests). */
  get cachedStatements(): number {
    return this.statements.size;
  }

  /** Run `sql`, one or more statements. Opening a transaction here is refused: use `transaction`. */
  exec(sql: string): void {
    this.outsideTransaction(() => this.raw.exec(sql), true);
  }

  /**
   * Run `work`, and refuse it if it left a transaction open that was not open before: one begun by
   * a raw BEGIN or SAVEPOINT would hold the write lock without inWriteTransaction knowing (#379).
   * The transaction is rolled back first, so the refusal leaves the database as it found it.
   *
   * `writes`: the work may write (run, exec), so outside a transaction it waits for the write lock
   * as long as other connections keep committing (waitForLock). `get` and `all` only read, and in
   * WAL a read never waits for a writer.
   */
  private outsideTransaction<T>(work: () => T, writes = false): T {
    const before = this.raw.isTransaction;
    const opened = () => {
      if (before || !this.raw.isTransaction) return false;
      try {
        this.raw.exec("ROLLBACK");
      } catch {
        /* the error thrown says what happened */
      }
      return true;
    };
    let out: T;
    try {
      out = writes && !before ? this.waitForLock(work) : work();
    } catch (err) {
      opened(); // a BEGIN, then a statement that failed: never leave it open
      throw err;
    }
    if (opened()) throw new Error("A transaction was opened outside Database.transaction(), so the write-transaction count would miss it. Wrap the work in db.transaction(...) instead.");
    return out;
  }

  /**
   * Run `attempt`, which takes the write lock outside any transaction (a BEGIN, or a statement that
   * writes on its own), and wait while other connections hold the lock and keep committing.
   *
   * SQLite's busy wait gives up after the busy timeout in total, even while the lock changes hands
   * the whole time. Its waiter only polls, sleeping up to 100 ms between tries, and a writer that
   * just committed takes the lock again for its next transaction at once, so a few busy processes can
   * keep one waiter out for longer than the timeout. That was #438: four `task add` processes on a
   * slow Windows runner, one starved past 5 s while the others took turns. So "database is locked"
   * is passed on only when no other connection committed during a whole busy timeout: the holder is
   * stuck, not busy. `PRAGMA data_version` changes exactly when another connection commits.
   */
  private waitForLock<T>(attempt: () => T): T {
    let seen = this.dataVersion();
    for (;;) {
      try {
        return attempt();
      } catch (err) {
        if (!isBusy(err) || this.raw.isTransaction) throw err;
        const now = this.dataVersion();
        if (now === undefined || now === seen) throw err;
        seen = now;
      }
    }
  }

  /** This connection's data version, or undefined when it cannot be read (then nothing counts as progress). */
  private dataVersion(): unknown {
    try {
      return Object.values(this.version.get() as Record<string, unknown>)[0];
    } catch {
      return undefined;
    }
  }

  close(): void {
    this.statements.clear();
    if (this.raw.isOpen) this.raw.close();
  }

  get open(): boolean {
    return this.raw.isOpen;
  }

  get inTransaction(): boolean {
    return this.raw.isTransaction;
  }

  /** Run `PRAGMA <source>`. With `simple`, return the first column of the first row. */
  pragma(source: string, options: { simple?: boolean } = {}): unknown {
    const rows = this.raw.prepare(`PRAGMA ${source}`).all() as Record<string, unknown>[];
    if (!options.simple) return rows;
    const first = rows[0];
    return first ? Object.values(first)[0] : undefined;
  }

  /**
   * Wrap `fn` so each call runs in one transaction: BEGIN IMMEDIATE by default on the outside,
   * a SAVEPOINT when already inside one, so transactions nest. A throw rolls back and rethrows.
   *
   * Immediate, because nearly every transaction reads, then writes (does the task exist? then
   * insert it). A deferred one takes the write lock only at its first write; if another process
   * wrote in between, SQLite cannot upgrade the stale read and answers "database is locked" at
   * once, with no busy wait (#317: parallel `task add`). Taking the lock at BEGIN waits out the
   * other writer instead (waitForLock: as long as the other writers keep committing). `.deferred`
   * stays for a caller that only reads, and refuses a write (#438).
   *
   * This is the one way to open a transaction (#379). Each one counts toward inWriteTransaction from
   * its BEGIN to its end, whatever the mode: a deferred one may write, and so take the write lock, at
   * any point inside.
   */
  transaction<A extends unknown[], T>(fn: (...args: A) => T): Transaction<A, T> {
    const run = (mode: Mode) => (...args: A): T => {
      if (this.raw.isTransaction) {
        const name = `orchid_sp_${++this.savepoints}`;
        this.raw.exec(`SAVEPOINT ${name}`);
        try {
          const out = fn(...args);
          this.raw.exec(`RELEASE ${name}`);
          return out;
        } catch (err) {
          // SQLite may already have rolled back the whole transaction (SQLITE_FULL, an
          // interrupt); then the savepoint is gone. Keep the original error either way.
          if (this.raw.isTransaction) {
            try {
              this.raw.exec(`ROLLBACK TO ${name}`);
              this.raw.exec(`RELEASE ${name}`);
            } catch {
              /* the outer transaction's rollback cleans up */
            }
          }
          throw err;
        } finally {
          this.savepoints--;
        }
      }
      this.waitForLock(() => this.raw.exec(`BEGIN ${mode.toUpperCase()}`));
      writeTransactions++;
      // A deferred transaction takes the write lock only at its first write, and when another
      // connection committed since it began reading, SQLite cannot wait there: it answers "database
      // is locked" at once (#438). So a deferred transaction may only read: a write in it is refused
      // every time, not only under contention.
      if (mode === "deferred") this.raw.exec("PRAGMA query_only = ON");
      try {
        const out = fn(...args);
        this.raw.exec("COMMIT");
        return out;
      } catch (err) {
        if (this.raw.isTransaction) {
          try {
            this.raw.exec("ROLLBACK");
          } catch {
            /* keep the original error */
          }
        }
        throw err;
      } finally {
        writeTransactions--;
        if (mode === "deferred") this.raw.exec("PRAGMA query_only = OFF");
      }
    };
    return Object.assign(run("immediate"), {
      deferred: run("deferred"),
      immediate: run("immediate"),
      exclusive: run("exclusive"),
    });
  }
}
