import { DatabaseSync } from "node:sqlite";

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
  iterate(...params: unknown[]): IterableIterator<unknown>;
}

type Mode = "deferred" | "immediate" | "exclusive";

export type Transaction<A extends unknown[], T> = ((...args: A) => T) & {
  deferred: (...args: A) => T;
  immediate: (...args: A) => T;
  exclusive: (...args: A) => T;
};

export default class Database {
  readonly raw: DatabaseSync;
  private savepoints = 0;

  constructor(file: string) {
    this.raw = new DatabaseSync(file);
  }

  prepare(sql: string): Statement {
    return this.raw.prepare(sql) as unknown as Statement;
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  close(): void {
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
   * Wrap `fn` so each call runs in one transaction: BEGIN (DEFERRED by default) on the outside,
   * a SAVEPOINT when already inside one, so transactions nest. A throw rolls back and rethrows.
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
          this.raw.exec(`ROLLBACK TO ${name}`);
          this.raw.exec(`RELEASE ${name}`);
          throw err;
        } finally {
          this.savepoints--;
        }
      }
      this.raw.exec(`BEGIN ${mode.toUpperCase()}`);
      try {
        const out = fn(...args);
        this.raw.exec("COMMIT");
        return out;
      } catch (err) {
        if (this.raw.isTransaction) this.raw.exec("ROLLBACK");
        throw err;
      }
    };
    return Object.assign(run("deferred"), {
      deferred: run("deferred"),
      immediate: run("immediate"),
      exclusive: run("exclusive"),
    });
  }
}
