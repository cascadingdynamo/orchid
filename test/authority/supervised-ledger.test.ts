import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LOCK_SETTING, supervision, writeSupervisorLock, type SupervisorLock } from "../../src/authority/index.js";
import Database from "../../src/db/sqlite.js";
import { osProcessProbe, type ProcessProbe } from "../../src/jobs/queue.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { SCHEMA_VERSION } from "../../src/ledger/schema.js";
import { tempDir } from "../helpers.js";

/** A probe that calls every pid alive, so the test is about reading the lock, not the process. */
const alive: ProcessProbe = { ...osProcessProbe, alive: () => true, startToken: () => undefined };

function ledgerDir(): string {
  const dir = path.join(tempDir(), ".orchid");
  new Ledger(path.join(dir, "orchid.db")).close();
  return dir;
}

/**
 * Another process holds the ledger's write lock for `ms`, as a busy daemon or CLI does. Resolves
 * once the lock is held, with a promise for the child's exit.
 */
async function holdWriteLock(file: string, ms: number): Promise<{ exited: Promise<void> }> {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
    db.exec("INSERT INTO kv (key, value) VALUES ('busy.test', '1') ON CONFLICT(key) DO UPDATE SET value = '2'");
    process.stdout.write("locked\\n");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, Number(process.argv[2]));
  `;
  const child = spawn(process.execPath, ["--no-warnings", "-e", script, file, String(ms)], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (d: Buffer) => d.toString().includes("locked") && resolve());
    child.on("exit", (code) => reject(new Error(`lock holder exited early (${code})`)));
  });
  // Wrapped: an async function returning a promise would wait for it.
  return { exited };
}

const readCopy = (dir: string) => {
  const db = new Database(path.join(dir, "orchid.db"), { busyTimeoutMs: 5000 });
  try {
    return (db.prepare("SELECT value FROM kv WHERE key = ?").get(LOCK_SETTING) as { value: string } | undefined)?.value;
  } finally {
    db.close();
  }
};

describe("#174: the supervisor lock's ledger copy goes through the shared opener", () => {
  it("writes the copy while another process briefly holds the ledger's write lock", async () => {
    const dir = ledgerDir();
    const { exited } = await holdWriteLock(path.join(dir, "orchid.db"), 300);
    const lock = writeSupervisorLock(dir, { discord: false });
    await exited;
    expect(readCopy(dir)).toBe(JSON.stringify(lock));
  });

  it("reads the copy while the ledger is busy, so a deleted lock file still says a supervisor runs", async () => {
    const dir = ledgerDir();
    const lock: SupervisorLock = { pid: process.pid, token: null, discord: false, at: "2026-12-08T00:00:00.000Z" };
    writeSupervisorLock(dir, lock);
    rmSync(path.join(dir, "supervisor.json"));
    // An exclusive lock blocks readers too, as a WAL checkpoint or a rollback-journal writer can.
    const db = new Database(path.join(dir, "orchid.db"), { busyTimeoutMs: 5000 });
    db.exec("PRAGMA journal_mode = DELETE");
    db.close();
    const script = `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("BEGIN EXCLUSIVE");
      process.stdout.write("locked\\n");
      setTimeout(() => { db.exec("COMMIT"); db.close(); }, 300);
    `;
    const child = spawn(process.execPath, ["--no-warnings", "-e", script, path.join(dir, "orchid.db")], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve) => child.stdout.on("data", (d: Buffer) => d.toString().includes("locked") && resolve()));
    const seen = supervision(dir, alive);
    await new Promise<void>((resolve) => child.on("exit", () => resolve()));
    expect(seen).toMatchObject({ running: true, pid: process.pid });
  });

  it("fails closed when the copy cannot be read: a ledger from a newer Orchid counts as a running supervisor", () => {
    const dir = ledgerDir();
    const db = new Database(path.join(dir, "orchid.db"), { busyTimeoutMs: 5000 });
    db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    expect(supervision(dir, alive).running).toBe(true);
  });

  it("a ledger still being created (no kv table yet) has no copy, and no lock means no supervisor", () => {
    const dir = path.join(tempDir(), ".orchid");
    mkdirSync(dir);
    new Database(path.join(dir, "orchid.db"), { busyTimeoutMs: 5000 }).close();
    expect(supervision(dir, alive)).toEqual({ running: false });
  });
});

/**
 * The files that may open a SQLite file. Every other file reaches a ledger through `openLedgerDb`
 * (src/ledger/open.ts), so it gets foreign keys on and the newer-schema refusal as well as the shared
 * options. The shared options themselves are a required constructor argument (src/db/sqlite.ts), so a
 * bare open is a type error, not something this scan has to spot.
 */
const MAY_OPEN_SQLITE = ["db/sqlite.ts", "ledger/open.ts", "streams/account.ts", "discord/projects.ts", "jobs/queue.ts"];

/** Why `text` (a src file) opens SQLite itself: a value import of the wrapper, node:sqlite, or a constructor call. */
function opensSqlite(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(/import\s+(type\s+)?[^;]*?from\s+["'][^"']*db\/sqlite(\.js)?["']/g)) {
    if (!m[1]) found.push(m[0]);
  }
  for (const m of text.matchAll(/import\(\s*["'][^"']*db\/sqlite(\.js)?["']\s*\)/g)) found.push(m[0]);
  for (const m of text.matchAll(/["']node:sqlite["']|\bDatabaseSync\b|\bnew\s+Database\s*\(/g)) found.push(m[0]);
  return found;
}

describe("one way to open a shared SQLite file", () => {
  it("the scan spots each way a file could open SQLite", () => {
    expect(opensSqlite(`import Database from "../db/sqlite.js";`)).toHaveLength(1);
    expect(opensSqlite(`import Db, { type Statement } from "../db/sqlite.js";`)).toHaveLength(1);
    expect(opensSqlite(`const m = await import("../db/sqlite.js");`)).toHaveLength(1);
    expect(opensSqlite(`x = new Database(path.join(dir, "x.db"));`)).toHaveLength(1);
    expect(opensSqlite(`const { DatabaseSync } = require("node:sqlite");`).length).toBeGreaterThan(0);
    expect(opensSqlite(`import type Database from "../db/sqlite.js";`)).toEqual([]);
  });

  it("only the allowlisted files open SQLite; the rest go through openLedgerDb", () => {
    const root = path.join(import.meta.dirname, "../../src");
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = path.join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts")) files.push(p);
      }
    };
    walk(root);
    const offenders: string[] = [];
    for (const f of files) {
      const rel = path.relative(root, f).split(path.sep).join("/");
      if (MAY_OPEN_SQLITE.includes(rel)) continue;
      for (const hit of opensSqlite(readFileSync(f, "utf8"))) offenders.push(`${rel}: ${hit}`);
    }
    expect(offenders).toEqual([]);
  });
});
