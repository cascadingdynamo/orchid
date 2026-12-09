import { createRequire } from "node:module";
import { afterEach, vi } from "vitest";

/**
 * Staged contention for SQLite's write lock (#438), in this process, so a test does not depend on
 * how fast another process gets scheduled: whether another process commits within one busy timeout
 * is up to the machine, and a loaded CI runner can stall it for longer.
 */

const { DatabaseSync, StatementSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
type Driver = import("node:sqlite").DatabaseSync;
type DriverStatement = import("node:sqlite").StatementSync;

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export interface Contention {
  /** How many attempts were answered "database is locked". */
  readonly busy: number;
  /** How many commits the other connection made meanwhile. */
  readonly commits: number;
}

const restores: (() => void)[] = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
});

/**
 * Stage another connection holding the write lock on `file`: the next `times` attempts outside a
 * transaction whose SQL matches `match` fail with SQLITE_BUSY, as SQLite's would once its busy wait
 * ran out. With `progress`, another connection commits a row before each failure (a busy holder);
 * without it, nothing commits (a stuck one). `commit` is the other connection's write (a row in a
 * table `t` by default). `before(sql)` runs, for real, the statements of an exec
 * string that SQLite would have run before the busy one. `delayMs` makes each failure take that long.
 */
export function contend(
  file: string,
  options: { match: RegExp; times: number; progress: boolean; delayMs?: number; before?: (sql: string) => string | undefined; commit?: string },
): Contention {
  const other = new DatabaseSync(file);
  const state = { busy: 0, commits: 0, left: options.times };
  const fail = (): Error => {
    state.left--;
    state.busy++;
    if (options.delayMs) sleep(options.delayMs);
    if (options.progress) {
      other.prepare(options.commit ?? "INSERT INTO t (v) VALUES ('other')").run();
      state.commits++;
    }
    return Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5, errstr: "database is locked" });
  };
  const exec = DatabaseSync.prototype.exec;
  const run = StatementSync.prototype.run;
  const all = StatementSync.prototype.all;
  const execSpy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: Driver, sql: string) {
    if (this !== other && !this.isTransaction && state.left > 0 && options.match.test(sql)) {
      const ran = options.before?.(sql);
      if (ran !== undefined) exec.call(this, ran);
      throw fail();
    }
    return exec.call(this, sql);
  });
  const runSpy = vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (this: DriverStatement, ...p: unknown[]) {
    if (state.left > 0 && options.match.test(this.sourceSQL)) throw fail();
    return (run as (...a: unknown[]) => ReturnType<typeof run>).apply(this, p);
  } as never);
  const allSpy = vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: DriverStatement, ...p: unknown[]) {
    if (state.left > 0 && options.match.test(this.sourceSQL)) throw fail();
    return (all as (...a: unknown[]) => ReturnType<typeof all>).apply(this, p);
  } as never);
  restores.push(() => {
    execSpy.mockRestore();
    runSpy.mockRestore();
    allSpy.mockRestore();
    other.close();
  });
  return state;
}

