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

/**
 * How many busy timeouts in a row a write waits while other connections keep committing, before it
 * gives up (#438). Relative to the timeout, so a stuck holder and a writer that never lets go are
 * both reported in time proportionate to the connection's own patience.
 */
export const LOCK_WAIT_WINDOWS = 10;

/** When set, the time (performance.now()) past which waitForLock stops waiting (waitingUntil). */
let lockDeadline: number | undefined;

/**
 * Run `fn` so that no write lock wait inside it goes on past `deadline` (a performance.now() time):
 * a caller with its own limit, such as withLease's wait (src/ledger/lease.ts), gets
 * "database is locked" back by then, give or take one busy timeout, instead of after up to
 * LOCK_WAIT_WINDOWS of them.
 */
export function waitingUntil<T>(deadline: number, fn: () => T): T {
  const outer = lockDeadline;
  lockDeadline = outer === undefined ? deadline : Math.min(outer, deadline);
  try {
    return fn();
  } finally {
    lockDeadline = outer;
  }
}

/** The kind of SQL text, read without running it (see sqlShape). */
export interface SqlShape {
  /** How many statements it holds. */
  statements: number;
  /** Whether every statement only reads: SELECT, VALUES, EXPLAIN, WITH ... SELECT, or a PRAGMA read. */
  reads: boolean;
  /** Whether a statement controls a transaction (BEGIN, COMMIT, END, ROLLBACK, SAVEPOINT, RELEASE). */
  transactionControl: boolean;
}

/** PRAGMAs that, with no argument, only read. Any other runs through Database.pragma, which waits. */
const READ_PRAGMAS = new Set(["USER_VERSION", "SCHEMA_VERSION", "DATA_VERSION", "APPLICATION_ID", "JOURNAL_MODE", "FOREIGN_KEYS", "BUSY_TIMEOUT", "QUERY_ONLY", "PAGE_COUNT", "PAGE_SIZE", "FREELIST_COUNT", "COMPILE_OPTIONS", "DATABASE_LIST", "TABLE_LIST", "SYNCHRONOUS", "INTEGRITY_CHECK", "QUICK_CHECK", "FOREIGN_KEY_CHECK"]);
/** PRAGMAs that take an argument in parentheses and still only read. */
const READ_PRAGMAS_WITH_ARGUMENT = new Set(["TABLE_INFO", "TABLE_XINFO", "INDEX_LIST", "INDEX_INFO", "INDEX_XINFO", "FOREIGN_KEY_LIST", "FOREIGN_KEY_CHECK", "INTEGRITY_CHECK", "QUICK_CHECK"]);
const TRANSACTION_CONTROL = new Set(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"]);
const MAIN_VERBS = new Set(["SELECT", "VALUES", "INSERT", "UPDATE", "DELETE", "REPLACE"]);

/**
 * Split `sql` into statements of top-level tokens: words upper-cased, and the punctuation that
 * matters here ("(", ")", "="). Strings, quoted names and comments are skipped. A trigger body's
 * inner statements count as statements of their own, which only errs towards "several statements".
 */
function sqlStatements(sql: string): { word: string; depth: number }[][] {
  const out: { word: string; depth: number }[][] = [[]];
  let depth = 0;
  for (let i = 0; i < sql.length; ) {
    const c = sql[i]!;
    if (c === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end + 1;
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
    } else if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let j = i + 1;
      for (;;) {
        const k = sql.indexOf(close, j);
        if (k < 0) {
          j = sql.length;
          break;
        }
        if (close !== "]" && sql[k + 1] === close) j = k + 2;
        else {
          j = k + 1;
          break;
        }
      }
      out.at(-1)!.push({ word: "?", depth });
      i = j;
    } else if (c === ";") {
      if (out.at(-1)!.length) out.push([]);
      depth = 0;
      i++;
    } else if (c === "(" || c === ")" || c === "=") {
      if (c === ")") depth = Math.max(0, depth - 1);
      out.at(-1)!.push({ word: c, depth });
      if (c === "(") depth++;
      i++;
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j]!)) j++;
      out.at(-1)!.push({ word: sql.slice(i, j).toUpperCase(), depth });
      i = j;
    } else i++;
  }
  return out.filter((st) => st.length > 0);
}

/** Whether one statement only reads. */
function readsOnly(st: { word: string; depth: number }[]): boolean {
  // A RETURNING belongs to an INSERT, UPDATE, DELETE or REPLACE, so it is a write by its verb.
  const first = st[0]!.word;
  if (first === "SELECT" || first === "VALUES" || first === "EXPLAIN") return true;
  if (first === "WITH") {
    const verb = st.find((t, i) => i > 0 && t.depth === 0 && MAIN_VERBS.has(t.word))?.word;
    return verb === "SELECT" || verb === "VALUES";
  }
  if (first === "PRAGMA") {
    if (st.some((t) => t.word === "=")) return false;
    const open = st.findIndex((t) => t.word === "(");
    // PRAGMA [schema.]name or PRAGMA [schema.]name(argument): the name is the last word before any
    // parenthesis. Some argument-less PRAGMAs act (wal_checkpoint, optimize), so only known reads pass.
    const name = (open < 0 ? st.at(-1) : st[open - 1])?.word ?? "";
    return open < 0 ? READ_PRAGMAS.has(name) : READ_PRAGMAS_WITH_ARGUMENT.has(name);
  }
  return false;
}

/**
 * What `sql` is, read without running it: how many statements, whether they only read, and whether
 * one controls a transaction. Database uses it to refuse a write through get/all (which do not wait
 * for the write lock) and to run several statements in one waited transaction (#438).
 */
export function sqlShape(sql: string): SqlShape {
  const sts = sqlStatements(sql);
  return {
    statements: sts.length,
    reads: sts.length > 0 && sts.every(readsOnly),
    transactionControl: sts.some((st) => TRANSACTION_CONTROL.has(st[0]!.word)),
  };
}

const OPENS_TRANSACTION = "A transaction was opened outside Database.transaction(), so the write-transaction count would miss it. Wrap the work in db.transaction(...) instead.";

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
  /**
   * The driver. Private, so the compiler keeps every other module on the methods below, which wait
   * for the write lock and count transactions (#438, #379).
   */
  readonly #raw: DatabaseSyncType;
  private savepoints = 0;
  /** Per open transaction level (the outer one, then each savepoint), what runs once it commits (afterCommit). */
  private committed: (() => void)[][] = [];
  /** Prepared statements by SQL text, oldest first (#248: preparing dominated per-row lookups). */
  private statements = new Map<string, Statement>();
  /** `PRAGMA data_version`: it changes when another connection commits (waitForLock). */
  private readonly version: ReturnType<DatabaseSyncType["prepare"]>;
  /** The connection's busy timeout: one window of waitForLock. */
  private readonly busyTimeoutMs: number;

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
    this.#raw = new DatabaseSync(readOnly ? readOnlyTarget(file) : file, { readOnly: readOnly === true });
    this.#raw.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    this.busyTimeoutMs = busyTimeoutMs;
    this.version = this.#raw.prepare("PRAGMA data_version");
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
    const st = this.#raw.prepare(sql);
    const shape = sqlShape(sql);
    // get and all do not wait for the write lock (in WAL a read never needs it), so they only read:
    // a statement that writes, a RETURNING among them, goes through run, which waits (#438).
    const read = () => {
      if (shape.transactionControl && !this.#raw.isTransaction) throw new Error(OPENS_TRANSACTION);
      if (!shape.reads) throw new Error(`get() and all() only read, and do not wait for another process's write lock; run this statement with run() instead (#438): ${sql.trim().slice(0, 80)}`);
    };
    const out: Statement = {
      run: (...p) => this.outsideTransaction(() => st.run(...(p as never[])), true) as ReturnType<Statement["run"]>,
      get: (...p) => (read(), this.outsideTransaction(() => st.get(...(p as never[])))),
      all: (...p) => (read(), this.outsideTransaction(() => st.all(...(p as never[])))),
    };
    this.statements.set(sql, out);
    if (this.statements.size > STATEMENT_CACHE) this.statements.delete(this.statements.keys().next().value!);
    return out;
  }

  /** How many prepared statements are kept (for tests). */
  get cachedStatements(): number {
    return this.statements.size;
  }

  /**
   * Run `sql`, one or more statements. Opening a transaction here is refused: use `transaction`.
   *
   * Outside a transaction, several statements run in one transaction of their own, whose BEGIN
   * waits for the write lock. Run one by one, each would commit on its own, and a wait that retried
   * the text after the first had committed would run it twice (#438).
   */
  exec(sql: string): void {
    if (this.#raw.isTransaction) return this.outsideTransaction(() => this.#raw.exec(sql));
    const shape = sqlShape(sql);
    if (shape.statements > 1) {
      if (shape.transactionControl) throw new Error(OPENS_TRANSACTION);
      this.transaction(() => this.#raw.exec(sql))();
      return;
    }
    this.outsideTransaction(() => this.#raw.exec(sql), true);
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
    const before = this.#raw.isTransaction;
    const opened = () => {
      if (before || !this.#raw.isTransaction) return false;
      try {
        this.#raw.exec("ROLLBACK");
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
    if (opened()) throw new Error(OPENS_TRANSACTION);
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
   *
   * `attempt` must be one statement (a BEGIN, one prepared statement, one exec'd statement, one
   * PRAGMA): a BUSY one changed nothing, so running it again is safe. exec runs several statements
   * in a transaction instead.
   *
   * Two limits stop the wait though others keep committing: LOCK_WAIT_WINDOWS busy timeouts in a
   * row, and a caller's deadline (waitingUntil).
   */
  private waitForLock<T>(attempt: () => T): T {
    let seen = this.dataVersion();
    for (let windows = 1; ; windows++) {
      try {
        return attempt();
      } catch (err) {
        if (!isBusy(err) || this.#raw.isTransaction) throw err;
        const now = this.dataVersion();
        if (now === undefined || now === seen) throw err;
        if (lockDeadline !== undefined && performance.now() >= lockDeadline) throw err;
        if (windows >= LOCK_WAIT_WINDOWS) {
          throw Object.assign(
            new Error(`database is locked: waited ${windows} busy timeouts (${windows * this.busyTimeoutMs} ms) for the write lock while other connections kept committing, and never got it (#438)`, { cause: err }),
            { errcode: (err as { errcode?: unknown }).errcode, code: (err as { code?: unknown }).code },
          );
        }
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
    if (this.#raw.isOpen) this.#raw.close();
  }

  get open(): boolean {
    return this.#raw.isOpen;
  }

  get inTransaction(): boolean {
    return this.#raw.isTransaction;
  }

  /**
   * Run `fn` once what is being written now is committed: at once outside a transaction, else when
   * the outermost transaction commits. A rollback (of the whole transaction, or of the savepoint
   * `fn` was registered in) drops it. For what this process records in memory about its own writes
   * (the owner writes noted for the daemon's watch, src/authority/applied.ts): a note for a write
   * that was rolled back would let someone else's write to the same key pass as this process's.
   */
  afterCommit(fn: () => void): void {
    const level = this.#raw.isTransaction ? this.committed.at(-1) : undefined;
    if (level) level.push(fn);
    else fn();
  }

  /** Run `PRAGMA <source>`. With `simple`, return the first column of the first row. */
  pragma(source: string, options: { simple?: boolean } = {}): unknown {
    // One statement; outside a transaction it waits for the lock as a write does (user_version = N).
    const run = () => this.#raw.prepare(`PRAGMA ${source}`).all() as Record<string, unknown>[];
    const rows = this.#raw.isTransaction ? run() : this.waitForLock(run);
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
      if (this.#raw.isTransaction) {
        const name = `orchid_sp_${++this.savepoints}`;
        this.#raw.exec(`SAVEPOINT ${name}`);
        this.committed.push([]);
        try {
          const out = fn(...args);
          this.#raw.exec(`RELEASE ${name}`);
          // Released into the enclosing level: it runs when that commits, or goes if that rolls back.
          const mine = this.committed.pop()!;
          this.committed.at(-1)?.push(...mine);
          return out;
        } catch (err) {
          this.committed.pop();
          // SQLite may already have rolled back the whole transaction (SQLITE_FULL, an
          // interrupt); then the savepoint is gone. Keep the original error either way.
          if (this.#raw.isTransaction) {
            try {
              this.#raw.exec(`ROLLBACK TO ${name}`);
              this.#raw.exec(`RELEASE ${name}`);
            } catch {
              /* the outer transaction's rollback cleans up */
            }
          }
          throw err;
        } finally {
          this.savepoints--;
        }
      }
      this.waitForLock(() => this.#raw.exec(`BEGIN ${mode.toUpperCase()}`));
      writeTransactions++;
      // A deferred transaction takes the write lock only at its first write, and when another
      // connection committed since it began reading, SQLite cannot wait there: it answers "database
      // is locked" at once (#438). So a deferred transaction may only read: a write in it is refused
      // every time, not only under contention.
      this.committed = [[]];
      let after: (() => void)[] = [];
      let out: T;
      try {
        if (mode === "deferred") this.#raw.exec("PRAGMA query_only = ON");
        out = fn(...args);
        this.#raw.exec("COMMIT");
        after = this.committed[0] ?? [];
      } catch (err) {
        if (this.#raw.isTransaction) {
          try {
            this.#raw.exec("ROLLBACK");
          } catch {
            /* keep the original error */
          }
        }
        throw err;
      } finally {
        this.committed = [];
        writeTransactions--;
        if (mode === "deferred") this.#raw.exec("PRAGMA query_only = OFF");
      }
      for (const fn of after) fn();
      return out;
    };
    return Object.assign(run("immediate"), {
      deferred: run("deferred"),
      immediate: run("immediate"),
      exclusive: run("exclusive"),
    });
  }
}
