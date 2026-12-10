import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "../db/sqlite.js";
import { accountDbPath } from "../setup/user-paths.js";
import type { UsageReading } from "./usage.js";

/**
 * The Claude account, shared by every project on the machine. Usage limits belong to the account,
 * not a project, so the readings, a reached limit and each project's open streams live in one
 * database outside any project (next to the job queue). `orchid supervise` sets ORCHID_ACCOUNT_DB
 * for itself and its sessions; without it, as in tests, each project paces alone.
 */

/** ORCHID_ACCOUNT_DB, else account.db in the machine-state folder: the one path the sandbox hides too (src/setup/user-paths.ts). */
export function defaultAccountDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return accountDbPath(env);
}

/** A project's line in the account: what it holds and wants, and its claim on the shared slots. */
export interface ProjectClaim {
  root: string;
  name: string;
  /** Streams holding a slot. */
  open: number;
  /** Ready work waiting for a stream. */
  wanting: boolean;
  /** Relative weight of its fair share (default 1), as configured. */
  share: number;
  /**
   * Under integration pressure (#319), the part of its share it asks for in the line: its norm over
   * its stuck PRs. Applied only to its place in the line, never to its finishing floor (#434).
   * Absent: 1.
   */
  scale?: number;
  /** Higher goes first for slots others leave free (default 0). */
  priority: number;
  /** Its own maxStreams, for the default account total. */
  maxStreams: number;
  /**
   * Slots kept for its fix rounds under integration pressure (#319): no project's new work takes
   * them. Absent in claims from before, which keep none.
   */
  finishing?: number;
  updated: string;
}

/** A claim older than this is from a project that stopped; it is ignored. */
export const CLAIM_TTL_MS = 15 * 60_000;

export class Account {
  readonly db: Database;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file, { busyTimeoutMs: 5000 });
    try {
      this.prepare();
    } catch (err) {
      // No half-open handle: a failed open leaves no connection behind.
      this.db.close();
      throw err;
    }
  }

  private prepare(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS readings (window TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS claims (root TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS spend (root TEXT NOT NULL, month TEXT NOT NULL, billing TEXT NOT NULL, usd REAL NOT NULL, PRIMARY KEY (root, month, billing));
    `);
    // A spend table from before the billing column (#142's first version): its rows were API spend.
    const hasBilling = () => (this.db.prepare("PRAGMA table_info(spend)").all() as { name: string }[]).some((c) => c.name === "billing");
    if (hasBilling()) return;
    // Another project may migrate it at the same moment: take the write lock, then look again.
    // A throw rolls the whole rebuild back.
    this.db.transaction(() => {
      if (hasBilling()) return;
      this.db.exec(`
        CREATE TABLE spend_new (root TEXT NOT NULL, month TEXT NOT NULL, billing TEXT NOT NULL, usd REAL NOT NULL, PRIMARY KEY (root, month, billing));
        INSERT INTO spend_new (root, month, billing, usd) SELECT root, month, 'api', usd FROM spend;
        DROP TABLE spend;
        ALTER TABLE spend_new RENAME TO spend;
      `);
    }).immediate();
  }

  saveReading(r: UsageReading): void {
    this.db.prepare("INSERT INTO readings (window, value) VALUES (?, ?) ON CONFLICT(window) DO UPDATE SET value = excluded.value").run(r.window ?? "usage", JSON.stringify(r));
  }

  readings(): UsageReading[] {
    return (this.db.prepare("SELECT value FROM readings").all() as { value: string }[]).map((x) => JSON.parse(x.value) as UsageReading);
  }

  /** The account reached its limit until `resumeAt` (ms or ISO); undefined clears it. */
  setLimit(resumeAt: number | string | undefined): void {
    if (resumeAt !== undefined) this.db.prepare("INSERT INTO state (key, value) VALUES ('limit', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(new Date(resumeAt).toISOString());
    else this.db.prepare("DELETE FROM state WHERE key = 'limit'").run();
  }

  /** When the account's limit resets, if it is reached now. */
  limitedUntil(now = Date.now()): string | undefined {
    const row = this.db.prepare("SELECT value FROM state WHERE key = 'limit'").get() as { value: string } | undefined;
    return row && Date.parse(row.value) > now ? row.value : undefined;
  }

  /** Add a project's estimated spend in `month` (YYYY-MM, UTC) for one kind of billing (#142). */
  addSpend(root: string, month: string, usd: number, billing: "api" | "subscription" = "api"): void {
    this.db.prepare("INSERT INTO spend (root, month, billing, usd) VALUES (?, ?, ?, ?) ON CONFLICT(root, month, billing) DO UPDATE SET usd = usd + excluded.usd").run(root, month, billing, usd);
  }

  /** The account's spend in `month` for one kind of billing (API by default), every project's added up; or one project's with `root`. */
  spent(month: string, root?: string, billing: "api" | "subscription" = "api"): number {
    const row = (root
      ? this.db.prepare("SELECT SUM(usd) AS usd FROM spend WHERE month = ? AND billing = ? AND root = ?").get(month, billing, root)
      : this.db.prepare("SELECT SUM(usd) AS usd FROM spend WHERE month = ? AND billing = ?").get(month, billing)) as { usd: number | null } | undefined;
    return row?.usd ?? 0;
  }

  claim(c: Omit<ProjectClaim, "updated">, now = Date.now()): void {
    const value = JSON.stringify({ ...c, updated: new Date(now).toISOString() });
    this.db.prepare("INSERT INTO claims (root, value, updated) VALUES (?, ?, ?) ON CONFLICT(root) DO UPDATE SET value = excluded.value, updated = excluded.updated").run(c.root, value, now);
  }

  /** Claims from projects that reported recently. */
  claims(now = Date.now()): ProjectClaim[] {
    return (this.db.prepare("SELECT value FROM claims WHERE updated >= ?").all(now - CLAIM_TTL_MS) as { value: string }[]).map((x) => JSON.parse(x.value) as ProjectClaim);
  }

  /** Every project that ever reported here, however long ago: the machine's Orchid projects (`orchid pause --all`). */
  projectRoots(): string[] {
    return (this.db.prepare("SELECT root FROM claims ORDER BY root").all() as { root: string }[]).map((r) => r.root);
  }

  close(): void {
    this.db.close();
    // The next accountFromEnv for this file opens it afresh instead of handing out a closed one.
    for (const [file, a] of open) if (a === this) open.delete(file);
  }
}

const open = new Map<string, Account>();

/** The account named by ORCHID_ACCOUNT_DB, or undefined when it is not set. */
export function accountFromEnv(env: NodeJS.ProcessEnv = process.env): Account | undefined {
  const file = env.ORCHID_ACCOUNT_DB;
  if (!file) return undefined;
  let a = open.get(file);
  if (!a) {
    a = new Account(file);
    open.set(file, a);
  }
  return a;
}

/**
 * The account for a part of Orchid that takes extra environment (`options.env`): the process's
 * own environment, which `orchid supervise` gives ORCHID_ACCOUNT_DB, with `options.env` on top.
 * Extra environment adds to the process's and never hides its account: the daemon gives each
 * supervisor only its agents' socket (#216). Resolve it once and keep the handle.
 */
export function accountFor(options: { env?: Record<string, string | undefined> } = {}): Account | undefined {
  return accountFromEnv({ ...process.env, ...options.env });
}

/**
 * Each active project's fair share of `total` slots, by weight. Active: it holds a slot or wants
 * one. `scaled` (the line) weighs each by its pressure scale too; the finishing floor does not.
 */
export function fairShares(total: number, claims: ProjectClaim[], scaled = true): Map<string, number> {
  const active = claims.filter((c) => c.open > 0 || c.wanting || (c.finishing ?? 0) > 0);
  const w = (c: ProjectClaim) => Math.max(0, c.share) * (scaled ? Math.max(0, c.scale ?? 1) : 1);
  const weight = active.reduce((s, c) => s + w(c), 0) || 1;
  return new Map(active.map((c) => [c.root, (total * w(c)) / weight]));
}

/**
 * May project `me` open one more stream, given every project's claim? Slots are shared up to
 * `total`. Free slots go first to the waiting projects furthest below their fair share, and
 * between equals to the higher priority: `me` may open when fewer waiting projects are ahead of
 * it than there are free slots. A project alone takes what is free (borrowing); nothing is taken
 * back from a borrower, and slots return to the line as streams end.
 */
export function accountAllows(me: ProjectClaim, claims: ProjectClaim[], total: number, o: { critical?: boolean } = {}): { ok: boolean; reason?: string } {
  const all = [...claims.filter((c) => c.root !== me.root), { ...me, wanting: true }];
  const used = all.reduce((s, c) => s + c.open, 0);
  // Every project's finishing floor stays out of reach of new work, its own included (#319), but
  // never more than its fair share of the account leaves after what it runs, so a backlogged
  // project can't starve the others. Critical work is never held by it. That share is the
  // configured one: pressure already lowers its place in the line, and lowering the floor's cap
  // by it too would cut the floor twice (#434).
  const floorShares = fairShares(total, all, false);
  const kept = o.critical ? 0 : all.reduce((s, c) => s + Math.min(Math.max(0, c.finishing ?? 0), Math.max(0, Math.floor((floorShares.get(c.root) ?? 0) - c.open))), 0);
  const free = total - used - kept;
  if (free <= 0) {
    if (kept && total - used > 0) {
      const finishing = all.filter((c) => (c.finishing ?? 0) > 0).map((c) => c.name);
      return { ok: false, reason: `the account's ${total - used} free slot${total - used === 1 ? " is" : "s are"} kept for fix rounds of ${finishing.join(", ")}, which ${finishing.length === 1 ? "is" : "are"} finishing first` };
    }
    const others = all.filter((c) => c.root !== me.root && c.open > 0).map((c) => `${c.name} ${c.open}`);
    return { ok: false, reason: `the account's ${total} stream slots are all in use${others.length ? ` (${others.join(", ")}, ${me.name} ${me.open})` : ""}` };
  }
  const shares = fairShares(total, all);
  const deficit = (c: ProjectClaim) => (shares.get(c.root) ?? 0) - c.open;
  const line = all.filter((c) => c.wanting).sort((x, y) => deficit(y) - deficit(x) || y.priority - x.priority || x.name.localeCompare(y.name));
  const at = line.findIndex((c) => c.root === me.root);
  if (at < free) return { ok: true };
  const ahead = line.slice(0, at).map((c) => `${c.name} (${deficit(c) > deficit(me) ? `${c.open} of its ${(shares.get(c.root) ?? 0).toFixed(1)}-slot share` : "higher priority"})`);
  return { ok: false, reason: `${free} of the account's ${total} slots ${free === 1 ? "is" : "are"} free, and ${ahead.join(", ")} ${ahead.length === 1 ? "is" : "are"} ahead of ${me.name} (${me.open} of its ${(shares.get(me.root) ?? 0).toFixed(1)}-slot share)` };
}
