import { createRequire } from "node:module";
import { vi } from "vitest";
import { onCleanup } from "../helpers.js";

/**
 * Staged contention for SQLite's write lock (#438), in this process, so a test does not depend on
 * how fast another process gets scheduled: whether another process commits within one busy timeout
 * is up to the machine, and a loaded CI runner can stall it for longer.
 *
 * Time is staged too. A busy attempt that "takes" `advanceMs` moves performance.now() on by exactly
 * that much, on a clock contend drives for the rest of the test, and sleeps not at all: a deadline
 * (waitingUntil, withLease's waitMs) then passes after a known number of attempts, however slow the
 * machine. With real sleeps, a slow runner's commits and scheduling ate into the deadline, so fewer
 * attempts fit than the test counted on (PR #443's CI, run 48439734829).
 */

const { DatabaseSync, StatementSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
type Driver = import("node:sqlite").DatabaseSync;
type DriverStatement = import("node:sqlite").StatementSync;

export interface Contention {
  /** How many attempts were answered "database is locked". */
  readonly busy: number;
  /** How many commits the other connection made meanwhile. */
  readonly commits: number;
}

/**
 * Stage another connection holding the write lock on `file`: the next `times` attempts outside a
 * transaction whose SQL matches `match` fail with SQLITE_BUSY, as SQLite's would once its busy wait
 * ran out. With `progress`, another connection commits a row before each failure (a busy holder);
 * without it, nothing commits (a stuck one). `commit` is the other connection's write (a row in a
 * table `t` by default). `before(sql)` runs, for real, the statements of an exec string that SQLite
 * would have run before the busy one. `advanceMs` makes each failure take that long on the driven
 * clock (see above). `errcode` is the failure's extended result code: 5 (SQLITE_BUSY) by default,
 * 517 for SQLITE_BUSY_SNAPSHOT.
 *
 * Undone after the test through test/helpers.ts's cleanups, which run before the test's folders
 * are removed: the other connection must be closed by then, or Windows will not delete the file.
 */
export function contend(
  file: string,
  options: { match: RegExp; times: number; progress: boolean; advanceMs?: number; errcode?: number; before?: (sql: string) => string | undefined; commit?: string },
): Contention {
  const other = new DatabaseSync(file);
  const state = { busy: 0, commits: 0, left: options.times };
  const errcode = options.errcode ?? 5;
  const fail = (): Error => {
    state.left--;
    state.busy++;
    if (options.advanceMs) clock.now += options.advanceMs;
    if (options.progress) {
      other.prepare(options.commit ?? "INSERT INTO t (v) VALUES ('other')").run();
      state.commits++;
    }
    return Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode, errstr: "database is locked" });
  };
  /** Whether this call is one the staged holder answers busy: on the test's connection, outside a transaction. */
  const staged = (db: Driver, sql: string) => db !== other && !db.isTransaction && state.left > 0 && options.match.test(sql);
  const owner = new WeakMap<DriverStatement, Driver>();
  const clock = { now: performance.now() };
  const nowSpy = options.advanceMs ? vi.spyOn(performance, "now").mockImplementation(() => clock.now) : undefined;
  const exec = DatabaseSync.prototype.exec;
  const prepare = DatabaseSync.prototype.prepare;
  const run = StatementSync.prototype.run;
  const all = StatementSync.prototype.all;
  const execSpy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: Driver, sql: string) {
    if (staged(this, sql)) {
      const ran = options.before?.(sql);
      if (ran !== undefined) exec.call(this, ran);
      throw fail();
    }
    return exec.call(this, sql);
  });
  // A statement does not name its connection, so prepare records it: the spies below then answer
  // busy only for the test's own connection outside a transaction, never the other one's commits.
  const prepareSpy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: Driver, ...p: unknown[]) {
    const stmt = (prepare as (...a: unknown[]) => DriverStatement).apply(this, p);
    owner.set(stmt, this);
    return stmt;
  } as never);
  // One prepared before contend (a connection's cached statement) has no recorded connection: it
  // is the test's, since the other connection is opened here, but whether that one is in a
  // transaction cannot be told, so it is answered busy as if not.
  const ofStatement = (stmt: DriverStatement) => {
    const db = owner.get(stmt);
    return db === undefined ? state.left > 0 && options.match.test(stmt.sourceSQL) : staged(db, stmt.sourceSQL);
  };
  const runSpy = vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (this: DriverStatement, ...p: unknown[]) {
    if (ofStatement(this)) throw fail();
    return (run as (...a: unknown[]) => ReturnType<typeof run>).apply(this, p);
  } as never);
  const allSpy = vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: DriverStatement, ...p: unknown[]) {
    if (ofStatement(this)) throw fail();
    return (all as (...a: unknown[]) => ReturnType<typeof all>).apply(this, p);
  } as never);
  onCleanup(() => {
    execSpy.mockRestore();
    prepareSpy.mockRestore();
    runSpy.mockRestore();
    allSpy.mockRestore();
    nowSpy?.mockRestore();
    other.close();
  });
  return state;
}
