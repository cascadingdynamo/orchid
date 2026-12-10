import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import Database from "../../src/db/sqlite.js";
import { SCHEMA_VERSION } from "../../src/ledger/schema.js";
import { runCli } from "../../src/cli/app.js";
import { runKeeper } from "../../src/update/keeper.js";
import { currentUpdateRecord, staleUpdatesDir } from "../../src/update/record.js";
import { countMigrations, knownLedgers } from "../../src/update/schema-guard.js";
import { readUpdateState, realShell, schemaVersionAt, updateStateFile, writeUpdateState, type Shell, type UpdateState } from "../../src/update/update.js";
import { git, tempDir } from "../helpers.js";

/**
 * #488: an update record is an intent persisted across processes and days. It is acted on only
 * while the install is still where the record expects, and a rollback never moves the install
 * below a ledger. Real git repos and real SQLite ledgers in temp folders; npm and the smoke test
 * are faked. Never the real install or state folder: every path here is under tempDir().
 */

/** Real git; npm and the smoke test succeed and report the checkout's commit. */
const shell: Shell = {
  run(cmd, args, cwd) {
    if (cmd === "git") return realShell.run(cmd, args, cwd);
    if (cmd === process.execPath) return { code: 0, stdout: `0.1.0 (${git(cwd, "rev-parse", "--short", "HEAD")})`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  },
};

/** A schema.ts whose MIGRATIONS list has `n` entries, in today's shape (a comma inside SQL and a template expression, to be skipped). */
const schemaSource = (n: number) =>
  [
    "const inList = (v: string[]) => v.join(', ');",
    "export const MIGRATIONS: readonly Migration[] = [",
    ...Array.from({ length: n }, (_, i) => `  {\n    name: "m${i + 1}",\n    sql: \`CREATE TABLE t${i + 1} (a, b CHECK (b IN (\${inList(["x", "y"])})));\`,\n  },`),
    "];",
    "export const SCHEMA_VERSION = MIGRATIONS.length;",
  ].join("\n");

/** An install checkout whose commits carry a src/ledger/schema.ts, plus the machine state folder, both in temp. */
function install() {
  const dir = tempDir();
  const root = path.join(dir, "app");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"], ["core.autocrlf", "false"], ["core.eol", "lf"]]) git(root, "config", k!, v!);
  const commit = (schema: number, msg: string) => {
    mkdirSync(path.join(root, "src", "ledger"), { recursive: true });
    writeFileSync(path.join(root, "src", "ledger", "schema.ts"), schemaSource(schema));
    writeFileSync(path.join(root, "notes.txt"), `${msg}\n`);
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", msg);
    return git(root, "rev-parse", "HEAD");
  };
  const env = { ORCHID_JOBS_DB: path.join(dir, "state", "jobs.db"), ORCHID_ACCOUNT_DB: path.join(dir, "state", "account.db") } as NodeJS.ProcessEnv;
  return { dir, root, commit, env };
}

/** A project folder whose ledger is at schema `version`. */
function project(version: number): string {
  const root = tempDir();
  mkdirSync(path.join(root, ".orchid"), { recursive: true });
  const db = new Database(path.join(root, ".orchid", "orchid.db"), { busyTimeoutMs: 5000 });
  db.pragma(`user_version = ${version}`);
  db.close();
  return root;
}

const record = (o: Partial<UpdateState> & Pick<UpdateState, "status" | "from" | "to">): UpdateState => ({ allowMigration: false, pluginOnly: false, requestedAt: "2026-12-08T18:40:16.018Z", ...o });

const keptCopies = (env: NodeJS.ProcessEnv) => (existsSync(staleUpdatesDir(env)) ? readdirSync(staleUpdatesDir(env)) : []);

describe("the ledger schema a commit reads, without running it", () => {
  it("counts this repository's own migrations as SCHEMA_VERSION", () => {
    expect(countMigrations(readFileSync(path.join(__dirname, "..", "..", "src", "ledger", "schema.ts"), "utf8"))).toBe(SCHEMA_VERSION);
  });

  it("reads the old shape (SQL template strings) and skips commas, brackets and comments inside entries", () => {
    const old = "const MIGRATIONS: string[] = [\n  `\n  CREATE TABLE a (x, y CHECK (y IN (${inList(['a', 'b'])})));\n  `,\n  // a comment, with a comma ]\n  `ALTER TABLE a ADD z; -- [x, y]`,\n  /* , ] */ `CREATE INDEX i ON a (x, y)`\n];";
    expect(countMigrations(old)).toBe(3);
    expect(countMigrations(schemaSource(0))).toBe(0);
    expect(countMigrations(schemaSource(12))).toBe(12);
    expect(countMigrations("export const OTHER = [1, 2];")).toBeUndefined();
    expect(countMigrations("const MIGRATIONS = [`never closed")).toBeUndefined();
  });

  it("reads a commit's schema version from git, and says why when it cannot", () => {
    const i = install();
    const a = i.commit(8, "old");
    const b = i.commit(12, "new");
    expect(schemaVersionAt(shell, i.root, a)).toEqual({ version: 8 });
    expect(schemaVersionAt(shell, i.root, b)).toEqual({ version: 12 });
    expect(schemaVersionAt(shell, i.root, "0".repeat(40))).toHaveProperty("why");
  });
});

describe("a stale update record (#488)", () => {
  // The owner's case: a record from 2026-12-08 (5b647a5 → 65401c8) left "applied" when its keeper
  // stopped, the checkout later moved forward by hand, and a daemon that exited soon after start
  // made the keeper reset the checkout to the record's `from`.
  it("is dropped, kept beside, said once, and never acted on when the checkout moved past it by hand", async () => {
    const i = install();
    const from = i.commit(8, "5b647a5");
    const to = i.commit(9, "65401c8");
    const manual = i.commit(12, "b99f062");
    const ledger = project(12);
    writeUpdateState(record({ status: "applied", from, to, appliedAt: "2026-12-08T18:40:19.707Z", announced: false }), i.env);
    const logs: string[] = [];
    const exits = [null, 0];
    const code = await runKeeper({ spawnChild: async () => exits.shift()!, shell, root: i.root, env: i.env, log: (t) => logs.push(t), projects: [ledger] });
    // A null exit right after start used to roll back to `from`: now nothing moves.
    expect(code).toBe(0);
    expect(git(i.root, "rev-parse", "HEAD")).toBe(manual);
    expect(git(i.root, "reflog", "--format=%gs").split("\n").some((l) => l.startsWith("reset:"))).toBe(false);
    expect(existsSync(updateStateFile(i.env))).toBe(false);
    expect(keptCopies(i.env)).toHaveLength(1);
    const said = logs.filter((l) => l.includes("no longer matches the install"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`at ${manual.slice(0, 7)}`);
    expect(logs.join("\n")).not.toContain("rolling back");

    // The next start says nothing more and still moves nothing.
    const again: string[] = [];
    expect(await runKeeper({ spawnChild: async () => 0, shell, root: i.root, env: i.env, log: (t) => again.push(t), projects: [ledger] })).toBe(0);
    expect(again.join("\n")).not.toContain("no longer matches");
    expect(keptCopies(i.env)).toHaveLength(1);
    expect(git(i.root, "rev-parse", "HEAD")).toBe(manual);
  });

  it("the preserved rolled-back record is dropped once by the first reader, and --status only reports it", async () => {
    const i = install();
    const from = i.commit(8, "5b647a5");
    const to = i.commit(9, "65401c8");
    const manual = i.commit(12, "b99f062");
    writeUpdateState(record({ status: "rolled-back", from, to, appliedAt: "2026-12-08T18:40:19.707Z", announced: false, error: "exited with null after starting" }), i.env);
    // `orchid update --status` is read-only: it says the record is stale and leaves it.
    const out: string[] = [];
    await runCli(["update", "--status"], { cwd: i.dir, env: i.env, out: (t) => out.push(t), err: () => {}, shell, orchidRoot: i.root });
    expect(out.join("\n")).toContain("no longer matches the install");
    expect(existsSync(updateStateFile(i.env))).toBe(true);

    const first = currentUpdateRecord(shell, i.root, i.env, { drop: true });
    expect(first.state).toBeUndefined();
    expect(first.dropped).toContain(`which is at ${manual.slice(0, 7)}`);
    expect(first.dropped).toContain("changed nothing");
    const second = currentUpdateRecord(shell, i.root, i.env, { drop: true });
    expect(second).toEqual({});
    const kept = JSON.parse(readFileSync(path.join(staleUpdatesDir(i.env), keptCopies(i.env)[0]!), "utf8"));
    expect(kept).toMatchObject({ status: "rolled-back", from, to });
    expect(git(i.root, "rev-parse", "HEAD")).toBe(manual);
  });

  it("a record whose commit still matches is acted on as before", async () => {
    const i = install();
    const from = i.commit(8, "old");
    const to = i.commit(8, "new");
    git(i.root, "reset", "-q", "--keep", from);
    writeUpdateState(record({ status: "ready", from, to, projects: [] }), i.env);
    expect(currentUpdateRecord(shell, i.root, i.env, { drop: true }).state).toMatchObject({ status: "ready" });
    const heads: string[] = [];
    const exits = [75, 1, 0];
    const code = await runKeeper({
      spawnChild: async () => (heads.push(git(i.root, "rev-parse", "HEAD")), exits.shift()!),
      shell,
      root: i.root,
      env: i.env,
      log: () => {},
      projects: [project(8)],
    });
    expect(code).toBe(0);
    // Applied, crashed at once, rolled back: same schema, so the rollback is allowed.
    expect(heads).toEqual([from, to, from]);
    expect(readUpdateState(i.env)).toMatchObject({ status: "rolled-back" });
    expect(keptCopies(i.env)).toHaveLength(0);
  });
});

describe("a record names its install (#488 review)", () => {
  it("another checkout sharing the state folder neither drops nor acts on it", async () => {
    const a = install();
    const from = a.commit(8, "old");
    const to = a.commit(8, "new");
    // Checkout B (a development clone) shares A's state folder, at a commit of its own.
    const b = install();
    b.commit(8, "dev");
    writeUpdateState(record({ status: "applied", root: a.root, from, to, appliedAt: new Date().toISOString() }), a.env);
    const other = currentUpdateRecord(shell, b.root, a.env, { drop: true });
    expect(other.state).toBeUndefined();
    expect(other.elsewhere).toContain(a.root);
    expect(readUpdateState(a.env)).toMatchObject({ status: "applied", root: a.root });
    expect(keptCopies(a.env)).toHaveLength(0);
    // A's own keeper still sees it, and its rollback window still works.
    expect(currentUpdateRecord(shell, a.root, a.env, { drop: true }).state).toMatchObject({ status: "applied" });
    const exits = [1, 0];
    expect(await runKeeper({ spawnChild: async () => exits.shift()!, shell, root: a.root, env: a.env, log: () => {} })).toBe(0);
    expect(git(a.root, "rev-parse", "HEAD")).toBe(from);
    // A keeper running from B leaves A's record and both checkouts alone.
    writeUpdateState(record({ status: "requested", root: a.root, from, to }), a.env);
    const bHead = git(b.root, "rev-parse", "HEAD");
    const bExits = [75, 0];
    expect(await runKeeper({ spawnChild: async () => bExits.shift()!, shell, root: b.root, env: a.env, log: () => {} })).toBe(0);
    expect(readUpdateState(a.env)).toMatchObject({ status: "requested" });
    expect(git(b.root, "rev-parse", "HEAD")).toBe(bHead);
  });

  it("a record rewritten while a stale one is moved aside is put back, never over a newer one, and nothing throws", () => {
    const i = install();
    const from = i.commit(8, "old");
    const to = i.commit(8, "new");
    i.commit(8, "manual");
    const stale = record({ status: "rolled-back", from, to });
    writeUpdateState(stale, i.env);
    // The race: another process writes a new record after this one read the stale one, just
    // before the move. Node's own fs is patched (and synced into its ESM exports) to do that.
    const file = updateStateFile(i.env);
    const fresh = record({ status: "requested", from: git(i.root, "rev-parse", "HEAD"), to, requestedAt: "now" });
    const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
    const origRename = fs.renameSync;
    let swapped = false;
    fs.renameSync = ((a: string, b: string) => {
      if (!swapped && a === file) {
        swapped = true;
        writeFileSync(file, JSON.stringify(fresh, null, 2) + "\n");
      }
      return origRename(a, b);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    try {
      expect(currentUpdateRecord(shell, i.root, i.env, { drop: true })).toEqual({});
    } finally {
      fs.renameSync = origRename;
      syncBuiltinESMExports();
    }
    expect(swapped).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ status: "requested", requestedAt: "now" });
    expect(keptCopies(i.env)).toHaveLength(0);
  });
});

describe("a rollback across a schema migration (#488)", () => {
  it("is refused, the checkout stays, and the owner is told how to recover", async () => {
    const i = install();
    const from = i.commit(8, "old");
    const to = i.commit(12, "new");
    const ledger = project(12);
    writeUpdateState(record({ status: "applied", from, to, appliedAt: new Date().toISOString(), projects: [ledger] }), i.env);
    const logs: string[] = [];
    let runs = 0;
    const code = await runKeeper({ spawnChild: async () => (runs++, 1), shell, root: i.root, env: i.env, log: (t) => logs.push(t), projects: [ledger] });
    expect(code).toBe(1);
    expect(runs).toBe(1);
    expect(git(i.root, "rev-parse", "HEAD")).toBe(to);
    const said = logs.join("\n");
    expect(said).toContain(`Not rolling Orchid back to ${from.slice(0, 7)}: ${from.slice(0, 7)} reads ledgers up to schema 8`);
    expect(said).toContain(`${path.join(ledger, ".orchid", "orchid.db")} is at schema 12`);
    expect(said).toContain(`git -C "${i.root}" reset --keep ${from}`);
    expect(readUpdateState(i.env)).toMatchObject({ status: "failed", announced: false });
    expect(readUpdateState(i.env)!.error).toContain("not rolled back");
  });

  it("counts every project the account database knows, not only the record's", async () => {
    const i = install();
    const from = i.commit(8, "old");
    const to = i.commit(12, "new");
    const elsewhere = project(12);
    const { Account } = await import("../../src/streams/account.js");
    const account = new Account(i.env.ORCHID_ACCOUNT_DB!);
    account.claim({ root: elsewhere, name: "other", open: 0, wanting: false, share: 1, priority: 0, maxStreams: 1 });
    account.close();
    expect(knownLedgers(i.env).map((l) => [l.root, l.version])).toEqual([[elsewhere, 12]]);
    writeUpdateState(record({ status: "applied", from, to, appliedAt: new Date().toISOString(), projects: [] }), i.env);
    expect(await runKeeper({ spawnChild: async () => 1, shell, root: i.root, env: i.env, log: () => {} })).toBe(1);
    expect(git(i.root, "rev-parse", "HEAD")).toBe(to);
  });

  it("is allowed when the backup it restores brings the ledger back to the old schema", async () => {
    const i = install();
    const from = i.commit(8, "old");
    const to = i.commit(12, "new");
    const ledger = project(12);
    const appliedAt = new Date(Date.now() - 60_000).toISOString();
    // The new version backed the ledger up at schema 8 before migrating it.
    const backups = path.join(ledger, ".orchid", "backups");
    mkdirSync(backups, { recursive: true });
    const backup = path.join(backups, "orchid-v8-now.db");
    const db = new Database(backup, { busyTimeoutMs: 5000 });
    db.pragma("user_version = 8");
    db.close();
    utimesSync(backup, new Date(), new Date());
    writeUpdateState(record({ status: "applied", from, to, appliedAt, projects: [ledger] }), i.env);
    const exits = [1, 0];
    const logs: string[] = [];
    expect(await runKeeper({ spawnChild: async () => exits.shift()!, shell, root: i.root, env: i.env, log: (t) => logs.push(t), projects: [ledger] })).toBe(0);
    expect(git(i.root, "rev-parse", "HEAD")).toBe(from);
    expect(logs.join("\n")).toContain("Restored");
    expect(knownLedgers(i.env, [ledger]).map((l) => l.version)).toEqual([8]);
    expect(readUpdateState(i.env)).toMatchObject({ status: "rolled-back" });
  });
});
