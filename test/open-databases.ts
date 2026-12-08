import path from "node:path";

/** What test/setup-env.ts's database wrapper registers: anything with a file and a close(). */
interface OpenDatabase {
  readonly file: string;
  close(): void;
}

const open = new Set<OpenDatabase>();
/** Databases the cleanup had to close: a test that left one open, reported once per test file. */
const forced: string[] = [];

/** Called by every database a test opens (test/setup-env.ts); `close` takes it off the list. */
export function trackDatabase(db: OpenDatabase): void {
  open.add(db);
}

export function untrackDatabase(db: OpenDatabase): void {
  open.delete(db);
}

const within = (dir: string, file: string) => {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * Close every database still open in `dir`, so the folder can be removed. Windows will not delete
 * an open file; Linux and macOS do, which is how a leaked handle went unnoticed there.
 */
export function closeDatabasesUnder(dir: string): void {
  const base = path.resolve(dir).toLowerCase();
  for (const db of [...open]) {
    if (db.file === ":memory:" || db.file === "") continue;
    const file = path.resolve(db.file);
    if (within(dir, file) || (process.platform === "win32" && within(base, file.toLowerCase()))) {
      db.close();
      open.delete(db);
      forced.push(db.file);
    }
  }
}

/** The databases closed by cleanup since the last call, and forget them. */
export function takeForceClosed(): string[] {
  return forced.splice(0);
}
