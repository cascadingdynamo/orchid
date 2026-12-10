import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import Database from "../db/sqlite.js";
import { Account, defaultAccountDbPath } from "../streams/account.js";

/**
 * A rollback never moves Orchid below a ledger (#488). Moving the install back to code whose ledger
 * schema is older than a ledger it would open leaves every project on that ledger unable to start
 * ("Ledger schema version 12 is newer than this Orchid (8)") until a human moves the install again.
 * So before any rollback, the target's schema is read from its source without running it, and
 * every known ledger's version (after the backups the rollback restores) is compared with it.
 */

/** Where a commit's migrations are listed: its schema version is the length of this list. */
export const SCHEMA_SOURCE = "src/ledger/schema.ts";

/**
 * How many migrations a schema.ts source lists: the elements of its `MIGRATIONS` array literal,
 * which is what that version's SCHEMA_VERSION is (`MIGRATIONS.length`). Reads both shapes Orchid has
 * had (a list of SQL template strings, and of `{ name, sql }` objects). Strings, template literals
 * with `${…}` in them, comments and nested brackets are skipped, so a comma inside SQL is not a new
 * element. Undefined when the list cannot be found or does not close: the version is then unknown.
 */
export function countMigrations(source: string): number | undefined {
  const start = /\bconst\s+MIGRATIONS\b[^=;]*=\s*\[/.exec(source);
  if (!start) return undefined;
  let i = start.index + start[0].length;
  let count = 0;
  let element = false;
  const n = source.length;
  // Skip a // or /* */ comment starting at i; returns the index after it.
  const skipComment = (at: number): number => {
    if (source[at + 1] === "/") {
      const end = source.indexOf("\n", at);
      return end === -1 ? n : end + 1;
    }
    const end = source.indexOf("*/", at + 2);
    return end === -1 ? n + 1 : end + 2;
  };
  // Skip a quoted string or template literal starting at i (the quote); returns the index after it.
  const skipString = (at: number): number => {
    const quote = source[at]!;
    let j = at + 1;
    while (j < n) {
      const c = source[j]!;
      if (c === "\\") j += 2;
      else if (c === quote) return j + 1;
      else if (quote === "`" && c === "$" && source[j + 1] === "{") j = skipCode(j + 2, "}");
      else j++;
    }
    return n + 1;
  };
  // Skip code up to its matching `close`, minding strings, comments and brackets; returns the index after it.
  const skipCode = (at: number, close: string): number => {
    let j = at;
    let level = 0;
    while (j < n) {
      const c = source[j]!;
      if (c === '"' || c === "'" || c === "`") j = skipString(j);
      else if (c === "/" && (source[j + 1] === "/" || source[j + 1] === "*")) j = skipComment(j);
      else if (c === "(" || c === "[" || c === "{") {
        level++;
        j++;
      } else if (c === ")" || c === "]" || c === "}") {
        if (level === 0) return c === close ? j + 1 : n + 1;
        level--;
        j++;
      } else j++;
    }
    return n + 1;
  };
  while (i < n) {
    const c = source[i]!;
    if (c === "]") return element ? count + 1 : count;
    if (c === ",") {
      if (element) count++;
      element = false;
      i++;
    } else if (c === "/" && (source[i + 1] === "/" || source[i + 1] === "*")) i = skipComment(i);
    else if (c === '"' || c === "'" || c === "`") {
      i = skipString(i);
      element = true;
    } else if (c === "(" || c === "[" || c === "{") {
      i = skipCode(i + 1, c === "(" ? ")" : c === "[" ? "]" : "}");
      element = true;
    } else {
      if (!/\s/.test(c)) element = true;
      i++;
    }
  }
  return undefined;
}

/** A ledger as a rollback would leave it: its schema version, or why it could not be read. */
export interface LedgerAt {
  root: string;
  file: string;
  version?: number;
  /** The backup the rollback restores over it, whose version this is. */
  restoredFrom?: string;
  unreadable?: string;
}

/** A ledger file's schema version (PRAGMA user_version), read without migrating or changing it. */
export function ledgerFileVersion(file: string): number {
  const db = new Database(file, { busyTimeoutMs: 5000, readOnly: true });
  try {
    return db.pragma("user_version", { simple: true }) as number;
  } finally {
    db.close();
  }
}

/** The newest ledger backup in `root` taken at or after `since` (a migration the old version cannot read). */
export function newestBackupSince(root: string, since: number): string | undefined {
  const dir = path.join(root, ".orchid", "backups");
  if (!existsSync(dir)) return undefined;
  const newest = readdirSync(dir)
    .filter((f) => f.endsWith(".db"))
    .map((f) => ({ f, t: statSync(path.join(dir, f)).mtimeMs }))
    .filter((b) => b.t >= since)
    .sort((a, b) => b.t - a.t)[0];
  return newest ? path.join(dir, newest.f) : undefined;
}

/** Every project this machine's Orchid has run (the account database), read without creating it. */
function machineProjectRoots(env: NodeJS.ProcessEnv): string[] {
  const file = defaultAccountDbPath(env);
  if (!existsSync(file)) return [];
  const account = new Account(file);
  try {
    return account.projectRoots();
  } finally {
    account.close();
  }
}

/**
 * Every known ledger as a rollback would leave it: each project this machine's Orchid has run, plus
 * `roots` (the projects the keeper runs, those an update recorded). Ledgers in `restore.projects`
 * that have a backup taken since `restore.since` count at that backup's version, since the
 * rollback puts it back (src/update/keeper.ts). A ledger that cannot be read is listed as such.
 */
export function knownLedgers(env: NodeJS.ProcessEnv, roots: string[] = [], restore?: { projects: string[]; since: number }): LedgerAt[] {
  let machine: string[] = [];
  let accountProblem: string | undefined;
  try {
    machine = machineProjectRoots(env);
  } catch (err) {
    accountProblem = (err as Error).message;
  }
  const all = [...new Set([...machine, ...roots].map((r) => path.resolve(r)))];
  const restored = new Set((restore?.projects ?? []).map((r) => path.resolve(r)));
  const out: LedgerAt[] = [];
  if (accountProblem) out.push({ root: path.dirname(defaultAccountDbPath(env)), file: defaultAccountDbPath(env), unreadable: `could not list this machine's projects: ${accountProblem}` });
  for (const root of all) {
    const file = path.join(root, ".orchid", "orchid.db");
    if (!existsSync(file)) continue;
    const backup = restore && restored.has(root) ? newestBackupSince(root, restore.since) : undefined;
    try {
      out.push({ root, file, version: ledgerFileVersion(backup ?? file), restoredFrom: backup });
    } catch (err) {
      out.push({ root, file, unreadable: (err as Error).message });
    }
  }
  return out;
}

/**
 * Why a rollback to `sha7`, whose code reads ledgers up to schema `target`, must not happen, or
 * undefined when it may. `target` undefined means its schema could not be read (`why`): that is
 * refused whenever any ledger is past schema 0, since moving below it cannot be ruled out.
 */
export function schemaRefusal(o: { root: string; sha: string; target: number | undefined; why?: string; ledgers: LedgerAt[]; stays?: string }): string | undefined {
  const blocked = o.ledgers.filter((l) => l.unreadable || (l.version ?? 0) > (o.target ?? 0));
  if (!blocked.length) return undefined;
  const short = o.sha.slice(0, 7);
  const lines = blocked.map((l) =>
    l.unreadable ? `${l.file}: could not read its schema version (${l.unreadable})` : `${l.file} is at schema ${l.version}${l.restoredFrom ? ` even after restoring ${path.basename(l.restoredFrom)}` : ""}`,
  );
  const reads = o.target === undefined ? `could not tell which ledger schema ${short} reads (${o.why ?? "unknown"})` : `${short} reads ledgers up to schema ${o.target}`;
  return [
    `Not rolling Orchid back to ${short}: ${reads}, and moving back would leave Orchid unable to open these ledgers:`,
    ...lines.map((l) => `  ${l}`),
    `The checkout stays on ${o.stays ? o.stays.slice(0, 7) : "the version it is on"}. Start it again with \`orchid supervise\`, or update forward with \`orchid update\`.`,
    `To go back to ${short} anyway, first restore each ledger above from a backup in its .orchid/backups/ named orchid-v<N>-…db with N ${o.target === undefined ? "no higher than that version reads" : `at most ${o.target}`}, then run: git -C "${o.root}" reset --keep ${o.sha}`,
  ].join("\n");
}
