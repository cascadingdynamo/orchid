import { createRequire } from "node:module";
/**
 * Load node:sqlite without its one-time "SQLite is an experimental feature" warning, which
 * Node 22 prints to stderr on first load (24 and later do not). Every other warning still shows.
 */
function loadSqlite() {
    const emit = process.emitWarning;
    process.emitWarning = function (warning, ...rest) {
        const text = typeof warning === "string" ? warning : warning.message;
        if (/SQLite is an experimental feature/.test(text))
            return;
        return emit.call(this, warning, ...rest);
    };
    try {
        return createRequire(import.meta.url)("node:sqlite");
    }
    finally {
        process.emitWarning = emit;
    }
}
const { DatabaseSync } = loadSqlite();
export default class Database {
    raw;
    savepoints = 0;
    constructor(file) {
        this.raw = new DatabaseSync(file);
    }
    prepare(sql) {
        return this.raw.prepare(sql);
    }
    exec(sql) {
        this.raw.exec(sql);
    }
    close() {
        if (this.raw.isOpen)
            this.raw.close();
    }
    get open() {
        return this.raw.isOpen;
    }
    get inTransaction() {
        return this.raw.isTransaction;
    }
    /** Run `PRAGMA <source>`. With `simple`, return the first column of the first row. */
    pragma(source, options = {}) {
        const rows = this.raw.prepare(`PRAGMA ${source}`).all();
        if (!options.simple)
            return rows;
        const first = rows[0];
        return first ? Object.values(first)[0] : undefined;
    }
    /**
     * Wrap `fn` so each call runs in one transaction: BEGIN (DEFERRED by default) on the outside,
     * a SAVEPOINT when already inside one, so transactions nest. A throw rolls back and rethrows.
     */
    transaction(fn) {
        const run = (mode) => (...args) => {
            if (this.raw.isTransaction) {
                const name = `orchid_sp_${++this.savepoints}`;
                this.raw.exec(`SAVEPOINT ${name}`);
                try {
                    const out = fn(...args);
                    this.raw.exec(`RELEASE ${name}`);
                    return out;
                }
                catch (err) {
                    // SQLite may already have rolled back the whole transaction (SQLITE_FULL, an
                    // interrupt); then the savepoint is gone. Keep the original error either way.
                    if (this.raw.isTransaction) {
                        try {
                            this.raw.exec(`ROLLBACK TO ${name}`);
                            this.raw.exec(`RELEASE ${name}`);
                        }
                        catch {
                            /* the outer transaction's rollback cleans up */
                        }
                    }
                    throw err;
                }
                finally {
                    this.savepoints--;
                }
            }
            this.raw.exec(`BEGIN ${mode.toUpperCase()}`);
            try {
                const out = fn(...args);
                this.raw.exec("COMMIT");
                return out;
            }
            catch (err) {
                if (this.raw.isTransaction) {
                    try {
                        this.raw.exec("ROLLBACK");
                    }
                    catch {
                        /* keep the original error */
                    }
                }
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
